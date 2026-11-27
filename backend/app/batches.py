"""Batch membership is explicit, including cached results consumed by a job."""
from __future__ import annotations

import re
from pathlib import Path

from sqlalchemy import select

from .core import is_within, stable_hash
from .db import (AgentReview, Artifact, Assessment, Asset, BatchAssessment, BatchJob,
                 Crop, Job, LibraryRemoval, NodeRun, ReviewBatch, new_id, now, row_dict)

ACTIVE = {"queued", "running", "pausing", "cancelling", "awaiting_agent", "reviewing"}


def attach_job(session, job, batch_id=None):
    link = session.get(BatchJob, job.id)
    if link:
        batch = session.get(ReviewBatch, link.batch_id)
    else:
        chosen = batch_id or job.plan.get("batch_id")
        batch = session.get(ReviewBatch, chosen) if chosen else None
        if chosen and batch is None:
            raise ValueError("指定批次不存在")
        if batch is None:
            batch = ReviewBatch(id=new_id("batch"), name=job.name, created_at=job.created_at or now())
            session.add(batch)
            session.flush()
        session.add(BatchJob(job_id=job.id, batch_id=batch.id))
        job.plan = {**job.plan, "batch_id": batch.id}
    if batch.deleted_at:
        raise ValueError("批次已移除，不能继续运行或追加结果")
    return batch


def visible_job(session, job_id):
    link = session.get(BatchJob, job_id)
    batch = session.get(ReviewBatch, link.batch_id) if link else None
    return not (batch and batch.deleted_at)


def result_references(session, job):
    """Read actual typed node outputs, never infer membership from filename/time."""
    from .plans import REGISTRY
    images, evaluations = set(job.asset_ids), set()
    nodes = {n["id"]: n for n in job.plan.get("nodes", [])}
    outputs = dict(job.outputs)
    for run in session.scalars(select(NodeRun).where(NodeRun.job_id == job.id)):
        for port, value in run.output.items():
            outputs[f"{run.node_id}.{port}"] = value
    for ref, values in outputs.items():
        if "." not in ref or not isinstance(values, list):
            continue
        node_id, port = ref.split(".", 1)
        kind = REGISTRY.get(nodes.get(node_id, {}).get("type"), {}).get("outputs", {}).get(port)
        if kind == "images":
            images.update(values)
        elif kind == "assessments":
            evaluations.update(values)
        elif kind == "boxes":
            for key in values:
                crop = session.get(Crop, key)
                if crop:
                    images.add(crop.asset_id)
                    # FrameLite returns boxes, not assessment IDs. Its deterministic
                    # computation key provides a verifiable legacy association.
                    for evaluation in session.scalars(select(Assessment).where(
                            Assessment.asset_id == crop.asset_id, Assessment.model_id == "framelite",
                            Assessment.cache_key.in_([crop.origin, stable_hash([crop.origin, crop.asset_id])]))):
                        evaluations.add(evaluation.id)
    for row in session.scalars(select(Assessment).where(Assessment.id.in_(evaluations))):
        images.add(row.asset_id)
    return images, evaluations


def backfill_batches(session):
    missing = select(Job).where(~Job.id.in_(select(BatchJob.job_id)))
    for job in session.scalars(missing):
        batch = attach_job(session, job)
        _, evaluations = result_references(session, job)
        for key in evaluations:
            session.add(BatchAssessment(batch_id=batch.id, job_id=job.id,
                node_id="legacy_outputs", assessment_id=key, used_at=job.updated_at or job.created_at))


def record_assessment(db, job_id, node_id, assessment_id):
    with db.session() as session:
        job = session.get(Job, job_id)
        if not job:
            return  # Standalone adapter tests have no persisted job.
        batch = attach_job(session, job)
        key = (batch.id, job_id, node_id, assessment_id)
        if not session.get(BatchAssessment, key):
            session.add(BatchAssessment(batch_id=batch.id, job_id=job_id,
                node_id=node_id, assessment_id=assessment_id))


