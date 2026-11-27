from __future__ import annotations

import json
import math
import re
import shutil
import time
from pathlib import Path

from sqlalchemy import select

from .adapters import LABELS, ModelLoadError, ModelManager, runtime_options
from .usage_modes import validate_mode_model
from .batches import attach_job, record_assessment
from .core import Settings, digest_file, export_destination, stable_hash
from .db import Artifact, Assessment, Asset, Crop, Database, Job, NodeRun, new_id, now
from .images import PREPROCESS_VERSION, decode, safe_asset_path, save_working_image
from .plans import REGISTRY, Plan, validate_plan
from .preparation import automatic_prepare_input, inspect_input, standardize_input


class JobInterrupted(Exception):
    pass


def validate_box(box: list) -> list[float]:
    if len(box) != 4 or not all(isinstance(x, (float, int)) and math.isfinite(x) for x in box):
        raise ValueError("裁剪框需要四个有限数值")
    x1, y1, x2, y2 = map(float, box)
    if not 0 <= x1 < x2 <= 1 or not 0 <= y1 < y2 <= 1:
        raise ValueError("裁剪坐标必须满足 0≤x1<x2≤1、0≤y1<y2≤1")
    if (x2 - x1) * (y2 - y1) < .01:
        raise ValueError("裁剪保留面积过小，至少保留 1% 画面")
    return [x1, y1, x2, y2]


_INVALID_WIN_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]')


def preferred_export_name(asset: Asset, root_asset: Asset | None, crop_index: int | None,
                          source_suffix: str, used_lower: set[str], output_dir: Path) -> Path:
    raw_name = Path((root_asset or asset).name or asset.name or asset.id).name
    clean_name = _INVALID_WIN_CHARS.sub("_", raw_name).strip(" .")
    stem = Path(clean_name).stem[:90].strip(" .") or asset.id
    suffix = source_suffix or Path(clean_name).suffix or ".jpg"
    kind = (asset.metadata_json or {}).get("rendition_kind")
    is_crop = bool(asset.parent_id) and kind != "standardized"
    if is_crop:
        base_stem = f"{stem}_crop{crop_index or 1}"
    elif kind == "standardized" and f"{stem}{suffix}".lower() in used_lower:
        base_stem = f"{stem}_std"
    else:
        base_stem = stem

    candidate_name = f"{base_stem}{suffix}"
    candidate = output_dir / candidate_name
    if candidate_name.lower() in used_lower or (candidate.exists() and digest_file(candidate) != asset.sha256):
        candidate_name = f"{base_stem}_{asset.id[-6:]}{suffix}"
        candidate = output_dir / candidate_name
        counter = 2
        while candidate_name.lower() in used_lower or (candidate.exists() and digest_file(candidate) != asset.sha256):
            candidate_name = f"{base_stem}_{asset.id[-6:]}_{counter}{suffix}"
            candidate = output_dir / candidate_name
            counter += 1
    used_lower.add(candidate_name.lower())
    return candidate


