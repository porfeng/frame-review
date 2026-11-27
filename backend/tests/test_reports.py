from __future__ import annotations

import csv
import json

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from backend.app.api import create_app
from backend.app.core import Settings, digest_file, export_destination
from backend.app.db import AgentReview, Assessment, Asset, Database, InputPreparation, new_id
from backend.app.images import import_directory, import_image
from backend.app.plans import NodeSpec
from backend.app.reports import collect_records, export_review_report, report_parent


@pytest.fixture
def report_env(tmp_path):
    settings = Settings(tmp_path / "project")
    db = Database(settings)
    source = tmp_path / "photos"
    source.mkdir()
    for name in ["a.jpg", "b.jpg", "contactSheet.jpg"]:
        Image.new("RGB", (160, 120), "#447766").save(source / name)
    a, b, reference = [import_image(source / name, db, settings)["id"] for name in ["a.jpg", "b.jpg", "contactSheet.jpg"]]
    child_path = settings.runtime / "standardized" / "prepared.png"
    Image.new("RGB", (160, 120), "#446677").save(child_path)
    child = import_image(child_path, db, settings, parent_id=a)["id"]
    crop_path = settings.runtime / "crops" / "crop.png"
    Image.new("RGB", (100, 90), "#664477").save(crop_path)
    crop = import_image(crop_path, db, settings, parent_id=child)["id"]
    formula_text = '=HYPERLINK("https://invalid.test","不要执行")\n完整评价，含逗号、引号和换行。'
    injection = '</script><script>window.__report_injected=true</script><img src=x onerror="alert(1)">'
    with db.session() as session:
        session.get(Asset, a).selected = True
        session.get(Asset, child).metadata_json = {"rendition_kind": "standardized"}
        session.get(Asset, crop).metadata_json = {"rendition_kind": "crop"}
        profile = session.get(InputPreparation, a)
        profile.normalized_asset_id, profile.confirmed = child, True
        session.get(InputPreparation, reference).content_kind = "contact_sheet"
        values = [(a, "topiq_nr", "technical_quality", 40, "", "2026-10-01"),
                  (a, "topiq_nr", "technical_quality", 80, "", "2026-10-02"),
                  (a, "qrealign", "aesthetic_score", 70, "", "2026-10-02"),
                  (a, "qwen", "detailed_aesthetics", None, formula_text, "2026-10-03"),
                  (a, "qwen", "detailed_aesthetics", None, injection, "2026-10-02"),
                  (a, "unipercept", "detailed_aesthetics", 99, "retired-secret", "2026-10-04"),
                  (reference, "qrealign", "aesthetic_score", 99, "", "2026-10-02")]
        for asset_id, model, task, score, text, created in values:
            session.add(Assessment(id=new_id("eval"), asset_id=asset_id, model_id=model, task=task,
                score=score, cache_key=new_id("cache"), evidence={"text": text}, provenance={"test_only": True},
                created_at=created))
        session.add(AgentReview(id=new_id("agent"), job_id="test", created_at="2026-10-04",
            content={"image_ids": [a], "source": "external-test", "saw_images": False, "text": "未看图的外部文字意见"}))
    yield settings, db, source, a, b, child, crop, reference, formula_text, injection
    db.engine.dispose()


def export(env, *, location="project", ids=None, job="job_test", **params):
    settings, db, _, a, b, *_ = env
    node = NodeSpec(id="report", type="export_report", inputs={"images": "input.images"},
                    params={"location": location, **params})
    return export_review_report(db, settings, job, node, ids or [a, b], lambda *args: None)


def test_complete_report_preserves_versions_text_and_portable_safe_html(report_env):
    _, db, source, a, b, child, crop, reference, formula, injection = report_env
    before = digest_file(source / "a.jpg")
    path, metadata = export(report_env, ids=[a, b, reference])
    records = json.loads((path.parent / "report.json").read_text(encoding="utf-8"))
    by_id = {record["asset"]["id"]: record for record in records}
    assert set(by_id) == {a, b, child, crop, reference}
    assert by_id[a]["summary"]["quality"] == 80
    assert by_id[a]["summary"]["aesthetic"] == 70
    assert by_id[b]["summary"]["quality"] is None
    assert by_id[child]["summary"]["quality"] is None  # Never inherit the source's 80.
    assert by_id[child]["summary"]["keep"] and not by_id[crop]["summary"]["keep"]
    assert by_id[reference]["summary"]["is_reference"]
    assert by_id[reference]["summary"]["aesthetic"] is None
    assert metadata["models_rerun"] is False
    assert not any(row["model_id"] == "unipercept" for r in records for row in r["assessments"])
    html = path.read_text(encoding="utf-8")
    assert "data:image/jpeg;base64," in html
    assert injection not in html and "__REPORT_DATA__" not in html
    assert "retired-secret" not in html
    assert "https://cdn" not in html
    with (path.parent / "scores.csv").open(encoding="utf-8-sig", newline="") as handle:
        scores = list(csv.DictReader(handle))
    a_score = next(row for row in scores if row["图片ID"] == a)
    assert a_score["画质分"] == "80.0" and a_score["审美点评（最新）"] == "'" + formula
    with (path.parent / "reviews.csv").open(encoding="utf-8-sig", newline="") as handle:
        reviews = list(csv.DictReader(handle))
    assert any(row["完整评价"] == "'" + formula for row in reviews)
    assert any(row["完整评价"] == injection for row in reviews)
    assert any(row["证据性质"] == "未自报看图" for row in reviews)
    assert digest_file(source / "a.jpg") == before
    assert (path.parent / "report.zip").is_file()


