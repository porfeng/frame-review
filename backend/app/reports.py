"""Portable, read-only review snapshots. Exporting never invokes a model."""
from __future__ import annotations

import base64
import csv
import io
import json
import math
import shutil
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

from PIL import Image
from sqlalchemy import select

from .adapters import LABELS, RETIRED_MODEL_IDS
from .core import Settings, is_within
from .db import AgentReview, Assessment, Asset, AssetLocation, InputPreparation, LibraryRemoval, ReviewObservation, new_id, row_dict
from .images import ensure_thumbnail
from .final_reviews import normalize_review, reviews_for_image

TASK_LABELS = {"technical_quality": "技术画质", "aesthetic_score": "整体审美",
               "detailed_aesthetics": "文字审美", "detailed_quality": "画质诊断",
               "crop_explanation": "裁剪解释", "crop_proposal": "裁剪建议"}


def csv_value(value):
    if isinstance(value, str) and value.lstrip(" \t\r\n").startswith(("=", "+", "-", "@")):
        return "'" + value
    return "" if value is None else value


def safe_json(value):
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if isinstance(value, dict):
        return {key: safe_json(item) for key, item in value.items()}
    if isinstance(value, list):
        return [safe_json(item) for item in value]
    return value


def write_json(path, data):
    with path.open("x", encoding="utf-8") as handle:
        json.dump(safe_json(data), handle, ensure_ascii=False, indent=2, allow_nan=False)