class Engine:
    def __init__(self, db: Database, settings: Settings, manager=None):
        self.db, self.settings = db, settings
        self.manager = manager or ModelManager(settings)

    def checkpoint(self, job_id: str, node_id: str, completed: int = 0, total: int = 0,
                   *, phase="processing", asset_id=None, message=""):
        with self.db.session() as session:
            job = session.get(Job, job_id)
            if job.status in ("pausing", "paused", "cancelled", "cancelling"):
                job.status = "paused" if job.status in ("pausing", "paused") else "cancelled"
                job.updated_at = now()
                interrupted = True
            else:
                job.active_node = node_id
                job.completed, job.total = completed, total
                asset = session.get(Asset, asset_id) if asset_id else None
                job.outputs = {**job.outputs, "_progress": {"phase": phase, "image_id": asset_id,
                    "image_name": asset.name if asset else None, "message": message, "updated_at": now()}}
                job.updated_at = now()
                interrupted = False
        if interrupted:
            raise JobInterrupted()

    def record_error(self, job_id: str, node_id: str, error: str, asset_id=None):
        with self.db.session() as session:
            job = session.get(Job, job_id)
            job.errors = [*job.errors, {"node_id": node_id, "asset_id": asset_id, "message": error}][-500:]
            job.updated_at = now()

    def execute(self, job_id: str):
        with self.db.session() as session:
            job = session.get(Job, job_id)
            if job.status in {"cancelled", "cancelling", "paused", "pausing"}:
                job.status = "cancelled" if job.status.startswith("cancel") else "paused"
                return
            if any(n.get("type") in {"external_review", "human_review"} for n in job.plan.get("nodes", [])):
                raise ValueError("外部视觉复核由Agent接单，本地worker不能代替看图")
            attach_job(session, job)
            plan = Plan.model_validate(job.plan)
            order = validate_plan(plan)["order"]
            outputs = {k: v for k, v in job.outputs.items() if not k.startswith("_")}
            asset_ids = list(job.asset_ids)
            job.status = "running"
            completed_nodes = {run.node_id for run in session.scalars(select(NodeRun).where(
                NodeRun.job_id == job_id, NodeRun.status == "completed"))}
            job.errors = [error for error in job.errors if error["node_id"] in completed_nodes]
        context = {"input.images": asset_ids, "input.boxes": plan.scope.crop_ids}
        context.update(outputs)
        failed = 0
        try:
            for identifier in order:
                self.checkpoint(job_id, identifier)
                node = next(n for n in plan.nodes if n.id == identifier)
                with self.db.session() as session:
                    previous = session.scalar(select(NodeRun).where(NodeRun.job_id == job_id, NodeRun.node_id == identifier))
                    if previous and previous.status == "completed":
                        context.update({f"{identifier}.{key}": value for key, value in previous.output.items()})
                        continue
                    if not previous:
                        previous = NodeRun(id=new_id("run"), job_id=job_id, node_id=identifier)
                        session.add(previous)
                    previous.status, previous.started_at = "running", now()
                    run_id = previous.id
                started, count_before = time.monotonic(), self.manager.load_count
                try:
                    inputs = {key: context[ref] for key, ref in node.inputs.items()}
                    result, metrics = self.run_node(job_id, node, inputs)
                    context.update({f"{identifier}.{key}": value for key, value in result.items()})
                    with self.db.session() as session:
                        run = session.get(NodeRun, run_id)
                        run.output, run.status, run.finished_at = result, "partial_failed" if metrics.get("errors") else "completed", now()
                        run.metrics = {**metrics, "seconds": round(time.monotonic() - started, 3),
                                       "model_loads": self.manager.load_count - count_before}
                        job = session.get(Job, job_id)
                        if not metrics.get("errors") and job.total:
                            job.completed = job.total
                        job.outputs = {**job.outputs, **{key: value for key, value in context.items() if not key.startswith("input.")}}
                        job.updated_at = now()
                except JobInterrupted:
                    raise
                except Exception as error:
                    failed += 1
                    self.record_error(job_id, identifier, str(error))
                    with self.db.session() as session:
                        run = session.get(NodeRun, run_id)
                        run.status, run.finished_at = "failed", now()
                        run.metrics = {"error": str(error), "seconds": round(time.monotonic() - started, 3)}
            with self.db.session() as session:
                job = session.get(Job, job_id)
                job.status = "partial_failed" if failed or job.errors else "completed"
                if failed == len(plan.nodes):
                    job.status = "failed"
                job.active_node, job.updated_at = None, now()
        except JobInterrupted:
            pass
        finally:
            if hasattr(self.manager, "release_after_job"):
                self.manager.release_after_job()
            else:
                self.manager.close()

    def run_node(self, job_id: str, node, inputs: dict) -> tuple[dict, dict]:
        if node.type == "configure_runtime":
            from .hardware import calibrate
            result = calibrate(self.settings, self.manager, node.params["models"], node.params["preference"],
                lambda index, total, model: self.checkpoint(job_id, node.id, index, total, phase="calibrating",
                    message=LABELS.get(model, "保存配置" if model == "saving" else "已完成")))
            for model, value in result["results"].items():
                if not value["success"]:
                    self.record_error(job_id, node.id, model + ": " + value.get("error", "短测未通过"))
            return {"configuration": result}, {"errors": sum(not v["success"] for v in result["results"].values())}
        if node.type in ("inspect_inputs", "standardize_inputs", "auto_prepare_inputs"):
            rows, errors = [], 0
            ids = list(dict.fromkeys(inputs["images"]))
            for index, asset_id in enumerate(ids):
                self.checkpoint(job_id, node.id, index, len(ids), phase="preparing", asset_id=asset_id)
                try:
                    if node.type == "inspect_inputs":
                        row = inspect_input(self.db, self.settings, asset_id, node.params.get("reset_region", False))
                    elif node.type == "auto_prepare_inputs":
                        row = automatic_prepare_input(self.db, self.settings, asset_id,
                            correct_orientation=node.params.get("correct_orientation", True),
                            trim_scan_borders=node.params.get("trim_scan_borders", True))
                    else:
                        row = standardize_input(self.db, self.settings, asset_id)
                    rows.append(row)
                except Exception as error:
                    errors += 1
                    self.record_error(job_id, node.id, str(error), asset_id)
                    rows.append({"source_id": asset_id, "status": "failed", "error": str(error)})
            self.checkpoint(job_id, node.id, len(ids), len(ids))
            if node.type == "inspect_inputs":
                return {"preparations": ids}, {"images": len(ids), "errors": errors}
            folder = self.settings.root / "outputs" / job_id / node.id
            folder.mkdir(parents=True, exist_ok=True)
            path = folder / "normalization-manifest.json"
            path.write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")
            artifact = self.save_artifact(job_id, "normalization_manifest", path, {"images": len(rows)})
            return {"images": [row["normalized_id"] for row in rows if row.get("normalized_id")],
                    "manifest": artifact}, {"images": len(ids), "errors": errors,
                        "rendered": sum(row.get("status") == "ready" for row in rows),
                        "reused": sum(row.get("reused", False) for row in rows),
                        "needs_review": sum(bool(row.get("warnings")) for row in rows),
                        "excluded": sum(row.get("status") == "excluded" for row in rows)}
        model_id = REGISTRY[node.type]["model"]
        if model_id:
            validate_mode_model(runtime_options(self.settings), model_id, node.params)
            return self.run_model(job_id, node, inputs["images"], model_id)
        if node.type == "crop_preview":
            return self.render_crops(job_id, node, inputs)
        if node.type == "export_crops":
            return self.export_images(job_id, node, inputs)
        if node.type == "export_report":
            return self.export_report(job_id, node, inputs["images"])
        raise ValueError("节点尚未实现")

    def run_model(self, job_id, node, asset_ids, model_id):
        self.checkpoint(job_id, node.id, 0, len(asset_ids), phase="checking_model")
        fingerprint = self.manager.fingerprint(model_id, node.params)
        normalized_task = {"aesthetic_predictor_score": "aesthetic_score", "crop_predictor_recheck": "aesthetic_score",
                           "crop_aesthetic_recheck": "aesthetic_score", "crop_quality_recheck": "technical_quality"}.get(node.type, node.type)
        parameters = {key: value for key, value in node.params.items() if key not in ("compare_original", "threshold")}
        refresh = node.cache_policy == "refresh"
        if node.type == "crop_explanation":
            parameters.setdefault("max_image_side", 768)
        result_ids, box_ids = [], []
        hits, errors = 0, 0
        work = list(dict.fromkeys(asset_ids))
        if node.params.get("compare_original"):
            with self.db.session() as session:
                parents = [asset.parent_id for key in work if (asset := session.get(Asset, key))
                           and asset.metadata_json.get("rendition_kind") != "standardized"]
            work = list(dict.fromkeys([*filter(None, parents), *work]))
        for index, asset_id in enumerate(work):
            self.checkpoint(job_id, node.id, index, len(work), phase="reading_image", asset_id=asset_id)
            with self.db.session() as session:
                asset = session.get(Asset, asset_id)
            if asset is None:
                raise ValueError(f"图片不存在：{asset_id}")
            comparison = None
            if node.type == "crop_explanation":
                if asset.metadata_json.get("rendition_kind") == "standardized":
                    raise ValueError("标准化副本是评测输入，裁剪解释需选择实际构图裁剪候选")
                with self.db.session() as session:
                    comparison = session.get(Asset, asset.parent_id) if asset.parent_id else None
                if comparison is None:
                    raise ValueError("裁剪解释需实际候选及父图")
                safe_asset_path(comparison, self.db)
            cache_input = {"image": asset.sha256, "model": fingerprint, "task": normalized_task,
                           "parameters": parameters, "preprocess": PREPROCESS_VERSION}
            if comparison:
                cache_input["comparison_original"] = comparison.sha256
            key = stable_hash(cache_input)
            record_key = stable_hash([key, asset_id, job_id, node.id, "refresh"]) if refresh else stable_hash([key, asset_id])
            with self.db.session() as session:
                if refresh:
                    # Resume may reuse a result already produced by this exact job/node.
                    cached = session.scalar(select(Assessment).where(Assessment.cache_key == record_key))
                else:
                    cached = next((row for row in session.scalars(select(Assessment).where(
                        Assessment.asset_id == asset_id, Assessment.model_id == model_id,
                        Assessment.task == normalized_task).order_by(Assessment.created_at.desc(), Assessment.id.desc()))
                        if row.provenance.get("computation_key") == key or row.cache_key == record_key), None)
                reusable = None if refresh else next((row for row in session.scalars(select(Assessment).where(
                    Assessment.asset_id.in_(select(Asset.id).where(Asset.sha256 == asset.sha256)),
                    Assessment.model_id == model_id, Assessment.task == normalized_task).order_by(Assessment.created_at.desc(), Assessment.id.desc()))
                    if row.provenance.get("computation_key") == key), None)
            try:
                source = safe_asset_path(asset, self.db)
                if cached:
                    self.checkpoint(job_id, node.id, index, len(work), phase="cached", asset_id=asset_id)
                    result, assessment_id = cached.evidence, cached.id
                    hits += 1
                else:
                    image = None
                    original = None
                    try:
                        if reusable:
                            self.checkpoint(job_id, node.id, index, len(work), phase="cached", asset_id=asset_id)
                            result = reusable.evidence
                            hits += 1
                        else:
                            image, _ = decode(source, self.settings)
                            if comparison is not None:
                                original, _ = decode(safe_asset_path(comparison, self.db), self.settings)
                            try:
                                self.checkpoint(job_id, node.id, index, len(work), phase="loading_model", asset_id=asset_id)
                                self.manager.load(model_id, node.params)
                            except Exception as load_error:
                                raise ModelLoadError(str(load_error)) from load_error
                            self.checkpoint(job_id, node.id, index, len(work), phase="inference", asset_id=asset_id)
                            result = self.manager.run(model_id, image, normalized_task, node.params, original=original)
                    finally:
                        if image is not None:
                            image.close()
                        if original is not None:
                            original.close()
                    assessment_id = new_id("eval")
                    row = Assessment(id=assessment_id, asset_id=asset_id, model_id=model_id,
                        task=normalized_task, cache_key=record_key, score=result.get("score"), raw_score=result.get("raw_score"),
                        evidence=result, provenance={**fingerprint, "preprocess_version": PREPROCESS_VERSION,
                                                    "inference": self.manager.provenance, "computation_key": key,
                                                    "reused_from": reusable.id if reusable else None,
                                                    "cache_policy": node.cache_policy, "generation_job_id": job_id,
                                                    "resolved_source_path": str(source)})
                    with self.db.session() as session:
                        session.add(row)
                record_assessment(self.db, job_id, node.id, assessment_id)
                result_ids.append(assessment_id)
                if model_id == "framelite":
                    box = validate_box(result["bbox_normalized"])
                    # Recomputed boxes must not silently resolve to an older proposal.
                    origin = stable_hash([key, assessment_id])
                    with self.db.session() as session:
                        old = session.scalar(select(Crop).where(Crop.asset_id == asset_id, Crop.origin == origin))
                        if not old and not refresh and cached and "cache_policy" not in cached.provenance:
                            legacy = session.scalar(select(Crop).where(Crop.asset_id == asset_id, Crop.origin == key))
                            if legacy and legacy.box == box:
                                old = legacy
                        if not old:
                            old = Crop(id=new_id("crop"), asset_id=asset_id, box=box, origin=origin,
                                       provenance={"model": model_id, "raw_text": result.get("raw_text"), **fingerprint})
                            session.add(old)
                        box_ids.append(old.id)
            except Exception as error:
                errors += 1
                self.record_error(job_id, node.id, str(error), asset_id)
                if isinstance(error, ModelLoadError):
                    # A load/runtime failure should not repeatedly reload the same broken model for every image.
                    raise
        self.checkpoint(job_id, node.id, len(work), len(work))
        metrics = {"images": len(work), "cache_hits": hits, "inferred": len(work) - hits - errors, "errors": errors,
                   "cache_policy": node.cache_policy}
        if model_id == "framelite":
            return {"boxes": box_ids}, metrics
        return {"assessments": result_ids}, metrics

    def render_crops(self, job_id, node, inputs):
        ids = []
        reused, decode_seconds, save_seconds = 0, 0., 0.
        for index, crop_id in enumerate(inputs["boxes"]):
            self.checkpoint(job_id, node.id, index, len(inputs["boxes"]), phase="rendering")
            with self.db.session() as session:
                crop = session.get(Crop, crop_id)
                if crop.asset_id not in inputs["images"]:
                    raise ValueError("裁剪框的父图不在当前图片范围")
                if crop.rendition_id:
                    rendition = session.get(Asset, crop.rendition_id)
                    if rendition and Path(rendition.path).is_file():
                        safe_asset_path(rendition, self.db)
                        ids.append(crop.rendition_id)
                        reused += 1
                        continue
                asset = session.get(Asset, crop.asset_id)
            box = validate_box(crop.box)
            started = time.monotonic()
            image, _ = decode(safe_asset_path(asset, self.db), self.settings)
            try:
                pixel_box = [math.floor(box[0] * image.width), math.floor(box[1] * image.height),
                             math.ceil(box[2] * image.width), math.ceil(box[3] * image.height)]
                work = image.crop(pixel_box)
            finally:
                image.close()
            decode_seconds += time.monotonic() - started
            # A failed attempt may have left an unregistered file; never overwrite it.
            path = self.settings.runtime / "crops" / f"{crop_id}_{new_id('render')}.png"
            started = time.monotonic()
            try:
                result = save_working_image(path, work, self.db, self.settings, parent_id=asset.id)
            finally:
                work.close()
            save_seconds += time.monotonic() - started
            with self.db.session() as session:
                session.get(Crop, crop_id).rendition_id = result["id"]
                child = session.get(Asset, result["id"])
                child.metadata_json = {**child.metadata_json, "rendition_kind": "crop", "crop_id": crop_id,
                    "crop_box_normalized": box, "rotation_applied": 0}
            ids.append(result["id"])
        self.checkpoint(job_id, node.id, len(ids), len(inputs["boxes"]), phase="rendering")
        return {"renditions": ids}, {"rendered": len(ids), "created": len(ids) - reused, "reused": reused,
            "decode_crop_seconds": round(decode_seconds, 3), "save_register_seconds": round(save_seconds, 3)}

    def export_images(self, job_id, node, inputs):
        with self.db.session() as session:
            assets = [session.get(Asset, key) for key in inputs["images"]]
            if any(asset is None for asset in assets):
                raise ValueError("有图片不存在，未执行导出")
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
                # Deterministic 1-based crop numbering per original photo (matches Lightbox & Export Modal)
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
        target = export_destination(node.params["destination"], self.settings, [Path(asset.path) for asset in assets])
        output = target if node.params.get("flat") else (target / job_id / node.id)
        output.mkdir(parents=True, exist_ok=True)
        manifest = []
        used_lower: set[str] = set()
        for index, asset in enumerate(assets):
            self.checkpoint(job_id, node.id, index, len(assets), asset_id=asset.id)
            source = safe_asset_path(asset, self.db)
            destination = preferred_export_name(
                asset, roots.get(asset.id), crop_indices.get(asset.id), source.suffix, used_lower, output
            )
            if destination.exists():
                if digest_file(destination) != asset.sha256:
                    raise ValueError(f"导出文件已存在且内容不同，不覆盖：{destination}")
            else:
                with source.open("rb") as read_handle, destination.open("xb") as write_handle:
                    shutil.copyfileobj(read_handle, write_handle, 1024 * 1024)
            manifest.append({"asset_id": asset.id, "original_name": roots.get(asset.id, asset).name,
                             "filename": destination.name, "source": str(source),
                             "destination": str(destination), "sha256": asset.sha256})
        manifest_dir = output if not node.params.get("flat") else (self.settings.root / "outputs" / job_id / node.id)
        manifest_dir.mkdir(parents=True, exist_ok=True)
        path = manifest_dir / "manifest.json"
        path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
        identifier = self.save_artifact(job_id, "manifest", path, {"files": len(manifest), "destination": str(output)})
        return {"manifest": identifier}, {"copied": len(manifest), "destination": str(output)}

    def save_artifact(self, job_id, kind, path, metadata):
        identifier = new_id("artifact")
        with self.db.session() as session:
            session.add(Artifact(id=identifier, job_id=job_id, kind=kind, path=str(path), metadata_json=metadata))
        return identifier

    def export_report(self, job_id, node, asset_ids):
        from .reports import export_review_report
        path, metadata = export_review_report(self.db, self.settings, job_id, node, asset_ids, self.checkpoint)
        identifier = self.save_artifact(job_id, "report", path, {"images": metadata["image_versions"], **metadata})
        return {"report": identifier}, {"images": metadata["image_versions"], "path": str(path)}
