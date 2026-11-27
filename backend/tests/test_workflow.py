from __future__ import annotations

import io
import json
import shutil

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import select

from backend.app.api import create_app
from backend.app.core import Settings, digest_file
from backend.app.db import Asset, Assessment, Database, Job, LibraryRemoval, NodeRun, new_id
from backend.app.engine import Engine
from backend.app.images import decode, import_image
from backend.app.plans import NodeSpec, Plan, Scope, make_preset, validate_plan


@pytest.fixture
def setup(tmp_path):
    settings = Settings(tmp_path / "project")
    db = Database(settings)
    source = tmp_path / "photos"
    source.mkdir()
    for name, color in [("a.png", "green"), ("b.png", "blue")]:
        Image.new("RGB", (120, 80), color).save(source / name)
    ids = [import_image(source / name, db, settings)["id"] for name in ("a.png", "b.png")]
    yield settings, db, source, ids
    db.engine.dispose()


class FakeManager:
    """Explicit deterministic test double, never used by the application."""
    def __init__(self):
        self.key = None
        self.load_count = 0
        self.calls = []
        self.provenance = {"test_double": True}

    def fingerprint(self, model_id, params):
        return {"test_double": True, "model": model_id, "version": 1}

    def load(self, model_id, params):
        if self.key != model_id:
            self.key = model_id
            self.load_count += 1

    def run(self, model_id, image, task, params, original=None):
        self.calls.append((model_id, task))
        if model_id == "framelite":
            return {"bbox_normalized": [.1, .1, .9, .9], "valid": True}
        return {"score": 60., "raw_score": .6}

    def close(self):
        self.key = None


def execute(setup, plan, manager=None):
    settings, db, _, ids = setup
    row = Job(id=new_id("job"), name=plan.name, plan=plan.model_dump(), asset_ids=plan.scope.image_ids or ids)
    with db.session() as session:
        session.add(row)
    manager = manager or FakeManager()
    Engine(db, settings, manager).execute(row.id)
    with db.session() as session:
        return session.get(Job, row.id), manager


def test_presets_and_cycle_validation():
    crop = make_preset("crop", ["x"])
    assert validate_plan(crop)["models"] == ["framelite"]
    with pytest.raises(ValueError, match="未知预设"):
        make_preset("grouped_culling", ["x"])
    cyclic = Plan(scope=Scope(image_ids=["x"]), nodes=[
        NodeSpec(id="a", type="crop_preview", inputs={"images": "b.renditions", "boxes": "input.boxes"}),
        NodeSpec(id="b", type="crop_preview", inputs={"images": "a.renditions", "boxes": "input.boxes"})])
    with pytest.raises(ValueError, match="循环"):
        validate_plan(cyclic)
    wrong = crop.model_copy(deep=True)
    wrong.nodes[1].inputs["boxes"] = "input.images"
    with pytest.raises(ValueError, match="类型"):
        validate_plan(wrong)


def test_batch_model_load_and_cache(setup):
    _, db, source, ids = setup
    before = digest_file(source / "a.png")
    plan = make_preset("both", ids)
    job, manager = execute(setup, plan)
    assert job.status == "completed"
    assert len(manager.calls) == 4 and manager.load_count == 2
    next_job, second = execute(setup, plan)
    assert next_job.status == "completed" and not second.calls
    assert digest_file(source / "a.png") == before
    Image.new("RGB", (120, 80), "red").save(source / "a.png")
    stale, _ = execute(setup, make_preset("quality", ids[:1]))
    assert stale.status in ("partial_failed", "failed")
    assert any("改变" in e["message"] for e in stale.errors)