def snapshot(session, batch_id):
    batch = session.get(ReviewBatch, batch_id)
    if not batch or batch.deleted_at:
        raise ValueError("批次不存在或已移除")
    jobs = list(session.scalars(select(Job).where(Job.id.in_(
        select(BatchJob.job_id).where(BatchJob.batch_id == batch_id))).order_by(Job.created_at)))
    images, evaluations = set(), set()
    processing = [j for j in jobs if any(n.get("type") != "export_report" for n in j.plan.get("nodes", []))]
    input_jobs = {j.id for j in processing} if processing else {j.id for j in jobs[:1]}
    for job in jobs:
        ids, evals = result_references(session, job)
        if job.id not in input_jobs:
            ids = set()  # Re-exporting a batch must not add unrelated/source versions.
        images.update(ids)
        evaluations.update(evals)
    uses = list(session.scalars(select(BatchAssessment).where(BatchAssessment.batch_id == batch_id)))
    evaluations.update(row.assessment_id for row in uses)
    for row in session.scalars(select(Assessment).where(Assessment.id.in_(evaluations))):
        images.add(row.asset_id)
    return batch, jobs, images, evaluations, uses


def batch_record(session, batch):
    _, jobs, images, evaluations, _ = snapshot(session, batch.id)
    statuses = {j.status for j in jobs}
    status = ("running" if statuses & ACTIVE else "paused" if "paused" in statuses else
              "partial_failed" if statuses & {"failed", "partial_failed"} else
              "cancelled" if statuses == {"cancelled"} else
              "partial_cancelled" if "cancelled" in statuses else "completed" if statuses else "empty")
    from .adapters import RETIRED_MODEL_IDS
    visible_evaluations = session.query(Assessment).filter(Assessment.id.in_(evaluations),
        Assessment.model_id.not_in(RETIRED_MODEL_IDS)).count()
    job_ids = [j.id for j in jobs]
    reports = session.query(Artifact).filter(Artifact.job_id.in_(job_ids), Artifact.kind == "report").count() if job_ids else 0
    final_reviews = session.query(AgentReview).filter(AgentReview.job_id.in_(job_ids)).count() if job_ids else 0
    is_empty_shell = (len(images) == 0) or (
        status == "cancelled" and visible_evaluations == 0 and reports == 0 and final_reviews == 0
    )
    return {**row_dict(batch), "status": status, "jobs": len(jobs), "images": len(images),
        "assessments": visible_evaluations, "updated_at": max([j.updated_at for j in jobs] or [batch.created_at]),
        "reports": reports, "final_reviews": final_reviews, "is_empty_shell": is_empty_shell}


