import io
import json
import re
from pathlib import Path

import httpx
import pytest
from PIL import Image

from backend.app.final_reviews import validate_review
from backend.app.plans import Plan, validate_plan
from tools.agent_review_bundle import make_bundle

ROOT = Path(__file__).resolve().parents[2]


def test_skill_plan_and_review_examples_match_live_contracts():
    plans = 0
    for path in (ROOT / "skills").glob("*/references/*.md"):
        for block in re.findall(r"```json\s*(.*?)```", path.read_text(encoding="utf-8"), re.S):
            value = json.loads(block)
            if "nodes" in value:
                plan = Plan.model_validate(value)
                validate_plan(plan)
                if plan.name == "只给裁剪建议框":
                    assert len(plan.nodes) == 1 and plan.nodes[0].type == "crop_proposal"
                if plan.name == "画质与审美评分后导出":
                    assert set(plan.nodes[-1].after) == {n.id for n in plan.nodes[:-1]}
                    assert all(n.type != "detailed_aesthetics" for n in plan.nodes)
                plans += 1
            if value.get("schema_version") == "visual-review-v2":
                validate_review(value)
    assert plans == 2


def fake_client(root):
    image = Image.new("RGB", (1600, 800), "#338877")
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    image.close()
    calls = []

    def handler(request):
        assert request.method == "GET"  # The handoff tool cannot submit jobs/reviews.
        calls.append(request.url.path)
        path = request.url.path
        if path == "/api/health":
            return httpx.Response(200, json={"root": str(root)})
        if path == "/api/agent/results":
            offset = int(request.url.params["offset"])
            return httpx.Response(200, json={"items": [{"image_id": key, "name": key, "assessments": []}
                for key in (["img_a"] if offset == 0 else ["img_b"])],
                "has_more": offset == 0, "next_offset": 1 if offset == 0 else 2})
        if path.endswith("/view"):
            assert request.url.params.get("max_edge") == "1536"
            return httpx.Response(200, content=buffer.getvalue(), headers={"content-type": "image/png"})
        return httpx.Response(200, json={"path": str(root / "photo.jpg"), "parent_id": None, "sha256": "db-hash"})

    return httpx.Client(transport=httpx.MockTransport(handler), base_url="http://127.0.0.1:8765"), calls


def test_bundle_pages_exact_ids_and_does_not_claim_to_have_seen_images(tmp_path):
    client, calls = fake_client(tmp_path)
    out = tmp_path / "outputs" / "batch"
    with client:
        result = make_bundle(client, tmp_path, "job_test", ["img_b"], out)
    assert calls.count("/api/agent/results") == 2
    assert not result["saw_images"] and not result["items"][0]["saw_images"]
    assert result["items"][0]["preview_size"] == [1536, 768]
    assert result["requested_max_edge"] == 1536
    assert result["items"][0]["view_size"] == [1600, 800]
    assert (out / "img_b.png").is_file() and not (out / "img_a.png").exists()
    assert json.loads((out / "manifest.json").read_text(encoding="utf-8")) == result


def test_bundle_rejects_out_of_scope_ids_before_creating_directory(tmp_path):
    client, _ = fake_client(tmp_path)
    out = tmp_path / "outputs" / "batch"
    with client, pytest.raises(ValueError, match="范围"):
        make_bundle(client, tmp_path, "job_test", ["img_not_in_job"], out)
    assert not out.exists()


def test_bundle_cannot_write_into_photo_directory_or_reuse_an_existing_bundle(tmp_path):
    client, _ = fake_client(tmp_path)
    with client:
        with pytest.raises(ValueError, match="outputs"):
            make_bundle(client, tmp_path, "job_test", ["img_a"], tmp_path / "photos")
        out = tmp_path / "outputs" / "batch"
        out.mkdir(parents=True)
        (out / "keep.txt").write_text("existing", encoding="utf-8")
        with pytest.raises(FileExistsError):
            make_bundle(client, tmp_path, "job_test", ["img_a"], out)
        assert (out / "keep.txt").read_text(encoding="utf-8") == "existing"