def test_exact_copy_cache_keeps_asset_identity(setup, monkeypatch):
    settings, db, source, ids = setup
    first, _ = execute(setup, make_preset("quality", ids[:1]))
    shutil.copyfile(source / "a.png", source / "copy.png")
    copied = import_image(source / "copy.png", db, settings)["id"]
    def reject_unneeded_decode(*args):
        raise AssertionError("A matching cached assessment must not decode the copied image")
    monkeypatch.setattr("backend.app.engine.decode", reject_unneeded_decode)
    job, manager = execute(setup, make_preset("quality", [copied]))
    assert not manager.calls
    with db.session() as session:
        row = session.get(Assessment, job.outputs["quality.assessments"][0])
        assert row.asset_id == copied and row.provenance["reused_from"]


def test_only_crop_does_not_score_and_manual_preview(setup):
    settings, db, source, ids = setup
    before = digest_file(source / "a.png")
    job, manager = execute(setup, make_preset("crop", ids[:1]))
    assert job.status == "completed"
    assert manager.calls == [("framelite", "crop_proposal")]
    with db.session() as session:
        child = session.get(Asset, job.outputs["preview.renditions"][0])
        assert child.parent_id == ids[0] and (child.width, child.height) == (96, 64)
        assert not session.scalar(select(Assessment).where(Assessment.asset_id == child.id))
    assert digest_file(source / "a.png") == before


def test_copy_export_report_and_source_guard(setup):
    settings, db, source, ids = setup
    plan = make_preset("export_images", ids, destination=str(settings.root / "outputs"))
    copied, manager = execute(setup, plan)
    assert copied.status == "completed" and not manager.calls
    manifests = list((settings.root / "outputs").rglob("manifest.json"))
    rows = json.loads(manifests[0].read_text(encoding="utf-8"))
    assert all(digest_file(__import__("pathlib").Path(r["destination"])) == r["sha256"] for r in rows)
    blocked, _ = execute(setup, make_preset("export_images", ids, destination=str(source)))
    assert blocked.status == "failed"
    report, _ = execute(setup, make_preset("report", ids))
    assert report.status == "completed"
    assert list((settings.root / "outputs").rglob("report.zip"))


def test_resume_completed_nodes_not_rerun(setup):
    _, db, _, ids = setup
    job, manager = execute(setup, make_preset("quality", ids))
    with db.session() as session:
        session.get(Job, job.id).status = "queued"
    Engine(db, setup[0], manager).execute(job.id)
    assert len(manager.calls) == 2
    with db.session() as session:
        assert len(list(session.scalars(select(NodeRun)))) == 1


def test_model_stage_aggregation_and_pause_cancel(setup):
    settings, db, _, ids = setup
    plan = make_preset("crop_score", ids)
    plan.nodes.insert(0, make_preset("aesthetic", ids).nodes[0])
    job, manager = execute(setup, plan)
    assert job.status == "completed" and manager.load_count == 2
    for status in ("paused", "cancelled"):
        with db.session() as session:
            session.get(Job, job.id).status = status
        Engine(db, settings, manager).execute(job.id)
        with db.session() as session:
            assert session.get(Job, job.id).status == status


def test_image_orientation_alpha_tiff_and_rejections(setup):
    settings, _, source, _ = setup
    exif = Image.Exif()
    exif[274] = 6
    Image.new("RGB", (20, 10), "red").save(source / "rotate.jpg", exif=exif)
    im, _ = decode(source / "rotate.jpg", settings)
    assert im.size == (10, 20)
    Image.new("RGBA", (10, 10), (1, 2, 3, 0)).save(source / "alpha.png")
    assert decode(source / "alpha.png", settings)[0].getpixel((0, 0)) == (255, 255, 255)
    import tifffile
    tifffile.imwrite(source / "16.tiff", np.full((5, 6, 3), 32768, dtype=np.uint16), photometric="rgb")
    im, metadata = decode(source / "16.tiff", settings)
    assert im.getpixel((0, 0)) == (128, 128, 128) and metadata["bit_depth"] == 16
    tifffile.imwrite(source / "lzw.tiff", np.full((5, 6, 3), 32768, dtype=np.uint16),
                     photometric="rgb", compression="lzw")
    assert decode(source / "lzw.tiff", settings)[0].getpixel((0, 0)) == (128, 128, 128)
    tifffile.imwrite(source / "float.tif", np.zeros((5, 6), dtype=np.float32))
    with pytest.raises(ValueError, match="整数"):
        decode(source / "float.tif", settings)
    Image.new("RGB", (5, 5)).save(source / "multi.tiff", save_all=True, append_images=[Image.new("RGB", (5, 5))])
    with pytest.raises(ValueError, match="多页"):
        decode(source / "multi.tiff", settings)