def batch_detail(db, batch_id):
    with db.session() as session:
        batch, jobs, images, evaluations, uses = snapshot(session, batch_id)
        from .plans import REGISTRY
        assets = list(session.scalars(select(Asset).where(Asset.id.in_(images)).order_by(Asset.created_at)))
        # Resolve root_id for every asset in the batch (handles source -> standardized -> crop chains)
        asset_cache = {a.id: a for a in assets}
        def resolve_root_id(asset_obj):
            cur, seen = asset_obj, set()
            while cur and cur.parent_id and cur.id not in seen:
                seen.add(cur.id)
                parent = asset_cache.get(cur.parent_id) or session.get(Asset, cur.parent_id)
                if not parent:
                    break
                asset_cache[parent.id] = parent
                cur = parent
            return cur.id if cur else asset_obj.id

        root_ids = list(dict.fromkeys(resolve_root_id(a) for a in assets))
        # Load full version families (originals, standardized copies, and crops) for these roots
        fam_level1 = list(session.scalars(select(Asset).where((Asset.id.in_(root_ids)) | (Asset.parent_id.in_(root_ids))).order_by(Asset.created_at)))
        lvl1_ids = [a.id for a in fam_level1]
        fam_level2 = list(session.scalars(select(Asset).where(Asset.parent_id.in_(lvl1_ids)).order_by(Asset.created_at))) if lvl1_ids else []
        family_all = {a.id: a for a in [*fam_level1, *fam_level2, *assets]}
        for a in family_all.values():
            asset_cache.setdefault(a.id, a)

        results = list(session.scalars(select(Assessment).where(Assessment.id.in_(evaluations)).order_by(Assessment.created_at.desc())))
        from .adapters import RETIRED_MODEL_IDS
        results = [r for r in results if r.model_id not in RETIRED_MODEL_IDS]
        # No image decoding or model loading here; only saved IDs/paths/text.
        used_at = {}
        for use in uses:
            used_at[use.assessment_id] = max(used_at.get(use.assessment_id, ""), use.used_at)
        results.sort(key=lambda r: used_at.get(r.id, r.created_at), reverse=True)
        from .final_reviews import normalize_review
        final_reviews = [normalize_review(row_dict(r), [row_dict(a) for a in assets]) for r in
            session.scalars(select(AgentReview).where(AgentReview.job_id.in_([j.id for j in jobs])).order_by(AgentReview.created_at))]

        def build_scores(asset_id):
            scores, model_scores, texts = {}, {}, []
            for row in results:
                if row.asset_id != asset_id:
                    continue
                if row.score is not None:
                    prov = row.provenance or {}
                    entry = {"value": row.score, "assessment_id": row.id,
                             "evaluated_at": row.created_at, "used_at": used_at.get(row.id),
                             "model": row.model_id, "size": prov.get("size")}
                    scores.setdefault(row.task, entry)
                    model_scores.setdefault(row.model_id, entry)
                if row.evidence.get("text"):
                    texts.append({"model": row.model_id, "task": row.task,
                        "text": row.evidence["text"], "created_at": row.created_at, "used_at": used_at.get(row.id), "id": row.id})
            return scores, model_scores, texts

        def asset_kind(a):
            return a.metadata_json.get("rendition_kind") or ("crop" if a.parent_id else "source")

        rows = []
        for asset in assets:
            scores, model_scores, texts = build_scores(asset.id)
            rows.append({"id": asset.id, "name": asset.name, "parent_id": asset.parent_id,
                "root_id": resolve_root_id(asset),
                "width": asset.width, "height": asset.height, "format": asset.format, "selected": asset.selected,
                "kind": asset_kind(asset),
                "scores": scores, "model_scores": model_scores, "reviews": texts})

        in_batch_ids = {a.id for a in assets}
        family_versions = {}
        for fam in sorted(family_all.values(), key=lambda a: (0 if not a.parent_id else 1 if asset_kind(a) == "standardized" else 2, a.created_at)):
            rid = resolve_root_id(fam)
            _, f_model_scores, _ = build_scores(fam.id)
            family_versions.setdefault(rid, []).append({
                "id": fam.id, "name": fam.name, "parent_id": fam.parent_id, "root_id": rid,
                "width": fam.width, "height": fam.height, "format": fam.format,
                "selected": fam.selected, "kind": asset_kind(fam),
                "in_batch": fam.id in in_batch_ids, "model_scores": f_model_scores,
            })

        # Separate scoring/model failures (missing scores) from export failures (bad destination path, etc.)
        row_scores_by_id = {r["id"]: r["model_scores"] for r in rows}
        failed_items = []
        export_failures = []
        seen_fail = set()
        seen_export_fail = set()
        for job in jobs:
            nodes_by_id = {n["id"]: n for n in job.plan.get("nodes", [])}
            for err in (job.errors or []):
                nid = err.get("node_id")
                aid = err.get("asset_id")
                nspec = nodes_by_id.get(nid, {})
                ntype = nspec.get("type", "")
                model_id = REGISTRY.get(ntype, {}).get("model")
                if ntype in {"export_crops", "export_report"}:
                    ekey = (job.id, nid or "", err.get("message", ""))
                    if ekey in seen_export_fail:
                        continue
                    seen_export_fail.add(ekey)
                    export_failures.append({
                        "job_id": job.id, "node_id": nid, "node_type": ntype,
                        "destination": nspec.get("params", {}).get("destination"),
                        "message": err.get("message", ""),
                        "created_at": job.updated_at or job.created_at,
                    })
                    continue
                if model_id is None:
                    continue
                # Skip if a later retry in this batch succeeded for that (asset, model)
                if aid and model_id and model_id in row_scores_by_id.get(aid, {}):
                    continue
                fkey = (aid or "", model_id or ntype or nid or "")
                if fkey in seen_fail:
                    continue
                seen_fail.add(fkey)
                a_obj = family_all.get(aid) if aid else None
                failed_items.append({
                    "job_id": job.id, "node_id": nid, "node_type": ntype,
                    "params": nspec.get("params", {}), "model_id": model_id,
                    "asset_id": aid, "asset_name": a_obj.name if a_obj else None,
                    "message": err.get("message", ""),
                })

        artifacts = [row_dict(a) for a in session.scalars(select(Artifact).where(Artifact.job_id.in_([j.id for j in jobs])))]
        from .human_reviews import review_coverage
        return {**batch_record(session, batch), "job_ids": [j.id for j in jobs],
            "image_ids": [a.id for a in assets], "items": rows, "family_versions": family_versions,
            "failed_items": failed_items, "export_failures": export_failures, "artifacts": artifacts,
            "final_reviews": final_reviews,
            "jobs_detail": [{**row_dict(j), "batch_id": batch.id} for j in jobs],
            "assessment_uses": [row_dict(u) for u in uses], "review_coverage": review_coverage(final_reviews, images)}