def write_csv(path, header, rows):
    with path.open("x", encoding="utf-8-sig", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(header)
        writer.writerows([csv_value(value) for value in row] for row in rows)


def report_selection(session, image_ids, include_related=True, include_original=True, allowed=None):
    selected = list(dict.fromkeys(image_ids))
    assets = {row.id: row for row in session.scalars(select(Asset).where(
        Asset.id.in_(set(selected) | (allowed or set()))
    ))}
    roots_by_id = {}

    def root_for(asset_id):
        path, seen = [], set()
        current = asset_id
        while current not in roots_by_id:
            if current in seen:
                raise ValueError("图片父子版本记录存在循环")
            seen.add(current)
            asset = assets.get(current) or session.get(Asset, current)
            if not asset:
                raise ValueError(f"图片或源文件版本记录不存在：{asset_id}")
            assets[current] = asset
            path.append(current)
            if not asset.parent_id:
                roots_by_id[current] = asset
                break
            current = asset.parent_id
        root = roots_by_id[current]
        for key in path:
            roots_by_id[key] = root
        return root

    ids = dict.fromkeys(key for key in selected if allowed is None or key in allowed)
    roots = {root_for(key).id for key in selected}
    if allowed is not None and not roots <= {root_for(key).id for key in allowed}:
        raise ValueError("所选照片有不属于该批次的内容，请选择正确批次")
    for key in selected:
        root = roots_by_id[key]
        if (include_related or include_original) and (allowed is None or root.id in allowed):
            ids.setdefault(root.id)
    if include_related:
        pending, traversed = roots, set()
        while pending:
            traversed.update(pending)
            children = session.scalars(select(Asset).where(Asset.parent_id.in_(pending),
                ~Asset.id.in_(select(LibraryRemoval.asset_id))).order_by(Asset.created_at, Asset.id))
            pending = set()
            for child in children:
                assets[child.id] = child
                if allowed is None or child.id in allowed:
                    ids.setdefault(child.id)
                if child.id not in traversed:
                    pending.add(child.id)
    if not ids:
        raise ValueError("本批次没有所选版本的结果，请包含本批次关联版本或从批次详情导出")
    return [(assets[key], root_for(key)) for key in ids]


def collect_records(db, image_ids, include_related=True, include_original=True, batch_scope=None):
    with db.session() as session:
        selected = set(image_ids)
        selection = report_selection(session, image_ids, include_related, include_original,
                                     batch_scope["images"] if batch_scope else None)
        agents = []
        relevant = {asset.id for asset, _ in selection}
        for row in session.scalars(select(AgentReview).order_by(AgentReview.created_at)):
            if batch_scope and row.job_id not in batch_scope["job_ids"]:
                continue
            references = row.content.get("image_ids", [])
            if isinstance(references, list) and relevant.intersection(str(key) for key in references):
                agents.append(row_dict(row))
        records = []
        for asset, root in selection:
            key = asset.id
            profile = session.get(InputPreparation, root.id)
            assessments = list(session.scalars(select(Assessment).where(Assessment.asset_id == key,
                Assessment.model_id.not_in(RETIRED_MODEL_IDS)).order_by(Assessment.created_at.desc(), Assessment.id)))
            if batch_scope:
                assessments = [row for row in assessments if row.id in batch_scope["evaluations"]]
                assessments.sort(key=lambda row: batch_scope["used_at"].get(row.id, row.created_at), reverse=True)
            asset_data = row_dict(asset)
            asset_data["tags"] = [tag for tag in asset.tags if tag.get("source") not in RETIRED_MODEL_IDS]
            kind = asset.metadata_json.get("rendition_kind")
            version = ("current" if profile and profile.confirmed and profile.normalized_asset_id == key else "prepared") if kind == "standardized" else "crop" if asset.parent_id else "source"
            root_data = row_dict(root)
            root_data["tags"] = [tag for tag in root.tags if tag.get("source") not in RETIRED_MODEL_IDS]
            records.append({"asset": asset_data, "root": root_data, "version": version,
                "selected_for_export": key in selected,
                "preparation": row_dict(profile) if profile else None,
                "assessments": [{**row_dict(row), **({"batch_used_at": batch_scope["used_at"].get(row.id)} if batch_scope else {})} for row in assessments],
                "agent_reviews": [row for row in agents if key in row["content"].get("image_ids", [])]})
    return records


def report_parent(settings: Settings, params: dict, records: list) -> Path:
    return report_parent_for_paths(settings, params, (record["root"]["path"] for record in records))


def report_parent_for_paths(settings: Settings, params: dict, root_paths) -> Path:
    location = params.get("location", "project")
    if location == "project":
        return settings.root / "outputs"
    if location == "source":
        parents = {Path(path).resolve().parent for path in root_paths}
        if len(parents) != 1:
            raise ValueError("所选照片来自多个目录，请分批导出或选择指定目录")
        parent = parents.pop()
    elif location == "custom":
        raw = params.get("destination")
        if not isinstance(raw, str) or not raw.strip():
            raise ValueError("请指定报告目录")
        parent = Path(raw).expanduser()
        if not parent.is_absolute():
            parent = settings.root / parent
        if parent.exists() and not parent.is_dir():
            raise ValueError(f"报告目标路径是已存在的文件，请选择文件夹：{raw}")
        parent = parent.resolve()
    else:
        raise ValueError("报告位置必须为 project、source 或 custom")
    if parent == Path(parent.anchor) or is_within(parent, settings.runtime):
        raise ValueError("报告不能写入磁盘根目录或运行/模型目录；上传图片请选择指定目录或项目目录")
    if is_within(parent, settings.root) and not is_within(parent, settings.root / "outputs"):
        raise ValueError("项目内的报告请保存到 outputs")
    return parent


def report_folder(settings: Settings, job_id: str, node_id: str, params: dict, records: list) -> Path:
    parent = report_parent(settings, params, records)
    if params.get("location", "project") == "project":
        destination = parent / job_id / node_id
    else:
        stamp = datetime.now(timezone(timedelta(hours=8))).strftime("%Y%m%d_%H%M%S")
        destination = parent / f"审片报告_{stamp}_{new_id('rpt')[-6:]}"
    # Every attempt gets a fresh folder. A retry must not replace a partial/old snapshot.
    if destination.exists():
        destination = destination.with_name(destination.name + "_" + new_id("retry")[-6:])
    destination.mkdir(parents=True, exist_ok=False)
    return destination


def summary_for(record, number):
    asset, root, assessments = record["asset"], record["root"], record["assessments"]
    latest = {}
    for row in assessments:
        latest.setdefault(row["task"], row)
    numeric = {}
    reference = bool(record["preparation"] and record["preparation"]["content_kind"] != "photo")
    for task, model, label in [("technical_quality", {"topiq_nr"}, "quality"),
                               ("aesthetic_score", {"qrealign", "aesthetic_predictor"}, "aesthetic"),
                               ("aesthetic_score", {"qrealign"}, "qrealign"),
                               ("aesthetic_score", {"aesthetic_predictor"}, "ap")]:
        row = next((row for row in assessments if row["task"] == task and row["model_id"] in model
                    and row["score"] is not None and math.isfinite(row["score"])), None)
        numeric[label] = row["score"] if row and not reference else None
        numeric[label + "_model"] = assessment_label(row) if row and not reference else ""
        numeric[label + "_assessment_id"] = row["id"] if row else None
    numeric["qrealign_score"] = numeric["qrealign"]
    numeric["ap_score"] = numeric["ap"]
    warnings = asset["metadata_json"].get("input_standardization", {}).get("decision", {}).get("issues", [])
    if not isinstance(warnings, list):
        warnings = [str(warnings)]
    return {"id": asset["id"], "number": number, "name": root["name"], "actual_name": asset["name"],
        "version": record["version"], "selected_for_export": record["selected_for_export"],
        "is_reference": reference,
        "root_id": root["id"], "source": root["path"], "evaluated_file": asset["path"],
        "resolution": f"{asset['width']} × {asset['height']}",
        "keep": bool(asset["selected"] or (record["version"] in {"current", "prepared"} and root["selected"])),
        "needs_review": bool(warnings or any(row["evidence"].get("text") or row["evidence"].get("requires_review")
            or row["evidence"].get("finish_reason") == "length" for row in assessments)),
        "warnings": warnings, **numeric,
        "aesthetic_text": latest.get("detailed_aesthetics", {}).get("evidence", {}).get("text", ""),
        "quality_text": latest.get("detailed_quality", {}).get("evidence", {}).get("text", ""),
        "crop_text": latest.get("crop_explanation", {}).get("evidence", {}).get("text", ""),
        "reviews": [{"id": row["id"], "model": assessment_label(row),
            "task": TASK_LABELS.get(row["task"], row["task"]), "created_at": row["created_at"],
            "batch_used_at": row.get("batch_used_at"),
            "score": row["score"], "finish_reason": row["evidence"].get("finish_reason"),
            "text": row["evidence"].get("text") or ("裁剪框：" + str(row["evidence"]["bbox_normalized"])
                if row["evidence"].get("bbox_normalized") else ""),
            "evaluated_resolution": row["evidence"].get("input_resolutions") or row["evidence"].get("evaluated_resolution")}
            for row in assessments],
        "external_reviews": [{"id": row["id"], "source": str(row["content"].get("source", "外部评审")),
            "saw_images": row["content"].get("saw_images") is True, "created_at": row["created_at"],
            "scope_count": len(row["content"].get("image_ids", [])),
            "text": external_text(row["content"])}
            for row in record["agent_reviews"]]}


def assessment_label(row):
    if row["model_id"] == "qrealign":
        size = {"mini": "Mini", "lite": "Lite", "pro": "Pro"}.get(row["provenance"].get("size"), "")
        return ("Q-ReAlign " + size).strip()
    return LABELS.get(row["model_id"], row["model_id"])


def external_text(content):
    for key in ("text", "summary", "conclusion"):
        if isinstance(content.get(key), str) and content[key]:
            return content[key]
    body = {key: value for key, value in content.items() if key not in {"job_id", "image_ids", "saw_images", "source"}}
    return json.dumps(body, ensure_ascii=False, indent=2)


def export_review_report(db, settings, job_id, node, image_ids, checkpoint):
    if not image_ids:
        raise ValueError("请选择要导出的图片")
    from .batches import attach_job, snapshot
    from .db import Job
    batch_scope, batch_info = None, None
    with db.session() as session:
        job = session.get(Job, job_id)
        if job:
            batch = attach_job(session, job)
            session.flush()
            batch, jobs, images, evaluations, uses = snapshot(session, batch.id)
            used_at = {}
            for use in uses:
                used_at[use.assessment_id] = max(used_at.get(use.assessment_id, ""), use.used_at)
            batch_scope = {"images": images, "evaluations": evaluations,
                           "job_ids": {j.id for j in jobs}, "used_at": used_at}
            batch_info = {"id": batch.id, "name": batch.name, "created_at": batch.created_at}
    records = collect_records(db, image_ids, node.params.get("include_related", True),
                              node.params.get("include_original", True), batch_scope)
    with db.session() as session:
        locations = {}
        for location in session.scalars(select(AssetLocation).where(AssetLocation.sha256.in_(
                {record["asset"]["sha256"] for record in records}))):
            locations.setdefault(location.sha256, []).append(location.path)
    for record in records:
        record["registered_content_locations"] = locations.get(record["asset"]["sha256"], [])
    agent_rows = {review["id"]: review for record in records for review in record["agent_reviews"]}
    scoped_ids = {key for review in agent_rows.values() for key in review["content"].get("image_ids", [])}
    with db.session() as session:
        assets = [row_dict(asset) for asset in session.scalars(select(Asset).where(Asset.id.in_(scoped_ids)))]
    final_reviews = [{**normalize_review(review, assets), "batch": batch_info} for review in agent_rows.values()]
    observation_ids = {item.get("independent_observation_id") for review in final_reviews for item in review["items"]}
    with db.session() as session:
        first_looks = {row.id: row_dict(row) for row in session.scalars(select(ReviewObservation).where(
            ReviewObservation.id.in_([key for key in observation_ids if key])))}
    for review in final_reviews:
        review["independent_observations"] = [first_looks[item["independent_observation_id"]] for item in review["items"]
            if item.get("independent_observation_id") in first_looks]
    destination = report_folder(settings, job_id, node.id, node.params, records)
    # Created before any previews so a concurrent folder import cannot ingest report thumbnails.
    with (destination / ".photo-review-report").open("x", encoding="utf-8") as handle:
        handle.write("photo-review-report-v2\n")
    rows, roots = [], list(dict.fromkeys(record["root"]["id"] for record in records))
    for index, record in enumerate(records):
        checkpoint(job_id, node.id, index, len(records))
        record["asset"]["content_id"] = "sha256:"+record["asset"]["sha256"]
        summary = summary_for(record, f"{index+1:03d}")
        summary["external_reviews"] = reviews_for_image(final_reviews, record["asset"]["id"])
        summary["needs_review"] = summary["needs_review"] or any(
            item.get("needs_review", True) for item in summary["external_reviews"])
        with db.session() as session:
            asset = session.get(Asset, record["asset"]["id"])
        try:
            thumb = ensure_thumbnail(asset, settings, db)
            filename = asset.id + ".jpg"
            with thumb.open("rb") as source, (destination / filename).open("xb") as target:
                shutil.copyfileobj(source, target)
            with Image.open(thumb) as im:
                small = im.convert("RGB")
                small.thumbnail((224, 168), Image.Resampling.LANCZOS)
                buffer = io.BytesIO()
                small.save(buffer, format="JPEG", quality=78)
                small.close()
            summary.update(thumbnail="data:image/jpeg;base64," + base64.b64encode(buffer.getvalue()).decode(), preview=filename)
        except (OSError, ValueError) as error:
            summary.update(thumbnail="", preview="")
            summary["warnings"].append("预览不可用：" + str(error))
            summary["needs_review"] = True
        record["batch"] = batch_info
        record["summary"] = {key: value for key, value in summary.items() if key not in {"thumbnail", "preview"}}
        rows.append(summary)
    versions = {"source": "源文件", "current": "当前评测副本", "prepared": "历史评测副本", "crop": "裁剪候选"}
    write_json(destination / "report.json", records)
    write_json(destination / "final-reviews.json", final_reviews)
    final_rows = []
    row_map = {row["id"]: row for row in rows}
    for review in final_reviews:
        final_rows.append([review["id"], review["source"], "批次总结", "", "", "",
            "批次自报看图" if review["saw_images"] else "批次未自报看图", review["evidence_scope"],
            review["summary"], "", "", review["recommendation"], "", "", "",
            "\n".join(review["unassigned"])])
        for item in review["items"]:
            linked = row_map.get(item["image_id"])
            if not linked:
                continue
            final_rows.append([review["id"], review["source"], "逐图复核", linked["number"], linked["actual_name"],
                item["image_id"], "逐图自报看图" if item["saw_images"] else "未逐图声明看图", item["evidence_scope"],
                item["observation"], item["score_review"], item["conflicts"], item["recommendation"],
                {"keep": "建议保留", "compare": "建议比较", "pending": "待复核", "skip": "暂不入选"}[item["verdict"]],
                {"high": "高", "medium": "中", "low": "低", "unknown": "未声明"}[item["confidence"]],
                "是" if item["needs_review"] else "否", ""])
    review_map = {review["id"]: review for review in final_reviews}
    for row in final_rows:
        review = review_map[row[0]]
        item = next((item for item in review["items"] if item["image_id"] == row[5]), {})
        row.extend([(batch_info or {}).get("id", ""), (batch_info or {}).get("name", ""), (batch_info or {}).get("created_at", ""),
            review["reviewer_type"], review["reviewer_id"], review["reviewer_name"], review["identity_verification"],
            review["review_purpose"], review["independence"], item.get("independent_observation_id", ""),
            item.get("revision_reason", ""), json.dumps(item.get("claim_checks", []), ensure_ascii=False)])
    write_csv(destination / "final-reviews.csv", ["复核ID", "来源", "记录类型", "图号", "实际文件名", "图片ID",
        "看图声明", "证据范围", "复核发现或批次总结", "评分依据复核", "模型分歧", "取舍建议", "选择意见",
        "置信度", "待复核", "未能归属的批次内容", "批次ID", "批次名称", "批次创建时间", "评审者类型", "评审者ID", "评审者名称", "身份声明性质",
        "核查用途", "独立性声明", "独立观察ID", "修改首轮观察理由", "逐条核对"], final_rows)
    write_csv(destination / "scores.csv", ["图号", "文件名", "图片版本", "画质分", "Q-ReAlign 审美分", "Q-ReAlign 档位", "AP V2.5 审美分", "人工保留", "待复核",
        "输入疑问", "审美点评（最新）", "画质诊断（最新）", "裁剪解释（最新）", "外部复核", "源文件", "实际评测文件", "图片ID", "批次ID", "批次名称", "批次创建时间"], [
        [row["number"], row["name"], versions[row["version"]], row["quality"],
         row["qrealign_score"], row["qrealign_model"], row["ap_score"],
         "是" if row["keep"] else "否", "是" if row["needs_review"] else "否", "；".join(row["warnings"]),
         row["aesthetic_text"], row["quality_text"], row["crop_text"],
         "\n\n".join(r["source"] + "：" + r["text"] for r in row["external_reviews"]),
         row["source"], row["evaluated_file"], row["id"],
         (batch_info or {}).get("id", ""), (batch_info or {}).get("name", ""), (batch_info or {}).get("created_at", "")] for row in rows])
    detailed = []
    for row in rows:
        for review in row["reviews"]:
            detailed.append([row["number"], row["name"], versions[row["version"]], review["model"], review["task"],
                review["score"], review["text"], review["created_at"], review["finish_reason"], "模型意见", review["id"], row["id"]])
        for review in row["external_reviews"]:
            detailed.append([row["number"], row["name"], versions[row["version"]], review["source"],
                f"外部批次复核（关联{review['scope_count']}图）" if review["scope_count"] > 1 else "外部复核", "",
                review["text"], review["created_at"], "", "自报看图" if review["saw_images"] else "未自报看图", review["id"], row["id"]])
    for row in detailed:
        row.extend([(batch_info or {}).get("id", ""), (batch_info or {}).get("name", ""), (batch_info or {}).get("created_at", "")])
    write_csv(destination / "reviews.csv", ["图号", "文件名", "图片版本", "模型或来源", "任务", "分数", "完整评价",
        "评价时间", "生成结束原因", "证据性质", "评价ID", "图片ID", "批次ID", "批次名称", "批次创建时间"], detailed)
    from .human_reviews import review_coverage
    metadata = {"schema": "photo-review-report-v2", "generated_at": datetime.now(timezone(timedelta(hours=8))).isoformat(),
        "selected_images": len(set(image_ids)), "source_images": len(roots), "image_versions": len(rows),
        "location": node.params.get("location", "project"), "report_directory": str(destination),
        "batch": batch_info, "scope_mode": "batch" if batch_info else "legacy_unscoped",
        "snapshot_only": True, "models_rerun": False, "source_contents_revalidated": False,
        "retired_models_excluded": sorted(RETIRED_MODEL_IDS),
        "final_review_batches": len(final_reviews),
        "review_coverage": review_coverage(final_reviews, [row["id"] for row in rows]),
        "files": ["report.html", "scores.csv", "reviews.csv", "final-reviews.csv", "final-reviews.json", "report.json", "report-metadata.json", "report.zip", "打开说明.txt"]}
    write_json(destination / "report-metadata.json", metadata)
    payload = json.dumps(safe_json({"metadata": metadata, "rows": rows, "final_reviews": final_reviews}), ensure_ascii=False, allow_nan=False)
    payload = payload.replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")
    template = Path(__file__).with_name("report_template.html").read_text(encoding="utf-8")
    with (destination / "report.html").open("x", encoding="utf-8") as handle:
        handle.write(template.replace("__REPORT_DATA__", payload))
    with (destination / "打开说明.txt").open("x", encoding="utf-8") as handle:
        handle.write("双击 report.html 查看选片表。点击分数表头切换高低排序，可搜索、筛选、展开全部评语。\n"
            "scores.csv：一行一个实际图片版本的评分与最新评语总表，Excel可打开。\n最终复核见 final-reviews.csv / final-reviews.json：逐图结论和批次总结分开，原始数据可追溯。\n"
            "reviews.csv：每条已保存评价单独一行，不截断正文。report.json：完整结果与来源。\n"
            "report.zip：打包分享；解压后打开HTML。小缩略图嵌入HTML，较大预览保存在旁边的JPG文件。\n"
            "这是已有结果快照，不会重新跑模型、不修改照片。照片修改后需重新评测。\n"
            "源文件、评测副本、裁剪分行，不把缺失分数补零，不把画质与审美平均。\n"
            "模型评语尚需核对；外部Agent的看图标记属于自报，不代表程序已认证。\n")
    with zipfile.ZipFile(destination / "report.zip", "x", zipfile.ZIP_DEFLATED) as archive:
        for resource in destination.iterdir():
            if resource.is_file() and resource.name != "report.zip":
                archive.write(resource, resource.name)
    checkpoint(job_id, node.id, len(records), len(records))
    return destination / "report.html", metadata