def test_api_security_import_preset_scope_and_summary(setup):
    settings, db, source, ids = setup
    with TestClient(create_app(settings)) as client:
        assert client.post("/api/plans/preset", json={"preset": "quality"}).status_code == 401
        headers = {"X-Review-Token": client.get("/api/session").json()["token"]}
        assert client.post("/api/plans/preset", headers={**headers, "Origin": "https://example.com"}, json={"preset": "quality"}).status_code == 403
        plan = client.post("/api/plans/preset", headers=headers, json={"preset": "quality", "image_ids": ids}).json()
        checked = client.post("/api/plans/validate", headers=headers, json=plan)
        assert checked.status_code == 200 and checked.json()["images"] == 2
        created = client.post("/api/jobs", headers=headers, json=plan)
        assert created.status_code == 200
        job = created.json()
        Engine(db, settings, FakeManager()).execute(job["id"])
        summary = client.get("/api/agent/results", params={"job_id": job["id"], "limit": 1}).json()
        assert summary["has_more"] and summary["next_offset"] == 1 and not summary["images_included"]
        assert len(json.dumps(summary, ensure_ascii=False)) < 12000
        bad = client.post("/api/jobs", headers=headers, json={**plan, "scope": {"image_ids": ["missing"]}})
        assert bad.status_code == 422
        buf = io.BytesIO()
        Image.new("RGB", (20, 10)).save(buf, "PNG")
        upload = client.post("/api/import/upload", headers=headers, files={"files": ("截图.png", buf.getvalue(), "image/png")})
        assert upload.status_code == 200 and upload.json()["imported"] == 1


def test_removed_classification_rejected_without_deleting_history(setup):
    settings, db, _, ids = setup
    group_id = new_id("grp")
    with db.session() as session:
        connection = session.connection()
        # The app no longer creates this table. Simulate an existing database with legacy data.
        connection.exec_driver_sql("CREATE TABLE groups (id TEXT PRIMARY KEY, asset_ids JSON NOT NULL)")
        connection.exec_driver_sql("INSERT INTO groups VALUES (?, ?)", (group_id, json.dumps(ids)))
        old_job = Job(id=new_id("job"), name="旧分类", status="paused", asset_ids=ids,
            plan={"scope": {"image_ids": ids}, "nodes": [{"id": "scene", "type": "scene_grouping",
                "inputs": {"images": "input.images"}}]})
        session.add(old_job)
    with TestClient(create_app(settings)) as client:
        headers = {"X-Review-Token": settings.token}
        nodes = client.get("/api/nodes").json()
        assert not any(n["category"] in {"group", "select"} for n in nodes)
        assert "dinov2_small" not in [m["id"] for m in client.get("/api/models").json()]
        assert client.get("/api/assets", params={"group_id": group_id}).status_code == 422
        assert client.get("/api/assets/ids", params={"group_id": group_id}).status_code == 422
        assert client.get("/api/groups").status_code == 404
        assert client.post("/api/groups", headers=headers, json={"asset_ids": ids}).status_code == 404
        rejected = client.post("/api/jobs", headers=headers, json=old_job.plan)
        assert rejected.status_code == 422 and "已移除" in rejected.json()["detail"]
        assert client.post(f"/api/jobs/{old_job.id}/resume", headers=headers).status_code == 422
        invalid_scope = make_preset("quality", ids).model_dump()
        invalid_scope["scope"].update(type="selected_groups", group_ids=[group_id])
        assert client.post("/api/jobs", headers=headers, json=invalid_scope).status_code == 422
        historical = client.get(f"/api/jobs/{old_job.id}").json()
        assert historical["status"] == "paused" and "已移除" in historical["resume_unavailable_reason"]
    with db.session() as session:
        stored = session.connection().exec_driver_sql("SELECT asset_ids FROM groups WHERE id = ?", (group_id,)).scalar_one()
        assert json.loads(stored) == ids