def _source_ids_for_assets(session, asset_ids):
    if not asset_ids:
        return set()
    rows = {a.id: a for a in session.scalars(select(Asset).where(Asset.id.in_(asset_ids)))}
    sources = set()
    for aid in asset_ids:
        cur = rows.get(aid)
        if not cur:
            continue
        seen = {cur.id}
        while cur.parent_id:
            parent = rows.get(cur.parent_id) or session.get(Asset, cur.parent_id)
            if not parent or parent.id in seen:
                break
            seen.add(parent.id)
            rows[parent.id] = parent
            cur = parent
        sources.add(cur.id)
    return sources


def report_deletion_plan(session, settings, batch_ids):
    """Only flat, registered, dedicated report directories can be removed."""
    ids = list(dict.fromkeys(batch_ids))
    if not ids or len(ids) > 100:
        raise ValueError("请选择1–100个批次")
    batches, job_ids, target_images = [], [], set()
    for key in ids:
        batch, jobs, scope_images, *_ = snapshot(session, key)
        if any(j.status in ACTIVE for j in jobs):
            raise ValueError(f"批次 {batch.name} 仍有任务等待或运行，请先暂停或取消")
        batches.append({"id": batch.id, "name": batch.name, "created_at": batch.created_at})
        job_ids.extend(j.id for j in jobs)
        target_images.update(scope_images)
    target_sources = _source_ids_for_assets(session, target_images)
    other_sources = set()
    if target_sources:
        other_batches = list(session.scalars(select(ReviewBatch.id).where(
            ReviewBatch.deleted_at.is_(None), ~ReviewBatch.id.in_(ids))))
        other_images = set()
        for other_id in other_batches:
            _, _, other_scope, *_ = snapshot(session, other_id)
            other_images.update(other_scope)
        other_sources = _source_ids_for_assets(session, other_images)
        already_removed = set(session.scalars(select(LibraryRemoval.asset_id).where(
            LibraryRemoval.asset_id.in_(target_sources))))
        exclusive_assets = sorted(target_sources - other_sources - already_removed)
    else:
        exclusive_assets = []
    reports = list(session.scalars(select(Artifact).where(Artifact.job_id.in_(job_ids), Artifact.kind == "report")))
    protected = [Path(p).resolve() for p in session.scalars(select(Asset.path))]
    other_folders = {Path(a.path).resolve().parent for a in session.scalars(select(Artifact).where(~Artifact.job_id.in_(job_ids)))}
    fixed = {"report.html", "report.json", "scores.csv", "reviews.csv", "final-reviews.csv", "final-reviews.json",
        "report-metadata.json", "report.zip", "打开说明.txt", ".photo-review-report", "radar.svg"}
    folders, blocked = {}, []
    for report in reports:
        raw = Path(report.path).parent
        directory = raw.resolve()
        if str(directory) in folders:
            continue
        if not directory.exists():
            continue
        reason = ""
        if raw.is_symlink() or raw.is_junction() or directory == settings.root or is_within(directory, settings.runtime):
            reason = "报告路径不安全或属于运行目录"
        elif directory in other_folders:
            reason = "该报告目录仍被未选择的批次或其他产物引用"
        elif any(p == directory or p.is_relative_to(directory) for p in protected):
            reason = "报告目录内包含照片库文件，不能删除"
        else:
            marker = directory / ".photo-review-report"
            owned = is_within(directory, settings.root / "outputs" / report.job_id)
            if not owned and not (marker.is_file() and marker.read_text(encoding="utf-8").strip() == "photo-review-report-v2"):
                reason = "缺少独立报告目录标记，不能自动删除"
            children = list(directory.iterdir())
            if any(p.is_dir() or p.is_symlink() or p.is_junction() or
                   (p.name not in fixed and not re.fullmatch(r"img_[A-Za-z0-9_]+\.(jpg|png)", p.name)) for p in children):
                reason = "目录含有不属于已知报告资源的文件，不能整目录删除"
        if reason:
            blocked.append({"directory": str(directory), "reason": reason})
        else:
            folders[str(directory)] = [str(p) for p in directory.iterdir()]
    return {"batches": batches, "batch_ids": ids, "report_count": len(reports),
        "exclusive_asset_count": len(exclusive_assets), "exclusive_asset_ids": exclusive_assets,
        "directories": list(folders), "files": folders, "blocked": blocked,
        "note": "仅处理程序已登记的报告；手动复制到其他位置的报告不自动查找。"}