def test_selected_prepared_image_still_discovers_crops(report_env):
    _, db, _, a, _, child, crop, *_ = report_env
    assert {r["asset"]["id"] for r in collect_records(db, [child])} == {a, child, crop}
    assert {r["asset"]["id"] for r in collect_records(db, [child], False, False)} == {child}


def test_final_review_export_separates_batch_and_exact_versions(report_env):
    _, db, _, a, _, child, crop, *_ = report_env
    from backend.app.final_reviews import validate_review
    new = validate_review({"schema_version": "visual-review-v2", "job_id": "test", "source": "VLM",
        "image_ids": [a, child], "saw_images": True, "evidence_scope": "两个版本预览",
        "summary": "批次意见只出现一次", "items": [{"image_id": child, "saw_images": True,
            "origin": "image_confirmed", "observation": "这个版本的面部清晰", "verdict": "compare"}]})
    legacy = {"image_ids": [a, child, crop], "source": "old-Codex", "saw_images": True,
        "content": {"findings": [{"file": "a.jpg", "evidence": "原图发现"}], "recommendation": "批次建议"}}
    with db.session() as session:
        for payload in [new, legacy]:
            session.add(AgentReview(id=new_id("review"), job_id="test", content=payload))
    path, metadata = export(report_env)
    batches = json.loads((path.parent / "final-reviews.json").read_text(encoding="utf-8"))
    assert len(batches) == 3
    batch = next(r for r in batches if r["source"] == "VLM")
    assert batch["items"][0]["image_id"] == child and batch["raw"] == new
    rows = json.loads((path.parent / "report.json").read_text(encoding="utf-8"))
    row_map = {row["asset"]["id"]: row["summary"] for row in rows}
    assert not row_map[crop]["external_reviews"]
    assert any(r["source"] == "VLM" for r in row_map[child]["external_reviews"])
    assert not any(r["source"] == "VLM" for r in row_map[a]["external_reviews"])
    with (path.parent / "final-reviews.csv").open(encoding="utf-8-sig", newline="") as handle:
        exported = list(csv.DictReader(handle))
    assert len([r for r in exported if r["来源"] == "VLM" and r["记录类型"] == "批次总结"]) == 1
    assert "final-reviews.csv" in metadata["files"]


def test_report_beside_photos_is_new_subfolder_and_does_not_relax_photo_copy_guard(report_env):
    settings, db, source, *_ = report_env
    first, _ = export(report_env, location="source")
    assert first.parent.parent == source
    assert first.parent.name.startswith("审片报告_")
    original = first.read_bytes()
    second, _ = export(report_env, location="source")
    assert first != second and first.read_bytes() == original
    reimported = import_directory(str(source), db, settings)
    assert reimported["imported"] == 3  # The two report folders must not add their previews.
    assert sum("预览图不重复导入" in row["reason"] for row in reimported["skipped"]) == 2
    with pytest.raises(ValueError, match="独立"):
        export_destination(str(source), settings, [source / "a.jpg"])
    with pytest.raises(ValueError, match="运行"):
        export(report_env, location="custom", destination=str(settings.runtime))


def test_report_rejects_mixed_source_folders_before_creating_files(report_env, tmp_path):
    settings, db, source, a, *_ = report_env
    other = tmp_path / "other"
    other.mkdir()
    Image.new("RGB", (32, 32)).save(other / "other.jpg")
    extra = import_image(other / "other.jpg", db, settings)["id"]
    records = collect_records(db, [a, extra])
    before = list(source.iterdir())
    with pytest.raises(ValueError, match="多个目录"):
        report_parent(settings, {"location": "source"}, records)
    assert list(source.iterdir()) == before
    assert report_parent(settings, {"location": "project"}, records) == settings.root / "outputs"


def test_report_csv_resource_is_downloadable_and_validation_explains_source_directory(report_env):
    settings, db, _, a, *_ = report_env
    with TestClient(create_app(settings)) as client:
        headers = {"X-Review-Token": settings.token}
        plan = {"scope": {"image_ids": [a]}, "nodes": [{"id": "report", "type": "export_report",
                "inputs": {"images": "input.images"}, "params": {"location": "source"}}]}
        checked = client.post("/api/plans/validate", headers=headers, json=plan)
        assert checked.status_code == 200 and "photos" in checked.json()["report_parent"]
        from backend.app.engine import Engine
        from backend.app.db import Artifact
        path, metadata = export(report_env)
        identifier = Engine(db, settings).save_artifact("job_test", "report", path, metadata)
        for filename in ["report.html", "scores.csv", "reviews.csv", "final-reviews.csv", "final-reviews.json", "report.json", "report-metadata.json", "report.zip"]:
            assert client.get(f"/api/artifacts/{identifier}/{filename}").status_code == 200
        assert client.get(f"/api/artifacts/{identifier}/settings.json").status_code == 404
        with db.session() as session:
            assert session.get(Artifact, identifier).path == str(path)


def test_predictor_report_scores_and_model_label(report_env):
    settings, db, _, a, *_ = report_env
    with db.session() as session:
        session.add(Assessment(id="eval_ap", asset_id=a, model_id="aesthetic_predictor", task="aesthetic_score",
            score=63.25, raw_score=6.325, cache_key="ap-report", provenance={"test_only": True}, created_at="2026-11-12"))
    path, metadata = export(report_env, ids=[a], include_related=False)
    records = json.loads((path.parent / "report.json").read_text(encoding="utf-8"))
    summary = next(record["summary"] for record in records if record["asset"]["id"] == a)
    assert summary["aesthetic"] == 63.25
    assert summary["aesthetic_model"] == "Aesthetic Predictor V2.5"
    assert summary["aesthetic_assessment_id"] == "eval_ap"
    assert any(row["model"] == "Q-ReAlign" or row["model"].startswith("Q-ReAlign ") for row in summary["reviews"])