def test_asset_score_range_latest_score_pagination_and_directions(setup):
    settings, db, source, ids = setup
    Image.new("RGB", (120, 80), "red").save(source / "c.png")
    ids.append(import_image(source / "c.png", db, settings)["id"])
    with db.session() as session:
        for asset_id, task, score, date, model in [
            (ids[0], "aesthetic_score", 99, "2026-01-01", "qrealign"),
            (ids[0], "aesthetic_score", 40, "2026-01-02", "qrealign"),
            (ids[0], "aesthetic_score", 100, "2026-01-03", "unipercept"),
            (ids[1], "aesthetic_score", 80, "2026-01-02", "qrealign"),
            (ids[0], "technical_quality", 90, "2026-01-02", "topiq_nr"),
            (ids[1], "technical_quality", 20, "2026-01-02", "topiq_nr"),
        ]:
            session.add(Assessment(id=new_id("asm"), asset_id=asset_id, model_id=model,
                                   task=task, cache_key=new_id("cache"), score=score, created_at=date, provenance={"test": True}))
    with TestClient(create_app(settings)) as client:
        for sort, expected in [("aesthetic_asc", ids), ("aesthetic_desc", [ids[1], ids[0], ids[2]]),
                               ("quality_asc", [ids[1], ids[0], ids[2]]), ("quality_desc", ids)]:
            assert client.get("/api/assets/ids", params={"sort": sort}).json()["ids"] == expected
        params = {"score_kind": "aesthetic", "score_min": 40, "score_max": 80, "sort": "aesthetic_asc"}
        result = client.get("/api/assets", params={**params, "limit": 1, "offset": 1}).json()
        assert result["total"] == 2 and result["items"][0]["id"] == ids[1]
        assert client.get("/api/assets/ids", params=params).json()["ids"] == ids[:2]
        assert client.get("/api/assets", params={**params, "score_max": 40}).json()["items"][0]["scores"]["aesthetic_score"]["score"] == 40
        assert client.get("/api/assets/ids", params={**params, "score_min": 85, "score_max": 100}).json()["ids"] == []
        assert client.get("/api/assets/ids", params={"score_kind": "quality", "score_min": 85}).json()["ids"] == [ids[0]]
        assert client.get("/api/assets", params={**params, "score_state": "unscored"}).json()["total"] == 0
        for path in ("/api/assets", "/api/assets/ids"):
            for invalid in ({"score_min": 81, "score_max": 40}, {"score_min": -1}, {"score_max": 101}, {"score_min": "nan"}):
                assert client.get(path, params=invalid).status_code == 422


