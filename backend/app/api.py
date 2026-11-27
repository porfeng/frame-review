from __future__ import annotations

import json
import secrets
import subprocess
import sys
import time
from contextlib import asynccontextmanager
from pathlib import Path
from threading import Lock
from typing import Literal

from fastapi import FastAPI, File, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from sqlalchemy import case, func, select

from .adapters import GGUF_MODELS, RETIRED_MODEL_IDS, model_status, runtime_defaults, runtime_options
from .core import Settings
from .model_downloads import ModelDownloadManager
from .db import (AgentReview, Artifact, Assessment, Asset, AssetLocation, Crop, Database, Job, LibraryRemoval,
                 NodeRun, new_id, now, row_dict)
from .usage_modes import MODES, validate_mode_plan
from .engine import validate_box
from .final_reviews import short_model_name, validate_review
from .batches import (attach_job, batch_detail, batch_record,
    remove_batches, report_deletion_plan, snapshot, visible_job)
from .db import BatchJob, ReviewBatch
from .images import SUPPORTED, ensure_thumbnail, import_directory, import_image, safe_asset_path
from .plans import REGISTRY, Plan, Scope, NodeSpec, make_preset, validate_plan
from .preparation import (preparation_info, preview_path, resolve_review_inputs, rotate_image,
                          source_asset, update_profile)
from .db import InputPreparation


class BatchCreate(BaseModel):
    name: str = Field(min_length=1, max_length=160)


class HardwareConfigure(BaseModel):
    model_config = {"extra": "forbid"}
    models: list[Literal["qwen", "qinsight", "topiq_nr", "qrealign", "framelite", "aesthetic_predictor"]] = Field(default_factory=lambda: ["qwen"] , min_length=1, max_length=6)
    preference: Literal["stable", "speed"] = "stable"


class BatchRemovalRequest(BaseModel):
    batch_ids: list[str] = Field(min_length=1, max_length=100)
    delete_reports: bool = False
    remove_from_library: bool = False


class ClearBatchReviews(BaseModel):
    image_ids: list[str] = Field(min_length=1, max_length=500)


class OpenExportDirectory(BaseModel):
    path: str = Field(min_length=1, max_length=1000)


class ExportPreviewRequest(BaseModel):
    destination: str = Field(min_length=1, max_length=1000)
    image_ids: list[str] = Field(min_length=1, max_length=500)
    flat: bool = True


class SkillSyncRequest(BaseModel):
    target_id: Literal["codex", "dsh", "antigravity", "claude", "cursor"]


class ImportDirectory(BaseModel):
    path: str
    recursive: bool = True


class PresetRequest(BaseModel):
    aesthetic_model: Literal["qrealign", "aesthetic_predictor"] = "qrealign"
    aesthetic_models: list[Literal["qrealign", "aesthetic_predictor"]] | None = None
    preset: str
    image_ids: list[str] = Field(default_factory=list)
    group_ids: list[str] = Field(default_factory=list)
    size: Literal["mini", "lite", "pro"] = "mini"
    destination: str | None = None


class CropRequest(BaseModel):
    image_id: str
    box: list[float]


class PreparationQuery(BaseModel):
    image_ids: list[str] = Field(min_length=1, max_length=500)


class PreparationUpdate(BaseModel):
    model_config = {"extra": "forbid"}
    expected_revision: int = Field(ge=1)
    rotation: Literal[0, 90, 180, 270] | None = None
    region: list[float] | None = None
    content_kind: Literal["photo", "contact_sheet", "reference"] | None = None
    scan_mode: bool | None = None
    confirmed: bool | None = None


class AssetRemove(BaseModel):
    image_ids: list[str] = Field(min_length=1, max_length=500)


