import pytest
from fastapi.testclient import TestClient

from backend.app.api import create_app
from backend.app.core import Settings
from backend.app.db import Database, Job
from backend.app.final_reviews import normalize_review, validate_review


def payload():
    return {"schema_version": "visual-review-v2", "job_id": "job_test", "source": "test VLM",
        "image_ids": ["img_a"], "saw_images": True, "evidence_scope": "全图768px预览",
        "summary": "优先核查虚化归因", "recommendation": "检查后再定",
        "items": [{"image_id": "img_a", "saw_images": True, "origin": "image_confirmed",
            "observation": "面部可辨，背景柔和", "score_review": "不足以证实原尺寸细节", "conflicts": "失焦归因不充分",
            "recommendation": "保留比较", "verdict": "compare", "confidence": "medium", "needs_review": True}]}


def test_contract_rejects_unseen_recommendations_and_invalid_references():
    p = payload()
    assert validate_review(p)["items"][0]["confidence"] == "medium"
    p["items"][0]["saw_images"] = False
    with pytest.raises(ValueError, match="未看图"):
        validate_review(p)
    p = payload()
    p["items"].append(p["items"][0].copy())
    with pytest.raises(ValueError, match="唯一"):
        validate_review(p)
    p = payload()
    p["items"][0]["image_id"] = "img_other"
    with pytest.raises(ValueError, match="范围"):
        validate_review(p)


def test_legacy_does_not_inherit_batch_evidence_or_map_findings_to_crops():
    raw = {"image_ids": ["img_a", "img_crop"], "saw_images": True, "source": "Codex",
        "evidence_scope": "原图与候选对照", "content": {"findings": [
            {"file": "a.jpg", "evidence": "横置扫描"}, {"file": "missing.jpg", "evidence": "unknown"}],
            "recommendation": "先整理输入"}}
    row = {"id": "review_a", "created_at": "2026-10-29", "content": raw}
    assets = [{"id": "img_a", "name": "a.jpg"}, {"id": "img_crop", "name": "crop.jpg"}]
    review = normalize_review(row, assets)
    assert review["raw"] == raw and len(review["items"]) == 1
    item = review["items"][0]
    assert item["image_id"] == "img_a" and not item["saw_images"]
    assert item["confidence"] == "unknown" and item["verdict"] == "pending"
    assert review["unassigned"] and review["recommendation"] == "先整理输入"
    assets.append({"id": "img_crop", "name": "a.jpg"})
    assert not normalize_review(row, assets)["items"]


def test_submission_api_enforces_v2_and_exposes_schema(tmp_path):
    settings = Settings(tmp_path / "project")
    db = Database(settings)
    with db.session() as s:
        s.add(Job(id="job_test", name="test", status="completed", plan={"scope": {"image_ids": ["img_a"]},
            "nodes": [{"id": "report", "type": "export_report", "inputs": {"images": "input.images"}}]}, asset_ids=["img_a"]))
    with TestClient(create_app(settings)) as client:
        assert client.get("/api/agent/review-schema").json()["properties"]["schema_version"]["const"] == "visual-review-v2"
        headers = {"X-Review-Token": settings.token}
        valid = client.post("/api/agent/reviews", headers=headers, json=payload())
        assert valid.status_code == 200 and valid.json()["content"]["schema_version"] == "visual-review-v2"
        p = payload()
        p["items"][0]["saw_images"] = False
        assert client.post("/api/agent/reviews", headers=headers, json=p).status_code in (400, 422)
    db.engine.dispose()