def test_asset_sort_filter_ids_and_soft_remove(setup):
    settings, db, source, ids = setup
    with db.session() as session:
        session.add(Assessment(id=new_id("asm"), asset_id=ids[0], model_id="test-model",
                               task="technical_quality", cache_key=new_id("cache"),
                               score=88.0, raw_score=.88, provenance={"test": True}))
    with TestClient(create_app(settings)) as client:
        headers = {"X-Review-Token": settings.token}
        quality = client.get("/api/assets", params={"sort": "quality"}).json()
        assert [item["id"] for item in quality["items"]] == [ids[0], ids[1]]
        assert client.get("/api/assets", params={"score_state": "scored"}).json()["total"] == 1
        assert client.get("/api/assets", params={"score_state": "unscored"}).json()["total"] == 1
        assert client.get("/api/assets/ids", params={"sort": "name_asc"}).json()["ids"] == ids
        assert client.get("/api/assets/ids", params={"score_state": "scored"}).json()["ids"] == [ids[0]]

        removed = client.post("/api/assets/remove", headers=headers, json={"image_ids": [ids[0]]})
        assert removed.status_code == 200 and removed.json()["removed"] == 1
        assert removed.json()["source_files_kept"] is True
        assert client.get("/api/assets").json()["total"] == 1
        assert client.get("/api/assets/ids").json()["ids"] == [ids[1]]
        assert (source / "a.png").is_file() and (source / "b.png").is_file()
        with db.session() as session:
            assert session.get(Assessment, session.scalar(
                select(Assessment.id).where(Assessment.asset_id == ids[0]))) is not None
            assert session.get(LibraryRemoval, ids[0]) is not None

        removed_all = client.post("/api/assets/remove", headers=headers, json={"image_ids": [ids[1]]})
        assert removed_all.status_code == 200
        assert client.get("/api/assets").json()["total"] == 0
        assert (source / "a.png").is_file() and (source / "b.png").is_file()
        restored = import_image(source / "a.png", db, settings)
        assert restored["id"] == ids[0]
        assert client.get("/api/assets").json()["total"] == 1
        assert client.get("/api/assets/ids").json()["ids"] == [ids[0]]


def test_missing_thumbnail_is_rebuilt_without_touching_source(setup):
    settings, _, source, ids = setup
    thumbnail = settings.runtime / "thumbnails" / f"{ids[0]}.jpg"
    before = digest_file(source / "a.png")
    thumbnail.unlink()
    with TestClient(create_app(settings)) as client:
        response = client.get(f"/api/assets/{ids[0]}/image")
        assert response.status_code == 200 and response.headers["content-type"].startswith("image/jpeg")
    assert thumbnail.is_file()
    assert digest_file(source / "a.png") == before


def test_selected_image_export_and_report_resources(setup):
    settings, db, _, ids = setup
    with TestClient(create_app(settings)) as client:
        headers = {"X-Review-Token": settings.token}
        plan = client.post("/api/plans/preset", headers=headers, json={"preset": "export_images",
            "image_ids": ids, "destination": str(settings.root / "outputs")}).json()
        job = client.post("/api/jobs", headers=headers, json=plan).json()
        assert job["asset_ids"] == ids
        Engine(db, settings, FakeManager()).execute(job["id"])
        artifact = client.get("/api/artifacts", params={"job_id": job["id"]}).json()[0]
        assert len(client.get("/api/artifacts/" + artifact["id"]).json()) == 2
        report, _ = execute(setup, make_preset("report", ids))
        artifact_id = report.outputs["report.report"]
        prefix = "/api/artifacts/" + artifact_id
        assert client.get(prefix + "/report.html").status_code == 200
        assert client.get(prefix + "/report.zip").status_code == 200
        assert client.get(prefix + "/" + ids[0] + ".jpg").status_code == 200
        assert client.get(prefix + "/settings.json").status_code == 404
        cropped, _ = execute(setup, make_preset("crop", ids))
        summary = client.get("/api/agent/results", params={"job_id": cropped.id}).json()
        assert summary["total"] == 4
        candidates = [item for item in summary["items"] if item["parent_id"]]
        assert len(candidates) == 2
        reviewed = client.post("/api/agent/reviews", headers=headers, json={"job_id": cropped.id,
            "image_ids": [candidates[0]["image_id"]], "saw_images": True, "source": "test-double", "text": "测试"})
        assert reviewed.status_code == 200