def remove_batches(db, settings, batch_ids, delete_reports=False, remove_from_library=False):
    with db.session() as session:
        session.connection().exec_driver_sql("BEGIN IMMEDIATE")
        plan = report_deletion_plan(session, settings, batch_ids)
        if delete_reports and plan["blocked"]:
            raise ValueError("无法安全删除报告：" + "；".join(b["directory"] + "：" + b["reason"] for b in plan["blocked"]))
        deleted, errors = [], []
        if delete_reports:
            for directory, files in plan["files"].items():
                try:
                    # Paths above were resolved, checked for shared/asset ownership,
                    # and constrained to one flat dedicated report directory.
                    for filename in sorted(files, key=lambda name: 2 if Path(name).name == ".photo-review-report" else 1 if Path(name).name == "report.html" else 0):
                        Path(filename).unlink(missing_ok=True)
                        deleted.append(filename)
                    Path(directory).rmdir()
                except OSError as error:
                    errors.append({"directory": directory, "error": str(error)})
        removed_library = 0
        if not errors:
            for key in plan["batch_ids"]:
                session.get(ReviewBatch, key).deleted_at = now()
            if remove_from_library and plan["exclusive_asset_ids"]:
                existing = set(session.scalars(select(LibraryRemoval.asset_id).where(
                    LibraryRemoval.asset_id.in_(plan["exclusive_asset_ids"]))))
                for asset_id in plan["exclusive_asset_ids"]:
                    if asset_id not in existing:
                        session.add(LibraryRemoval(asset_id=asset_id, reason="batch_delete"))
                        removed_library += 1
        return {"removed_batch_ids": [] if errors else plan["batch_ids"], "deleted_report_files": deleted,
            "removed_library_assets": removed_library,
            "errors": errors, "records_only": not delete_reports,
            "note": "磁盘原图、模型和评分计算缓存均保留。"}