class ModelDownloadRequest(BaseModel):
    model_id: Literal["topiq_nr", "qrealign", "aesthetic_predictor", "framelite", "qwen", "qinsight"]
    mirror: bool = True


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings.load()
    db = Database(settings)
    downloader = ModelDownloadManager(settings)
    folder_picker = Lock()

    def asset_filter_query(session, *, view: str, q: str, selected: bool,
                           score_state: str, originals: bool, score_kind: str,
                           score_min: float | None, score_max: float | None,
                           batch_id: str | None = None, folder: str | None = None,
                           ids: list[str] | None = None):
        query = select(Asset)
        if not originals and view == "source":
            view = "all"
        if view in ("source", "references"):
            query = query.where(Asset.parent_id.is_(None))
            reference_ids = select(InputPreparation.asset_id).where(InputPreparation.content_kind != "photo")
            query = query.where(Asset.id.in_(reference_ids) if view == "references" else ~Asset.id.in_(reference_ids))
        elif view == "prepared":
            query = query.where(Asset.id.in_(select(InputPreparation.normalized_asset_id).where(
                InputPreparation.confirmed.is_(True), InputPreparation.content_kind == "photo")))
        if batch_id:
            _, _, scope_ids, *_ = snapshot(session, batch_id)
            if view == "source":
                # Also include root originals of any standardized/crop versions in this batch
                batch_assets = list(session.scalars(select(Asset).where(Asset.id.in_(scope_ids)))) if scope_ids else []
                roots = set(scope_ids)
                for a in batch_assets:
                    if a.parent_id:
                        roots.add(a.parent_id)
                scope_ids = roots
            query = query.where(Asset.id.in_(scope_ids) if scope_ids else Asset.id == "__none__")
        if ids is not None:
            query = query.where(Asset.id.in_(ids) if ids else Asset.id == "__none__")
        if folder:
            target_dir = str(Path(folder))
            all_sources = session.execute(select(Asset.id, Asset.path).where(Asset.parent_id.is_(None))).all()
            matched_ids = [aid for aid, apath in all_sources if str(Path(apath).parent) == target_dir]
            query = query.where(Asset.id.in_(matched_ids) if matched_ids else Asset.id == "__none__")
        if q:
            query = query.where(Asset.name.contains(q))
        if selected:
            query = query.where(Asset.selected.is_(True))
        query = query.where(~Asset.id.in_(select(LibraryRemoval.asset_id)))
        scored = select(Assessment.id).where(
            Assessment.asset_id == Asset.id, Assessment.model_id.not_in(RETIRED_MODEL_IDS),
            Assessment.score.is_not(None)).exists()
        if score_state == "scored":
            query = query.where(scored)
        elif score_state == "unscored":
            query = query.where(~scored)
        if score_min is not None and score_max is not None and score_min > score_max:
            raise ValueError("最低评分不能高于最高评分")
        if score_min is not None or score_max is not None:
            if score_kind == "quality":
                score = latest_asset_score("technical_quality", "topiq_nr")
            elif score_kind == "qrealign":
                score = latest_asset_score("aesthetic_score", "qrealign")
            elif score_kind == "aesthetic_predictor":
                score = latest_asset_score("aesthetic_score", "aesthetic_predictor")
            else:
                score = latest_asset_score("aesthetic_score")
            if score_min is not None:
                query = query.where(score >= score_min)
            if score_max is not None:
                query = query.where(score <= score_max)
        return query

    def latest_asset_score(task: str, model_id: str | None = None):
        stmt = select(Assessment.score).where(
            Assessment.asset_id == Asset.id, Assessment.model_id.not_in(RETIRED_MODEL_IDS),
            Assessment.task == task, Assessment.score.is_not(None)
        )
        if model_id:
            stmt = stmt.where(Assessment.model_id == model_id)
        return stmt.order_by(Assessment.created_at.desc(), Assessment.id.desc()).limit(1).scalar_subquery()

    def asset_order(sort: str):
        if sort == "oldest":
            return (Asset.created_at.asc(), Asset.name.asc())
        if sort == "name_asc":
            return (func.lower(Asset.name).asc(), Asset.created_at.desc())
        if sort == "name_desc":
            return (func.lower(Asset.name).desc(), Asset.created_at.desc())
        if sort in {"quality", "quality_asc", "quality_desc", "aesthetic", "aesthetic_asc", "aesthetic_desc",
                    "qrealign_asc", "qrealign_desc", "ap_asc", "ap_desc"}:
            if sort == "quality":
                score = latest_asset_score("technical_quality")
            elif sort.startswith("quality"):
                score = latest_asset_score("technical_quality", "topiq_nr")
            elif sort.startswith("qrealign"):
                score = latest_asset_score("aesthetic_score", "qrealign")
            elif sort.startswith("ap_"):
                score = latest_asset_score("aesthetic_score", "aesthetic_predictor")
            else:
                score = latest_asset_score("aesthetic_score")
            direction = score.asc() if sort.endswith("_asc") else score.desc()
            return (case((score.is_(None), 1), else_=0), direction, Asset.created_at.desc(), Asset.id.asc())
        return (Asset.created_at.desc(), Asset.name.asc())

    @asynccontextmanager
    async def lifespan(app):
        yield
        db.engine.dispose()

    app = FastAPI(title="Frame · 图片评审", version="0.1.0", lifespan=lifespan)
    app.state.db, app.state.settings = db, settings
    origins = {"http://127.0.0.1:8765", "http://localhost:8765", "http://127.0.0.1:5173", "http://localhost:5173"}
    app.add_middleware(CORSMiddleware, allow_origins=list(origins), allow_methods=["GET", "POST", "PATCH", "DELETE"],
                       allow_headers=["Content-Type", "X-Review-Token"])

    @app.middleware("http")
    async def local_boundary(request: Request, call_next):
        authority = request.headers.get("host", "")
        host = authority.split(":")[0]
        if host not in {"127.0.0.1", "localhost", "testserver"}:
            return JSONResponse({"detail": "仅允许本机回环访问"}, 403)
        if request.method in {"POST", "PATCH", "DELETE", "PUT"}:
            origin = request.headers.get("origin")
            if origin and origin != f"{request.url.scheme}://{authority}" and origin not in origins:
                return JSONResponse({"detail": "来源未允许"}, 403)
            if not secrets.compare_digest(request.headers.get("x-review-token", ""), settings.token):
                return JSONResponse({"detail": "缺少本地会话凭据"}, 401)
        return await call_next(request)

    @app.exception_handler(ValueError)
    async def value_error(_, error):
        return JSONResponse({"detail": str(error)}, 422)

    @app.exception_handler(FileNotFoundError)
    async def missing_file(_, error):
        return JSONResponse({"detail": str(error)}, 404)

    @app.get("/api/session")
    def session_info():
        return {"token": settings.token}

    @app.get("/favicon.ico", include_in_schema=False)
    def favicon():
        return Response(status_code=204)

    @app.get("/api/health")
    def health():
        path = settings.runtime / "worker.json"
        try:
            heartbeat = json.loads(path.read_text(encoding="utf-8"))
            worker = time.time() - heartbeat["updated"] < 15
        except (OSError, ValueError, KeyError):
            worker = False
        return {"ok": True, "worker_alive": worker, "root": str(settings.root), "version": "0.1.0",
                "offline_models": True, "raw_status": "deferred"}

    @app.get("/api/nodes")
    def node_catalog():
        return [{"type": key, **value} for key, value in REGISTRY.items() if value["category"] != "system"]

    @app.get("/api/hardware")
    def hardware_status():
        from .hardware import detect_hardware, read_profiles, environment_signature
        options = runtime_options(settings)
        stored = read_profiles(settings)
        records = {key: {**record, "valid": record.get("success", False) and record.get("signature") == environment_signature(settings, key, options)}
            for key, record in stored.get("profiles", {}).items()}
        with db.session() as session:
            task = next((row_dict(j) for j in session.scalars(select(Job).where(Job.status.in_(["queued", "running", "pausing", "cancelling"])))
                if any(n.get("type") == "configure_runtime" for n in j.plan.get("nodes", []))), None)
        return {"hardware": detect_hardware(), "enabled": options["hardware_auto_enabled"],
                "profiles": records, "last_results": stored.get("last_results", {}),
                "effective_profiles": options["effective_gguf_profiles"], "configuration_job": task}

    def calibration_pending(session):
        return any(any(n.get("type") == "configure_runtime" for n in job.plan.get("nodes", []))
            for job in session.scalars(select(Job).where(Job.status.in_(["queued", "running", "pausing", "cancelling"]))))

    @app.post("/api/hardware/configure")
    def configure_hardware(payload: HardwareConfigure):
        options = runtime_options(settings)
        if options["usage_mode"] != "local":
            raise ValueError("自动配置短测只用于本地模式；CPU精简/外部模式不会启动额外模型")
        models = list(dict.fromkeys(payload.models))
        readiness = {row["id"]: row for row in model_status(settings)}
        for model in models:
            if readiness[model]["state"] != "ready_to_validate":
                raise ValueError(f"{model} 文件、依赖或推理后端未准备好；不会自动下载")
        plan = Plan(name="本机自动配置 · " + ("稳定优先" if payload.preference == "stable" else "速度优先"),
            scope=Scope(), nodes=[NodeSpec(id="configure", type="configure_runtime", params={"models": models, "preference": payload.preference})])
        validate_plan(plan)
        with db.session() as session:
            session.connection().exec_driver_sql("BEGIN IMMEDIATE")
            if session.scalar(select(Job.id).where(Job.status.in_(["queued", "running", "pausing", "cancelling"]))):
                raise ValueError("请等待当前任务完成，再进行本机配置测试")
            job = Job(id=new_id("job"), name=plan.name, plan=plan.model_dump(), asset_ids=[], outputs={}, errors=[])
            session.add(job)
            session.flush()
            return row_dict(job)

    @app.get("/api/usage-modes")
    def usage_modes():
        return list(MODES.values())

    @app.get("/api/setup-advice")
    def get_setup_advice(refresh: bool = False):
        from .hardware import detect_hardware
        from .usage_modes import setup_advice
        return setup_advice(detect_hardware(refresh=refresh), model_status(settings), runtime_options(settings)["usage_mode"])

    @app.get("/api/models")
    def models():
        rows = model_status(settings)
        from .hardware import read_profiles, environment_signature
        profiles = read_profiles(settings).get("profiles", {})
        options = runtime_options(settings)
        verification = settings.runtime / "model-verification.json"
        if verification.exists():
            evidence = json.loads(verification.read_text(encoding="utf-8"))
            for row in rows:
                row["verification"] = evidence.get(row["id"])
                if row["verification"]:
                    row["verification"] = {**row["verification"], "message": "历史运行记录；当前机器配置请以下方短测为准"}
        dl_catalog = downloader.catalog()
        for row in rows:
            row["download_size_hint"] = dl_catalog.get(row["id"], {}).get("size_hint")
            record = profiles.get(row["id"])
            if record:
                row["verified"] = bool(row["state"] == "ready_to_validate" and record.get("success")
                    and record.get("signature") == environment_signature(settings, row["id"], options))
                row["verification"] = {"success": row["verified"], "message": "当前机器短测通过（不代表结论准确率）" if row["verified"] else "环境变化，需重新短测"}
        return rows

    @app.get("/api/models/downloads")
    def model_downloads_status():
        return {"downloads": downloader.snapshot(), "catalog": downloader.catalog()}

    @app.post("/api/models/download")
    def start_model_download(payload: ModelDownloadRequest):
        return downloader.start(payload.model_id, mirror=payload.mirror)

    @app.post("/api/models/download/{model_id}/cancel")
    def cancel_model_download(model_id: str):
        return downloader.cancel(model_id)

    @app.get("/api/settings")
    def get_settings():
        return runtime_options(settings)

    @app.patch("/api/settings")
    def update_settings(payload: dict):
        if set(payload) - runtime_defaults().keys():
            raise ValueError("设置中有未知字段")
        if "default_quick_aesthetic_models" in payload:
            chosen = payload["default_quick_aesthetic_models"]
            if not isinstance(chosen, list) or not chosen or any(m not in {"qrealign", "aesthetic_predictor"} for m in chosen):
                raise ValueError("默认快速审美模型至少选一项，且只能为 qrealign 或 aesthetic_predictor")
            payload["default_quick_aesthetic_models"] = list(dict.fromkeys(chosen))
        if "default_quick_qrealign_size" in payload and payload["default_quick_qrealign_size"] not in {"mini", "lite", "pro"}:
            raise ValueError("默认 Q-ReAlign 档位只能为 mini、lite 或 pro")
        if "hardware_auto_enabled" in payload and type(payload["hardware_auto_enabled"]) is not bool:
            raise ValueError("自动配置开关必须为布尔值")
        if "usage_mode" in payload and (not isinstance(payload["usage_mode"], str) or payload["usage_mode"] not in MODES):
            raise ValueError("使用方式只支持 local、cpu、external")
        if payload.get("device") not in (None, "cuda", "cuda:0", "cpu"):
            raise ValueError("设备只支持 cuda、cuda:0 或 cpu")
        if "gguf_gpu_layers" in payload and not 0 <= int(payload["gguf_gpu_layers"]) <= 999:
            raise ValueError("GPU 层数超出范围")
        if "gguf_context" in payload and not 512 <= int(payload["gguf_context"]) <= 32768:
            raise ValueError("上下文范围应在 512–32768")
        if "gguf_port" in payload and not 1024 <= int(payload["gguf_port"]) <= 65535:
            raise ValueError("端口范围无效")
        if "gguf_idle_seconds" in payload and (type(payload["gguf_idle_seconds"]) is not int
                or not 0 <= payload["gguf_idle_seconds"] <= 300):
            raise ValueError("模型保温时间必须为 0–300 秒的整数")
        if "gguf_model_profiles" in payload:
            profiles = payload["gguf_model_profiles"]
            if not isinstance(profiles, dict) or set(profiles) - GGUF_MODELS:
                raise ValueError("独立运行设置只支持 Qwen 与 Q-Insight")
            for profile in profiles.values():
                if not isinstance(profile, dict) or set(profile) - {"gpu_layers", "flash_attention", "fit_target_mb"}:
                    raise ValueError("独立运行设置包含未知字段")
                if "gpu_layers" in profile and profile["gpu_layers"] != "auto" and (type(profile["gpu_layers"]) is not int
                        or not 0 <= profile["gpu_layers"] <= 999):
                    raise ValueError("独立 GPU 层数必须为auto或0–999整数")
                if "fit_target_mb" in profile and (type(profile["fit_target_mb"]) is not int or not 256 <= profile["fit_target_mb"] <= 8192):
                    raise ValueError("显存余量需为256–8192 MiB整数")
                if "flash_attention" in profile and (not isinstance(profile["flash_attention"], str)
                        or profile["flash_attention"] not in {"on", "off", "auto"}):
                    raise ValueError("Flash Attention 只支持 on、off、auto")
        with db.session() as session:
            if calibration_pending(session):
                raise ValueError("自动配置正在等待或测试中，不能修改运行设置")
            states = ["queued", "running", "pausing", "cancelling"] if "usage_mode" in payload else ["running", "pausing", "cancelling"]
            active = session.scalar(select(Job.id).where(Job.status.in_(states)))
        if active:
            raise ValueError("任务运行中不能更改推理环境；请先暂停至安全边界")
        current = runtime_options(settings)
        current.pop("effective_device", None)
        current.pop("effective_gguf_profiles", None)
        current.update(payload)
        # The idle worker also reads this file; never expose a partially written JSON document.
        temporary = settings.runtime / f"settings-{secrets.token_hex(8)}.tmp"
        try:
            temporary.write_text(json.dumps(current, ensure_ascii=False, indent=2), encoding="utf-8")
            for attempt in range(3):
                try:
                    temporary.replace(settings.runtime / "settings.json")
                    break
                except PermissionError:
                    if attempt == 2:
                        raise
                    time.sleep(.02)
        finally:
            temporary.unlink(missing_ok=True)
        return runtime_options(settings)

    @app.post("/api/import/directory")
    def directory(payload: ImportDirectory):
        return import_directory(payload.path, db, settings, payload.recursive)

    @app.post("/api/import/choose-directory")
    def choose_directory():
        if not folder_picker.acquire(blocking=False):
            raise HTTPException(409, "文件夹选择窗口已打开")
        try:
            result = subprocess.run(
                [sys.executable, str(Path(__file__).with_name("folder_picker.py"))],
                capture_output=True, text=True, encoding="utf-8", timeout=180, check=True,
            )
            return {"path": json.loads(result.stdout)}
        except subprocess.TimeoutExpired:
            raise HTTPException(408, "选择文件夹超时，请重新打开或直接粘贴路径") from None
        except (OSError, subprocess.CalledProcessError, ValueError):
            raise HTTPException(503, "无法打开本机文件夹选择窗口，请直接粘贴路径") from None
        finally:
            folder_picker.release()

    @app.post("/api/import/upload")
    async def upload(files: list[UploadFile] = File(...)):
        if len(files) > 100:
            raise ValueError("一次最多上传 100 张，大批原图建议使用本地目录")
        assets, errors = [], []
        collection = new_id("upload_batch")
        for file in files:
            filename = Path((file.filename or "image").replace("\\", "/")).name
            suffix = Path(filename).suffix.lower()
            if suffix not in SUPPORTED:
                errors.append({"name": filename, "reason": "格式未支持，RAW/DNG 延期"})
                continue
            path = settings.runtime / "uploads" / f"{new_id('upload')}{suffix}"
            size = 0
            try:
                with path.open("xb") as handle:
                    while chunk := await file.read(1024 * 1024):
                        size += len(chunk)
                        if size > settings.max_upload_bytes:
                            raise ValueError("上传文件超过 100MB 上限")
                        handle.write(chunk)
                result = import_image(path, db, settings, display_name=filename, import_collection=collection)
                assets.append(result["id"])
            except Exception as error:
                errors.append({"name": filename, "reason": str(error)})
                path.unlink(missing_ok=True)
        return {"asset_ids": assets, "imported": len(assets), "skipped": errors, "skipped_count": len(errors)}

    def collect_visual_reviews(session, target_ids: set[str], batch_id: str | None = None) -> tuple[dict[str, list[dict]], dict[str, list[dict]]]:
        if not target_ids:
            return {}, {}
        rev_stmt = select(AgentReview.id, AgentReview.content, AgentReview.created_at).where(
            ~AgentReview.job_id.in_(hidden_jobs())
        )
        if batch_id:
            rev_stmt = rev_stmt.where(
                AgentReview.job_id.in_(select(BatchJob.job_id).where(BatchJob.batch_id == batch_id))
            )
        agent_by_asset: dict[str, list[dict]] = {}
        human_by_asset: dict[str, list[dict]] = {}
        seen_model: dict[str, set[str]] = {}
        for rev_id, content, rev_created in session.execute(rev_stmt.order_by(AgentReview.created_at.desc())):
            if not isinstance(content, dict):
                continue
            reviewer_type = str(content.get("reviewer_type") or "unknown")
            if reviewer_type not in {"agent", "human"}:
                continue
            src = str(content.get("source") or ("人工核查" if reviewer_type == "human" else "LLM"))
            rname = str(content.get("reviewer_name") or "")
            rid = content.get("reviewer_id")
            purpose = str(content.get("review_purpose") or "review")
            model_label = short_model_name(src, rname) if reviewer_type == "agent" else (rname or src)
            model_key = model_label.lower()
            items_list = content.get("items")
            if isinstance(items_list, list) and items_list:
                for it in items_list:
                    if not isinstance(it, dict):
                        continue
                    img_id = it.get("image_id")
                    if img_id not in target_ids:
                        continue
                    entry = {
                        "id": rev_id,
                        "model": model_label,
                        "source": rname or src,
                        "reviewer_type": reviewer_type,
                        "reviewer_name": rname,
                        "reviewer_id": rid,
                        "review_purpose": purpose,
                        "verdict": it.get("verdict") or "pending",
                        "saw_images": bool(it.get("saw_images")),
                        "observation": str(it.get("observation") or ""),
                        "score_review": str(it.get("score_review") or ""),
                        "conflicts": str(it.get("conflicts") or ""),
                        "recommendation": str(it.get("recommendation") or ""),
                        "evidence_scope": str(it.get("evidence_scope") or ""),
                        "confidence": str(it.get("confidence") or "unknown"),
                        "created_at": rev_created,
                        "count": 1,
                    }
                    if reviewer_type == "human":
                        human_by_asset.setdefault(img_id, []).append(entry)
                    else:
                        seen = seen_model.setdefault(img_id, set())
                        if model_key in seen:
                            continue
                        seen.add(model_key)
                        agent_by_asset.setdefault(img_id, []).append(entry)
            else:
                for img_id in content.get("image_ids") or []:
                    if img_id not in target_ids:
                        continue
                    entry = {
                        "id": rev_id,
                        "model": model_label,
                        "source": rname or src,
                        "reviewer_type": reviewer_type,
                        "reviewer_name": rname,
                        "reviewer_id": rid,
                        "review_purpose": purpose,
                        "verdict": "pending",
                        "saw_images": bool(content.get("saw_images")),
                        "observation": str(content.get("summary") or ""),
                        "score_review": "",
                        "conflicts": "",
                        "recommendation": str(content.get("recommendation") or ""),
                        "evidence_scope": str(content.get("evidence_scope") or ""),
                        "confidence": "unknown",
                        "created_at": rev_created,
                        "count": 1,
                    }
                    if reviewer_type == "human":
                        human_by_asset.setdefault(img_id, []).append(entry)
                    else:
                        seen = seen_model.setdefault(img_id, set())
                        if model_key in seen:
                            continue
                        seen.add(model_key)
                        agent_by_asset.setdefault(img_id, []).append(entry)
        return agent_by_asset, human_by_asset

    @app.get("/api/assets")
    def assets(offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=100),
               q: str = "", selected: bool = False, originals: bool = True,
               view: Literal["source", "prepared", "references", "all"] = "source",
               sort: Literal["newest", "oldest", "name_asc", "name_desc", "quality", "aesthetic", "quality_asc", "quality_desc", "aesthetic_asc", "aesthetic_desc", "qrealign_asc", "qrealign_desc", "ap_asc", "ap_desc"] = "newest",
               score_state: Literal["all", "scored", "unscored"] = "all",
               score_kind: Literal["quality", "aesthetic", "qrealign", "aesthetic_predictor"] = "aesthetic",
               score_min: float | None = Query(None, ge=0, le=100),
               score_max: float | None = Query(None, ge=0, le=100),
               batch_id: str | None = Query(None),
               folder: str | None = Query(None),
               ids: str | None = Query(None),
               group_id: str | None = Query(None, deprecated=True)):
        if group_id:
            raise ValueError("分类筛选已移除，请直接选择图片")
        parsed_ids = [x.strip() for x in ids.split(",") if x.strip()][:500] if ids is not None else None
        with db.session() as session:
            query = asset_filter_query(session, view=view, q=q, selected=selected,
                                       score_state=score_state, originals=originals,
                                       score_kind=score_kind, score_min=score_min, score_max=score_max,
                                       batch_id=batch_id, folder=folder, ids=parsed_ids)
            total = session.scalar(select(func.count()).select_from(query.subquery()))
            owner_expr = func.coalesce(Asset.parent_id, Asset.id)
            page_subq = query.order_by(*asset_order(sort)).offset(offset).limit(limit)
            joined_rows = list(
                session.execute(
                    page_subq.add_columns(InputPreparation).outerjoin(
                        InputPreparation, InputPreparation.asset_id == owner_expr
                    )
                )
            )
            rows = [r[0] for r in joined_rows]
            profiles = {
                r[1].asset_id: row_dict(r[1])
                for r in joined_rows
                if r[1] is not None
            }
            summaries = {}
            summary_rank = {}
            model_scores = {}
            if rows:
                page_ids = [asset.id for asset in rows]
                page_id_set = set(page_ids)
                latest_by_model = select(
                    Assessment.id, Assessment.asset_id, Assessment.task, Assessment.score, Assessment.model_id,
                    Assessment.provenance, Assessment.created_at,
                    func.row_number().over(
                        partition_by=(Assessment.asset_id, Assessment.task, Assessment.model_id),
                        order_by=(Assessment.created_at.desc(), Assessment.id.desc()),
                    ).label("mrank"),
                ).where(
                    Assessment.asset_id.in_(page_ids), Assessment.model_id.not_in(RETIRED_MODEL_IDS),
                    Assessment.score.is_not(None),
                ).subquery()
                for row in session.execute(select(latest_by_model).where(latest_by_model.c.mrank == 1)):
                    prov = row.provenance or {}
                    entry = {
                        "task": row.task, "model_id": row.model_id, "score": row.score,
                        "assessment_id": row.id, "size": prov.get("size"),
                    }
                    model_scores.setdefault(row.asset_id, []).append(entry)
                    rank_key = (row.created_at, row.id)
                    if rank_key > summary_rank.get((row.asset_id, row.task), ("", "")):
                        summary_rank[(row.asset_id, row.task)] = rank_key
                        summaries.setdefault(row.asset_id, {})[row.task] = {
                            "score": row.score, "assessment_id": row.id, "model_id": row.model_id,
                            "size": prov.get("size"),
                        }
                llm_reviews_map, human_reviews_map = collect_visual_reviews(session, page_id_set, batch_id=batch_id)
            else:
                llm_reviews_map, human_reviews_map = {}, {}
            result = []
            for asset in rows:
                owner_id = asset.parent_id if asset.metadata_json.get("rendition_kind") == "standardized" else asset.id
                asset_llms = llm_reviews_map.get(asset.id, [])
                asset_humans = human_reviews_map.get(asset.id, [])
                result.append({**row_dict(asset), "tags": [tag for tag in asset.tags
                    if tag.get("source") not in RETIRED_MODEL_IDS], "scores": summaries.get(asset.id, {}),
                    "model_scores": model_scores.get(asset.id, []),
                    "llm_reviews": asset_llms,
                    "llm_review": asset_llms[0] if asset_llms else None,
                    "human_reviews": asset_humans,
                    "preparation": profiles.get(owner_id)})
        return {"items": result, "total": total, "offset": offset, "has_more": offset + len(result) < total}

    @app.get("/api/assets/ids")
    def asset_ids(q: str = "", selected: bool = False, originals: bool = True,
                  view: Literal["source", "prepared", "references", "all"] = "source",
                  sort: Literal["newest", "oldest", "name_asc", "name_desc", "quality", "aesthetic", "quality_asc", "quality_desc", "aesthetic_asc", "aesthetic_desc", "qrealign_asc", "qrealign_desc", "ap_asc", "ap_desc"] = "newest",
                  score_state: Literal["all", "scored", "unscored"] = "all",
                  score_kind: Literal["quality", "aesthetic", "qrealign", "aesthetic_predictor"] = "aesthetic",
                  score_min: float | None = Query(None, ge=0, le=100),
                  score_max: float | None = Query(None, ge=0, le=100),
                  batch_id: str | None = Query(None),
                  folder: str | None = Query(None),
                  ids: str | None = Query(None),
                  group_id: str | None = Query(None, deprecated=True)):
        if group_id:
            raise ValueError("分类筛选已移除，请直接选择图片")
        parsed_ids = [x.strip() for x in ids.split(",") if x.strip()][:500] if ids is not None else None
        with db.session() as session:
            query = asset_filter_query(session, view=view, q=q, selected=selected,
                                       score_state=score_state, originals=originals,
                                       score_kind=score_kind, score_min=score_min, score_max=score_max,
                                       batch_id=batch_id, folder=folder, ids=parsed_ids)
            ids_out = [asset.id for asset in session.scalars(query.order_by(*asset_order(sort)))]
        return {"ids": ids_out, "total": len(ids_out)}

    @app.get("/api/folders")
    def source_folders():
        with db.session() as session:
            removed = select(LibraryRemoval.asset_id)
            refs = select(InputPreparation.asset_id).where(InputPreparation.content_kind != "photo")
            rows = session.execute(
                select(Asset.path, Asset.created_at).where(
                    Asset.parent_id.is_(None),
                    ~Asset.id.in_(removed),
                    ~Asset.id.in_(refs),
                )
            ).all()
            grouped: dict[str, dict] = {}
            for apath, created_at in rows:
                parent = Path(apath).parent
                key = str(parent)
                entry = grouped.get(key)
                if not entry:
                    label = parent.name or key
                    if parent.parent and parent.parent.name and len(label) < 16:
                        label = f"{parent.parent.name}/{label}"
                    grouped[key] = {"path": key, "label": label, "count": 1, "latest_at": created_at}
                else:
                    entry["count"] += 1
                    if created_at > entry["latest_at"]:
                        entry["latest_at"] = created_at
            items = sorted(grouped.values(), key=lambda x: x["latest_at"], reverse=True)
            return {"items": items[:50], "total": len(items)}

    @app.get("/api/assets/{asset_id}")
    def asset_detail(asset_id: str, include_retired: bool = False, job_id: str | None = None):
        with db.session() as session:
            asset = session.get(Asset, asset_id)
            if not asset:
                raise HTTPException(404, "图片不存在")
            preparation = preparation_info(session, asset_id) if (
                asset.parent_id is None or asset.metadata_json.get("rendition_kind") == "standardized") else None
            query = select(Assessment).where(Assessment.asset_id == asset_id)
            scoped_images = None
            scoped_boxes = set()
            if job_id:
                job = session.get(Job, job_id)
                if not job or not visible_job(session, job.id):
                    raise ValueError("任务不存在")
                scoped_images = set(job_result_assets(job))
                if asset_id not in scoped_images:
                    raise ValueError("图片不在所选任务范围内")
                from .review_integrity import context_allowed
                if not context_allowed(session, job, asset_id):
                    raise HTTPException(409, "独立看图阶段不提供已有评测或元数据；请使用/brief和图片预览，封存观察后通过/context解锁")
                allowed = set(job.outputs["_review_scope"]["assessment_ids"]) if "_review_scope" in job.outputs else snapshot(session, job.plan["batch_id"])[3]
                query = query.where(Assessment.id.in_(allowed))
                scoped_boxes = {key for ref, values in job.outputs.items() if ref.endswith(".boxes") for key in values}
            if not include_retired:
                query = query.where(Assessment.model_id.not_in(RETIRED_MODEL_IDS))
            root_id = asset.id
            cursor = asset
            while cursor.parent_id:
                parent = session.get(Asset, cursor.parent_id)
                if not parent or parent.id == root_id:
                    break
                cursor = parent
                root_id = parent.id
            family = list(session.scalars(select(Asset).where((Asset.id == root_id) | (Asset.parent_id == root_id)).order_by(Asset.created_at)))
            child_ids = [a.id for a in family if a.id != root_id]
            if child_ids:
                grandchildren = list(session.scalars(select(Asset).where(Asset.parent_id.in_(child_ids)).order_by(Asset.created_at)))
                seen_fam = {a.id for a in family}
                family.extend(a for a in grandchildren if a.id not in seen_fam)
            versions = []
            for item in family:
                if scoped_images is not None and item.id not in scoped_images:
                    continue
                kind = item.metadata_json.get("rendition_kind") or ("crop" if item.parent_id else "source")
                versions.append({"id": item.id, "name": item.name, "kind": kind,
                                 "width": item.width, "height": item.height, "selected": item.selected})
            if job_id is None:
                detail_llms_map, detail_humans_map = collect_visual_reviews(session, {asset_id})
                detail_llms = detail_llms_map.get(asset_id, [])
                detail_humans = detail_humans_map.get(asset_id, [])
            else:
                detail_llms, detail_humans = [], []
            return {**row_dict(asset), "content_id": "sha256:"+asset.sha256, "tags": [tag for tag in asset.tags
                if include_retired or tag.get("source") not in RETIRED_MODEL_IDS],
                "preparation": preparation, "versions": versions, "assessments": [{**row_dict(row),
                "retired": row.model_id in RETIRED_MODEL_IDS} for row in session.scalars(
                    query.order_by(Assessment.created_at.desc()))],
                "llm_reviews": detail_llms,
                "llm_review": detail_llms[0] if detail_llms else None,
                "human_reviews": detail_humans,
                "assessment_scope": "job" if job_id else "history",
                "crops": [row_dict(row) for row in session.scalars(select(Crop).where(Crop.asset_id == asset_id))
                    if scoped_images is None or row.rendition_id in scoped_images or row.id in scoped_boxes]}

    @app.get("/api/assets/{asset_id}/content")
    def same_content(asset_id: str):
        with db.session() as session:
            asset = session.get(Asset, asset_id)
            if not asset:
                raise HTTPException(404, "图片不存在")
            related = list(session.scalars(select(Asset).where(Asset.sha256 == asset.sha256).order_by(Asset.created_at)))
            locations = list(session.scalars(select(AssetLocation).where(AssetLocation.sha256 == asset.sha256)))
            return {"image_id": asset_id, "content_id": "sha256:"+asset.sha256, "sha256": asset.sha256,
                "assets": [{k: row_dict(a)[k] for k in ("id", "path", "name", "parent_id", "created_at")} for a in related],
                "locations": [{"path": a.path, "exists": Path(a.path).is_file(), "first_seen": a.first_seen} for a in locations],
                "note": "只关联字节相同的内容，不合并标签、保留状态或父子版本。路径是否存在不等于哈希已复核；实际读取时校验。"}

    @app.get("/api/assets/{asset_id}/image")
    def asset_image(asset_id: str, thumbnail: bool = True):
        with db.session() as session:
            asset = session.get(Asset, asset_id)
        if not asset:
            raise HTTPException(404, "图片不存在")
        path = ensure_thumbnail(asset, settings, db) if thumbnail else safe_asset_path(asset, db)
        return FileResponse(path)

    @app.get("/api/assets/{asset_id}/view")
    def rgb_view(asset_id: str, max_edge: int | None = Query(default=None, ge=224, le=2048)):
        import io
        from PIL import Image
        from .images import decode
        with db.session() as session:
            asset = session.get(Asset, asset_id)
        if not asset:
            raise HTTPException(404, "图片不存在")
        image, _ = decode(safe_asset_path(asset, db), settings)
        try:
            width, height = image.size
            if max_edge is not None:
                image.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
            with io.BytesIO() as buffer:
                image.save(buffer, format="PNG", compress_level=2)
                content = buffer.getvalue()
        finally:
            image.close()
        return Response(content, media_type="image/png", headers={
            "X-Review-Source-Width": str(width), "X-Review-Source-Height": str(height)})

    @app.get("/api/assets/{asset_id}/region")
    def source_region(asset_id: str, x: int = Query(ge=0), y: int = Query(ge=0),
                      width: int = Query(ge=1, le=2048), height: int = Query(ge=1, le=2048)):
        import io
        from .images import decode
        with db.session() as session:
            asset = session.get(Asset, asset_id)
        if not asset:
            raise HTTPException(404, "图片不存在")
        if x + width > asset.width or y + height > asset.height:
            raise ValueError("局部坐标超出该版本解码后的尺寸；不会静默裁去或放大")
        image, _ = decode(safe_asset_path(asset, db), settings)
        try:
            region = image.crop((x, y, x + width, y + height))
            try:
                # No resize: these are the decoded full-resolution source pixels.
                region.info.clear()
                with io.BytesIO() as buffer:
                    region.save(buffer, format="PNG", compress_level=2)
                    content = buffer.getvalue()
            finally:
                region.close()
        finally:
            image.close()
        return Response(content, media_type="image/png", headers={
            "X-Review-Source-Width": str(asset.width), "X-Review-Source-Height": str(asset.height),
            "X-Review-Region-Box": f"{x},{y},{width},{height}", "X-Review-Region-Scale": "1",
            "X-Review-View-Kind": "source-region"})

    @app.patch("/api/assets/{asset_id}")
    def update_asset(asset_id: str, payload: dict):
        if set(payload) - {"selected", "tags"}:
            raise ValueError("只允许修改人工选择与标签")
        with db.session() as session:
            asset = session.get(Asset, asset_id)
            if not asset:
                raise HTTPException(404, "图片不存在")
            if "selected" in payload:
                if not isinstance(payload["selected"], bool):
                    raise ValueError("selected 必须为布尔值")
                asset.selected = payload["selected"]
            if "tags" in payload:
                if not isinstance(payload["tags"], list) or len(payload["tags"]) > 30:
                    raise ValueError("最多 30 个标签")
                asset.tags = [{"label": str(tag)[:40], "source": "manual", "confirmed": True} for tag in payload["tags"]]
            return row_dict(asset)

    @app.post("/api/assets/remove")
    def remove_assets(payload: AssetRemove):
        ids = list(dict.fromkeys(payload.image_ids))
        with db.session() as session:
            assets = [session.get(Asset, key) for key in ids]
            if any(asset is None for asset in assets):
                raise HTTPException(404, "有图片不存在，未执行移除")
            already = set(session.scalars(select(LibraryRemoval.asset_id).where(LibraryRemoval.asset_id.in_(ids))))
            new_ids = [key for key in ids if key not in already]
            for key in new_ids:
                session.add(LibraryRemoval(asset_id=key, reason="library"))
        return {"removed": len(new_ids), "already_removed": len(already), "ids": new_ids,
                "source_files_kept": True}

    @app.post("/api/preparations/query")
    def preparation_query(payload: PreparationQuery):
        with db.session() as session:
            rows, seen = [], set()
            for key in payload.image_ids:
                info = preparation_info(session, key)
                if info["source"]["id"] not in seen:
                    rows.append(info)
                    seen.add(info["source"]["id"])
            return {"items": rows}

    @app.patch("/api/assets/{asset_id}/preparation")
    def preparation_update(asset_id: str, payload: PreparationUpdate):
        return update_profile(db, asset_id, payload.model_dump(exclude_unset=True, exclude_none=True))

    @app.get("/api/assets/{asset_id}/preparation/preview")
    def preparation_preview(asset_id: str, rotation: int = Query(0)):
        from PIL import Image
        import io
        if rotation not in (0, 90, 180, 270):
            raise ValueError("预览方向需为 0/90/180/270 度")
        with db.session() as session:
            asset = source_asset(session, asset_id)
        path = preview_path(settings, asset, rotation)
        if path.is_file():
            return FileResponse(path)
        with Image.open(settings.runtime / "thumbnails" / f"{asset.id}.jpg") as source:
            image = rotate_image(source, rotation)
            buffer = io.BytesIO()
            image.save(buffer, format="JPEG", quality=90)
            image.close()
        return Response(buffer.getvalue(), media_type="image/jpeg")

    @app.post("/api/crops")
    def create_crop(payload: CropRequest):
        with db.session() as session:
            if not session.get(Asset, payload.image_id):
                raise ValueError("原图不存在")
            crop = Crop(id=new_id("crop"), asset_id=payload.image_id, box=validate_box(payload.box),
                        origin="manual", provenance={"source": "manual", "coordinate_space": "oriented_rgb"})
            session.add(crop)
            return row_dict(crop)

    def expand_scope(plan: Plan) -> tuple[list[str], list[dict], dict]:
        ids = list(plan.scope.image_ids)
        with db.session() as session:
            ids = list(dict.fromkeys(ids))
            if not ids:
                raise ValueError("请先导入并选择图片")
            for key in ids:
                if not session.get(Asset, key):
                    raise ValueError(f"图片不存在：{key}")
            for key in plan.scope.crop_ids:
                crop = session.get(Crop, key)
                if not crop or crop.asset_id not in ids:
                    raise ValueError("指定裁剪框不存在或父图超出任务范围")
            excluded, mappings = [], {key: key for key in ids}
            models = [node for node in plan.nodes if REGISTRY[node.type]["model"]]
            if models:
                by_id = {node.id: node for node in plan.nodes}

                def prepared_branch(reference):
                    if reference.startswith("input."):
                        return False
                    producer = by_id[reference.split(".")[0]]
                    if producer.type in {"standardize_inputs", "auto_prepare_inputs"}:
                        return True
                    return "images" in producer.inputs and prepared_branch(producer.inputs["images"])

                # A preparation node owns the transformation on its branch. Do not demand a copy
                # before the job has had an opportunity to create it.
                policy = "as_selected" if all(prepared_branch(node.inputs["images"]) for node in models) else plan.scope.input_policy
                ids, excluded, mappings = resolve_review_inputs(session, ids, policy, db=db)
                if not ids:
                    raise ValueError("联系表/参考图不参与照片评测，请选择照片或修改资料类型")
                for key in plan.scope.crop_ids:
                    if session.get(Crop, key).asset_id not in ids:
                        raise ValueError("人工裁剪框属于源文件，请使用原文件输入策略，避免套用到不同标准化坐标")
        return ids, excluded, mappings

    def hidden_jobs():
        return select(BatchJob.job_id).where(BatchJob.batch_id.in_(
            select(ReviewBatch.id).where(ReviewBatch.deleted_at.is_not(None))))

    @app.get("/api/batches")
    def batches(offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=100),
                image_ids: str | None = Query(None), include_empty: bool = Query(True)):
        requested = [x.strip() for x in (image_ids or "").split(",") if x.strip()]
        with db.session() as session:
            query = select(ReviewBatch).where(ReviewBatch.deleted_at.is_(None))
            all_rows = list(session.scalars(query.order_by(ReviewBatch.created_at.desc(), ReviewBatch.id)))
            if requested:
                req_set = set(requested)
                matched = []
                for b in all_rows:
                    _, _, scope, *_ = snapshot(session, b.id)
                    if req_set <= scope:
                        rec = batch_record(session, b)
                        if include_empty or not rec["is_empty_shell"]:
                            matched.append(rec)
                total = len(matched)
                page_rows = matched[offset:offset + limit]
                return {"items": page_rows, "total": total, "effective_total": sum(1 for r in matched if not r["is_empty_shell"]),
                        "empty_shell_ids": [r["id"] for r in matched if r["is_empty_shell"]],
                        "offset": offset, "has_more": offset + len(page_rows) < total}
            all_records = [batch_record(session, b) for b in all_rows]
            empty_shell_ids = [r["id"] for r in all_records if r["is_empty_shell"]]
            effective_records = [r for r in all_records if not r["is_empty_shell"]]
            visible = all_records if include_empty else effective_records
            total = len(visible)
            page_rows = visible[offset:offset + limit]
            return {"items": page_rows, "total": total, "effective_total": len(effective_records),
                    "empty_shell_ids": empty_shell_ids,
                    "offset": offset, "has_more": offset + len(page_rows) < total}

    @app.post("/api/batches")
    def create_batch(payload: BatchCreate):
        with db.session() as session:
            batch = ReviewBatch(id=new_id("batch"), name=payload.name.strip())
            if not batch.name:
                raise ValueError("批次名称不能为空")
            session.add(batch)
            session.flush()
            return row_dict(batch)

    @app.get("/api/batches/{batch_id}")
    def get_batch(batch_id: str):
        return batch_detail(db, batch_id)

    @app.patch("/api/batches/{batch_id}")
    def rename_batch(batch_id: str, payload: BatchCreate):
        name = payload.name.strip()
        if not name:
            raise ValueError("批次名称不能为空")
        with db.session() as session:
            batch = session.get(ReviewBatch, batch_id)
            if not batch or batch.deleted_at:
                raise HTTPException(404, "批次不存在或已移除")
            batch.name = name
            session.flush()
            return batch_record(session, batch)

    @app.post("/api/batches/delete-preview")
    def preview_batch_removal(payload: BatchRemovalRequest):
        with db.session() as session:
            preview = report_deletion_plan(session, settings, payload.batch_ids)
            preview.pop("files", None)
            preview.pop("exclusive_asset_ids", None)
            return preview

    @app.post("/api/batches/remove")
    def delete_batches(payload: BatchRemovalRequest):
        return remove_batches(db, settings, payload.batch_ids, payload.delete_reports, payload.remove_from_library)

    @app.post("/api/batches/{batch_id}/clear-reviews")
    def clear_batch_reviews(batch_id: str, payload: ClearBatchReviews):
        from .db import ReviewObservation
        target_ids = set(dict.fromkeys(payload.image_ids))
        with db.session() as session:
            session.connection().exec_driver_sql("BEGIN IMMEDIATE")
            batch = session.get(ReviewBatch, batch_id)
            if not batch or batch.deleted_at:
                raise HTTPException(404, "批次不存在或已移除")
            job_ids = list(session.scalars(select(BatchJob.job_id).where(BatchJob.batch_id == batch_id)))
            deleted_reviews, updated_reviews = 0, 0
            if job_ids:
                for rev in list(session.scalars(select(AgentReview).where(AgentReview.job_id.in_(job_ids)))):
                    content = dict(rev.content or {})
                    changed = False
                    if isinstance(content.get("items"), list):
                        orig_len = len(content["items"])
                        kept_items = [it for it in content["items"] if not (isinstance(it, dict) and it.get("image_id") in target_ids)]
                        if len(kept_items) != orig_len:
                            content["items"] = kept_items
                            changed = True
                    if isinstance(content.get("image_ids"), list):
                        orig_ids = list(content["image_ids"])
                        kept_ids = [aid for aid in orig_ids if aid not in target_ids]
                        if len(kept_ids) != len(orig_ids):
                            content["image_ids"] = kept_ids
                            changed = True
                    if not changed:
                        continue
                    remaining_items = content.get("items")
                    remaining_ids = content.get("image_ids")
                    if (isinstance(remaining_items, list) and len(remaining_items) == 0) or (
                        not isinstance(remaining_items, list) and isinstance(remaining_ids, list) and len(remaining_ids) == 0
                    ):
                        session.delete(rev)
                        deleted_reviews += 1
                    else:
                        rev.content = content
                        updated_reviews += 1
                for obs in list(session.scalars(select(ReviewObservation).where(
                    ReviewObservation.request_id.in_(job_ids),
                    ReviewObservation.image_id.in_(target_ids),
                ))):
                    session.delete(obs)
        return {
            "batch_id": batch_id,
            "cleared_images": len(target_ids),
            "deleted_reviews": deleted_reviews,
            "updated_reviews": updated_reviews,
            "note": "仅清除所选照片在本批次内的 LLM 评语；原图、裁剪图和本地评分均保留。",
        }

    @app.post("/api/export/preview-names")
    def preview_export_names(payload: ExportPreviewRequest):
        from .core import export_destination
        from .engine import preferred_export_name
        with db.session() as session:
            assets = [session.get(Asset, key) for key in payload.image_ids]
            if any(a is None for a in assets):
                raise HTTPException(404, "有照片不存在")
            roots: dict[str, Asset] = {}
            crop_indices: dict[str, int] = {}
            root_ids: set[str] = set()
            for asset in assets:
                cur = asset
                seen = {cur.id}
                while cur.parent_id:
                    parent = session.get(Asset, cur.parent_id)
                    if not parent or parent.id in seen:
                        break
                    seen.add(parent.id)
                    cur = parent
                roots[asset.id] = cur
                root_ids.add(cur.id)
            if root_ids:
                family_children = list(session.scalars(
                    select(Asset).where(Asset.parent_id.in_(root_ids)).order_by(Asset.created_at, Asset.id)
                ))
                child_ids = [c.id for c in family_children]
                grandchildren = list(session.scalars(
                    select(Asset).where(Asset.parent_id.in_(child_ids)).order_by(Asset.created_at, Asset.id)
                )) if child_ids else []
                parent_to_root = {c.id: c.parent_id for c in family_children}
                per_root_crops: dict[str, list[Asset]] = {}
                for c in [*family_children, *grandchildren]:
                    if (c.metadata_json or {}).get("rendition_kind") == "standardized":
                        continue
                    rid = parent_to_root.get(c.parent_id, c.parent_id)
                    if rid in root_ids:
                        per_root_crops.setdefault(rid, []).append(c)
                for rid, clist in per_root_crops.items():
                    clist.sort(key=lambda x: (x.created_at, x.id))
                    for idx, c in enumerate(clist, start=1):
                        crop_indices[c.id] = idx
        target = export_destination(payload.destination, settings, [Path(a.path) for a in assets])
        output_dir = target if payload.flat else (target / "preview" / "copy")
        used_lower: set[str] = set()
        items = []
        for asset in assets:
            src_suffix = Path(asset.path).suffix
            base_probe = preferred_export_name(asset, roots.get(asset.id), crop_indices.get(asset.id), src_suffix, set(), Path("__nonexistent_probe__"))
            real_dest = preferred_export_name(asset, roots.get(asset.id), crop_indices.get(asset.id), src_suffix, used_lower, output_dir)
            items.append({
                "asset_id": asset.id,
                "filename": real_dest.name,
                "renamed_for_collision": real_dest.name.lower() != base_probe.name.lower(),
                "already_exists_same": real_dest.exists(),
            })
        return {"destination": str(target), "items": items}

    @app.post("/api/artifacts/open-directory")
    def open_export_directory(payload: OpenExportDirectory):
        import os
        target = Path(payload.path).expanduser().resolve()
        if not target.is_dir():
            raise HTTPException(404, "目标导出目录不存在")
        # Only open directories that match a registered exported artifact destination or report folder
        allowed = False
        with db.session() as session:
            for art in session.scalars(select(Artifact)):
                art_parent = Path(art.path).resolve().parent
                meta_dest = art.metadata_json.get("destination") if isinstance(art.metadata_json, dict) else None
                candidates = [art_parent, art_parent.parent]
                if meta_dest:
                    try:
                        candidates.append(Path(meta_dest).resolve())
                    except OSError:
                        pass
                if any(target == c for c in candidates):
                    allowed = True
                    break
        if not allowed:
            raise HTTPException(403, "只能打开程序已导出的目标目录")
        if os.name == "nt":
            os.startfile(str(target))
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(target)])
        else:
            subprocess.Popen(["xdg-open", str(target)])
        return {"opened": True, "path": str(target)}

    @app.get("/api/skills/sync-status")
    def skill_sync_status():
        from .skill_sync import get_skill_sync_status
        return get_skill_sync_status(settings)

    @app.post("/api/skills/sync")
    def skill_sync_apply(payload: SkillSyncRequest):
        from .skill_sync import sync_skills_to_target
        return sync_skills_to_target(settings, payload.target_id)

    @app.post("/api/plans/preset")
    def preset(payload: PresetRequest):
        values = payload.model_dump()
        values["name"] = values.pop("preset")
        plan = make_preset(**values)
        validate_mode_plan(runtime_options(settings), plan)
        return plan.model_dump()

    @app.post("/api/plans/validate")
    def check_plan(payload: Plan):
        result = validate_plan(payload)
        validate_mode_plan(runtime_options(settings), payload)
        result["usage_mode"] = runtime_options(settings)["usage_mode"]
        ids, excluded, mappings = expand_scope(payload)
        with db.session() as session:
            parent = validate_report_scope(session, payload, ids)
            if parent is not None:
                result["report_parent"] = str(parent)
        result["images"] = len(ids)
        result["excluded_inputs"] = excluded
        result["input_mappings"] = [{"selected_id": key, "actual_id": value} for key, value in mappings.items() if key != value]
        result["readiness"] = (
            [row for row in model_status(settings) if row["id"] in result["models"]] if result["models"] else []
        )
        sizes = list(dict.fromkeys(node.params.get("size", "mini") for node in payload.nodes
            if REGISTRY[node.type]["model"] == "qrealign"))
        if sizes:
            result["readiness"] = [row for row in result["readiness"] if row["id"] != "qrealign"]
            for size in sizes:
                result["readiness"].extend(row for row in model_status(settings, qrealign_size=size) if row["id"] == "qrealign")
        return result

    def validate_report_scope(session, plan: Plan, ids: list[str]):
        from .reports import report_parent_for_paths, report_selection

        report_nodes = [node for node in plan.nodes if
                        node.type == "export_report" and node.inputs["images"] == "input.images"]
        if not report_nodes:
            if plan.batch_id:
                batch = session.get(ReviewBatch, plan.batch_id)
                if not batch or batch.deleted_at:
                    raise ValueError("批次不存在或已移除")
            return None
        allowed = set(ids)
        if plan.batch_id:
            _, jobs, images, _, _ = snapshot(session, plan.batch_id)
            if jobs:
                allowed = images if all(n.type == "export_report" for n in plan.nodes) else images | allowed
        parent = None
        for node in report_nodes:
            selection = report_selection(session, ids, node.params.get("include_related", True),
                                         node.params.get("include_original", True), allowed)
            parent = report_parent_for_paths(settings, node.params, (root.path for _, root in selection))
        return parent

    @app.post("/api/jobs")
    def create_job(payload: Plan):
        if any(n.type in {"configure_runtime", "external_review", "human_review"} for n in payload.nodes):
            raise ValueError("本机配置或外部复核请使用对应专用接口")
        validate_plan(payload)
        validate_mode_plan(runtime_options(settings), payload)
        ids, excluded, mappings = expand_scope(payload)
        job = Job(id=new_id("job"), name=payload.name, status="queued", plan=payload.model_dump(), asset_ids=ids,
                  outputs={}, errors=[])
        with db.session() as session:
            session.connection().exec_driver_sql("BEGIN IMMEDIATE")
            if calibration_pending(session):
                raise ValueError("本机配置测试中，请完成后再提交照片评测")
            validate_report_scope(session, payload, ids)
            session.add(job)
            session.flush()
            batch = attach_job(session, job, payload.batch_id)
        return {**row_dict(job), "batch_id": batch.id}

    @app.get("/api/jobs")
    def jobs(limit: int = Query(30, ge=1, le=100)):
        with db.session() as session:
            return [job_record(row) for row in session.scalars(select(Job).where(~Job.id.in_(hidden_jobs())).order_by(
                case((Job.status.in_(["running", "reviewing", "queued", "awaiting_agent", "pausing", "cancelling"]), 0), else_=1),
                Job.created_at.desc()).limit(limit))]

    def job_record(job):
        from .progress import job_progress
        with db.session() as session:
            progress = job_progress(session, job)
        record = {**row_dict(job), "outputs": {k: v for k, v in job.outputs.items() if not k.startswith("_")},
                  "batch_id": job.plan.get("batch_id"), "progress": progress}
        try:
            validate_plan(Plan.model_validate(job.plan))
            record["resume_unavailable_reason"] = None
        except ValueError as error:
            record["resume_unavailable_reason"] = str(error)
        return record

    @app.get("/api/jobs/{job_id}")
    def job_detail(job_id: str):
        with db.session() as session:
            job = session.get(Job, job_id)
            if not job or not visible_job(session, job.id):
                raise HTTPException(404, "任务不存在")
            return {**job_record(job), "runs": [row_dict(row) for row in session.scalars(select(NodeRun).where(NodeRun.job_id == job_id))]}

    @app.get("/api/jobs/{job_id}/progress")
    def compact_progress(job_id: str):
        from .progress import job_progress
        with db.session() as session:
            job = session.get(Job, job_id)
            if not job or not visible_job(session, job.id):
                raise HTTPException(404, "任务不存在")
            return job_progress(session, job)

    @app.post("/api/jobs/{job_id}/{action}")
    def control(job_id: str, action: Literal["pause", "resume", "cancel"]):
        with db.session() as session:
            job = session.get(Job, job_id)
            if not job or not visible_job(session, job.id):
                raise HTTPException(404, "任务不存在")
            if action == "pause" and job.status in ("queued", "running"):
                job.status = "pausing" if job.status == "running" else "paused"
            elif action == "resume" and job.status in ("paused", "failed", "partial_failed"):
                from .review_requests import is_review
                if is_review(job):
                    raise ValueError("外部复核请新建请求，不放入本地模型队列")
                plan = Plan.model_validate(job.plan)
                validate_plan(plan)
                validate_mode_plan(runtime_options(settings), plan)
                runs = list(session.scalars(select(NodeRun).where(NodeRun.job_id == job_id)))
                retry = {run.node_id for run in runs if run.status != "completed"}
                for _ in plan.nodes:
                    retry.update(n.id for n in plan.nodes if any(ref.split(".")[0] in retry for ref in n.inputs.values()))
                for run in runs:
                    if run.node_id in retry:
                        run.status = "queued"
                job.outputs = {key: value for key, value in job.outputs.items() if key.split(".")[0] not in retry}
                job.status = "queued"
            elif action == "cancel" and job.status in ("queued", "running", "paused", "pausing", "awaiting_agent", "reviewing"):
                job.status = "cancelling" if job.status in ("running", "pausing") else "cancelled"
            else:
                raise ValueError("当前状态不支持此操作")
            job.updated_at = now()
            return row_dict(job)

    @app.get("/api/artifacts")
    def artifacts(job_id: str | None = None):
        with db.session() as session:
            query = select(Artifact).where(~Artifact.job_id.in_(hidden_jobs()))
            if job_id:
                query = query.where(Artifact.job_id == job_id)
            return [row_dict(row) for row in session.scalars(query.order_by(Artifact.created_at.desc()).limit(100))]

    @app.get("/api/artifacts/{artifact_id}")
    def download_artifact(artifact_id: str):
        with db.session() as session:
            row = session.get(Artifact, artifact_id)
            if row and not visible_job(session, row.job_id):
                row = None
        if not row:
            raise HTTPException(404, "导出产物不存在")
        if not Path(row.path).is_file():
            raise HTTPException(404, "报告文件已移除或不可访问")
        return FileResponse(row.path)

    @app.get("/api/artifacts/{artifact_id}/{filename}")
    def report_resource(artifact_id: str, filename: str):
        with db.session() as session:
            row = session.get(Artifact, artifact_id)
            if row and not visible_job(session, row.job_id):
                row = None
        if not row or row.kind != "report" or Path(filename).name != filename:
            raise HTTPException(404, "报告资源不存在")
        path = Path(row.path).parent / filename
        allowed = {"report.html", "report.json", "scores.csv", "reviews.csv", "final-reviews.csv", "final-reviews.json", "report-metadata.json", "report.zip", "打开说明.txt"}
        if filename not in allowed and not (filename.startswith("img_") and filename.endswith(".jpg")):
            raise HTTPException(404, "报告资源不存在")
        if not path.is_file():
            raise HTTPException(404, "报告资源不存在")
        return FileResponse(path)

    @app.get("/api/agent/review-schema")
    def final_review_schema():
        from .final_reviews import FinalReview
        return FinalReview.model_json_schema()

    @app.post("/api/agent/reviews")
    def submit_agent_review(payload: dict):
        payload = validate_review(payload)
        from .review_integrity import agent_identity
        payload = agent_identity(payload, name=payload.get("source", "外部Agent"))
        if len(json.dumps(payload, ensure_ascii=False)) > 12000:
            raise ValueError("外部评审正文上限为 12000 字符，请拆分保存")
        job_id = payload.get("job_id")
        with db.session() as session:
            job = session.get(Job, job_id)
            if not job or not visible_job(session, job.id):
                raise ValueError("任务不存在")
            from .review_requests import is_review
            if is_review(job):
                raise ValueError("已接单复核需通过/review-requests/{id}/results携带接单凭据提交")
            batch = attach_job(session, job)
            session.flush()
            allowed_images = snapshot(session, batch.id)[2]
            if not set(payload.get("image_ids", [])) <= allowed_images:
                raise ValueError("评审图片超出任务范围")
            if payload.get("saw_images") and not payload.get("image_ids"):
                raise ValueError("声称看图时必须提供实际图片 ID")
            row = AgentReview(id=new_id("review"), job_id=job_id, content=payload)
            session.add(row)
            return row_dict(row)

    def job_result_assets(job):
        ids = list(job.asset_ids)
        plan = Plan.model_validate(job.plan)
        for node in plan.nodes:
            for port, kind in REGISTRY[node.type]["outputs"].items():
                if kind == "images":
                    ids.extend(job.outputs.get(f"{node.id}.{port}", []))
        return list(dict.fromkeys(ids))

    @app.get("/api/agent/results")
    def agent_results(job_id: str, offset: int = Query(0, ge=0), limit: int = Query(20, ge=1, le=50)):
        with db.session() as session:
            job = session.get(Job, job_id)
            if not job or not visible_job(session, job.id):
                raise HTTPException(404, "任务不存在")
            result_ids = job_result_assets(job)
            allowed_evaluations = snapshot(session, job.plan["batch_id"])[3] if job.plan.get("batch_id") else set()
            if "_review_scope" in job.outputs:
                allowed_evaluations = set(job.outputs["_review_scope"]["assessment_ids"])
            ids = result_ids[offset:offset + limit]
            items = []
            for key in ids:
                asset = session.get(Asset, key)
                from .review_integrity import context_allowed
                unlocked = context_allowed(session, job, key)
                assessments = list(session.scalars(select(Assessment).where(Assessment.asset_id == key,
                    Assessment.id.in_(allowed_evaluations),
                    Assessment.model_id.not_in(RETIRED_MODEL_IDS)).order_by(Assessment.created_at.desc()).limit(6)))
                items.append({"image_id": key, "name": asset.name if unlocked else "图片 "+key,
                    "parent_id": asset.parent_id, "assessments_locked": not unlocked, "assessments": [
                    {"id": row.id, "model": row.model_id, "task": row.task, "score": row.score,
                     "version": {k: row.provenance.get(k) for k in ("size", "adapter_version", "checkpoint_hash")},
                     "text_excerpt": row.evidence.get("text", "")[:600]} for row in assessments] if unlocked else []})
            response = {"job_id": job_id, "batch_id": job.plan.get("batch_id"), "status": job.status, "total": len(result_ids), "items": items,
                        "has_more": offset + len(items) < len(result_ids), "next_offset": offset + len(items),
                        "images_included": False}
        while len(json.dumps(response, ensure_ascii=False)) > 12000 and response["items"]:
            response["items"].pop()
            response["has_more"] = True
            response["next_offset"] = offset + len(response["items"])
        return response

    from .review_requests import install_review_routes
    install_review_routes(app, db, settings)
    from .human_reviews import install_human_routes
    install_human_routes(app, db)
    frontend = settings.root / "frontend" / "dist"
    if frontend.is_dir():
        app.mount("/", StaticFiles(directory=frontend, html=True), name="frontend")
    return app


app = create_app()