def test_multimodal_comparison_resolution_is_explicit(setup, monkeypatch):
    import base64
    import httpx
    from backend.app.adapters import ModelManager
    manager = ModelManager(setup[0])
    manager.model = "http://127.0.0.1:8788"
    manager.key = ("qwen", "mini")
    sent = []

    def fake_post(url, **kwargs):
        sent.append(kwargs["json"])
        return httpx.Response(200, request=httpx.Request("POST", url),
            json={"choices": [{"message": {"content": "测试比较"}, "finish_reason": "stop"}]})

    monkeypatch.setattr(httpx, "post", fake_post)
    original = Image.new("RGB", (1600, 1200))
    crop = Image.new("RGB", (1000, 1600))
    result = manager._chat(crop, "crop_explanation", {"max_image_side": 768}, original)
    assert result["actual_images"] == 2 and result["input_resolutions"] == [[768, 576], [480, 768]]
    pictures = sent[0]["messages"][1]["content"][1:]
    for picture in pictures:
        data = base64.b64decode(picture["image_url"]["url"].split(",", 1)[1])
        assert max(Image.open(io.BytesIO(data)).size) <= 768
    assert original.size == (1600, 1200) and crop.size == (1000, 1600)
    assert result["score"] is None and result["saw_images"] is True
    assert result["crop_geometry"]["retained_area_ratio"] == pytest.approx(5 / 6)


def test_qwen_routes_batch_without_reusing_retired_opinions(setup):
    settings, db, _, ids = setup
    with db.session() as session:
        session.add(Assessment(id=new_id("eval"), asset_id=ids[0], model_id="unipercept",
            task="detailed_aesthetics", cache_key=new_id("cache"), score=10,
            evidence={"text": "retired opinion"}, provenance={"historical": True}))
    class TextManager(FakeManager):
        def run(self, model_id, image, task, params, original=None):
            self.calls.append((model_id, task))
            return {"text": "主体与背景分开观察", "score": None}
    job, manager = execute(setup, make_preset("detail", ids), TextManager())
    assert job.status == "completed" and manager.load_count == 1
    assert manager.calls == [("qwen", "detailed_aesthetics")] * 2
    assert validate_plan(make_preset("detail", ids))["models"] == ["qwen"]
    with TestClient(create_app(settings)) as client:
        assert "unipercept" not in [r["id"] for r in client.get("/api/models").json()]
        detail = client.get(f"/api/assets/{ids[0]}").json()
        assert all(row["model_id"] == "qwen" and row["score"] is None for row in detail["assessments"])
        history = client.get(f"/api/assets/{ids[0]}?include_retired=true").json()
        assert any(row["model_id"] == "unipercept" and row["retired"] for row in history["assessments"])
        summary = client.get("/api/agent/results", params={"job_id": job.id}).json()
        assert all(a["model"] != "unipercept" for i in summary["items"] for a in i["assessments"])
        assert client.get("/api/assets", params={"score_state": "scored"}).json()["total"] == 0
    report, _ = execute(setup, make_preset("report", ids))
    report_file = settings.root / "outputs" / report.id / "report/report.json"
    records = json.loads(report_file.read_text(encoding="utf-8"))
    assert all(a["model_id"] != "unipercept" for record in records for a in record["assessments"])
    with db.session() as session:
        assert session.scalar(select(Assessment).where(Assessment.model_id == "unipercept")) is not None


def test_predictor_scores_crops_cache_and_model_isolation(setup):
    settings, db, _, ids = setup
    job, manager = execute(setup, make_preset("crop_score", ids, aesthetic_model="aesthetic_predictor"))
    assert job.status == "completed"
    assert {model for model, task in manager.calls} == {"framelite", "aesthetic_predictor"}
    with db.session() as session:
        scores = list(session.scalars(select(Assessment).where(Assessment.model_id == "aesthetic_predictor")))
        assert len(scores) == 4 and all(row.task == "aesthetic_score" for row in scores)
        crop_ids = [row.asset_id for row in scores if row.asset_id not in ids]
    cached_plan = make_preset("aesthetic", crop_ids, aesthetic_model="aesthetic_predictor")
    cached_job, cached_manager = execute(setup, cached_plan)
    assert cached_job.status == "completed" and not cached_manager.calls
    q_job, q_manager = execute(setup, make_preset("aesthetic", crop_ids))
    assert q_job.status == "completed" and len(q_manager.calls) == 2
    assert all(model == "qrealign" for model, task in q_manager.calls)
