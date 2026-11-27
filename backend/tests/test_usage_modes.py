import builtins
import json

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from backend.app.adapters import MODEL_FILES, ModelManager, model_status, runtime_options
from backend.app.api import create_app
from backend.app.core import Settings, digest_file
from backend.app.db import Database, Job, new_id
from backend.app.engine import Engine
from backend.app.images import import_image
from backend.app.plans import NodeSpec, Plan, Scope, make_preset
from backend.app.usage_modes import setup_advice


@pytest.fixture
def env(tmp_path):
    settings = Settings(tmp_path / "project")
    db = Database(settings)
    path = tmp_path / "photo.jpg"
    Image.new("RGB", (120, 80), "#337755").save(path)
    key = import_image(path, db, settings)["id"]
    yield settings, db, key, path
    db.engine.dispose()


def test_mode_switch_preserves_local_device_and_gpu_tuning(env):
    settings, _, _, _ = env
    config = {"device": "cuda:0", "gguf_model_profiles": {"qwen": {"gpu_layers": 999}}}
    (settings.runtime / "settings.json").write_text(json.dumps(config), encoding="utf-8")
    with TestClient(create_app(settings)) as c:
        headers = {"X-Review-Token": settings.token}
        assert len(c.get("/api/usage-modes").json()) == 3
        for mode, effective in [("cpu", "cpu"), ("external", "cpu"), ("local", "cuda:0")]:
            response = c.patch("/api/settings", headers=headers, json={"usage_mode": mode})
            assert response.status_code == 200
            assert response.json()["device"] == "cuda:0" and response.json()["effective_device"] == effective
            assert response.json()["gguf_model_profiles"] == config["gguf_model_profiles"]
        assert c.patch("/api/settings", headers=headers, json={"usage_mode": []}).status_code == 422


def test_unused_vision_settings_are_ignored_when_loading_an_old_config(env):
    settings, _, _, _ = env
    path = settings.runtime / "settings.json"
    unused = {"vision_base_url": "https://example.invalid", "vision_model": "sample",
              "vision_api_key_env": "PHOTO_REVIEW_API_KEY", "cloud_enabled": True}
    path.write_text(json.dumps({"device": "cuda:0", **unused}), encoding="utf-8")
    with TestClient(create_app(settings)) as client:
        headers = {"X-Review-Token": settings.token}
        boot = client.get("/api/settings").json()
        assert boot["device"] == "cuda:0" and not (unused.keys() & boot.keys())
        assert unused.keys() <= json.loads(path.read_text(encoding="utf-8")).keys()
        client.patch("/api/settings", headers=headers, json={"usage_mode": "cpu"}).raise_for_status()
    saved = json.loads(path.read_text(encoding="utf-8"))
    assert saved["device"] == "cuda:0" and saved["usage_mode"] == "cpu"
    assert not (unused.keys() & saved.keys())


@pytest.mark.parametrize("mode,preset,size", [("external", "quality", "mini"), ("cpu", "detail", "mini"),
    ("cpu", "diagnose", "mini"), ("cpu", "aesthetic", "pro")])
def test_disallowed_models_rejected_before_queueing(env, mode, preset, size):
    settings, _, key, _ = env
    with TestClient(create_app(settings)) as c:
        headers = {"X-Review-Token": settings.token}
        c.patch("/api/settings", headers=headers, json={"usage_mode": mode}).raise_for_status()
        plan = make_preset(preset, [key], size=size).model_dump()
        for endpoint in ["/api/plans/validate", "/api/jobs"]:
            r = c.post(endpoint, headers=headers, json=plan)
            assert r.status_code == 422 and "模式" in r.json()["detail"]
        assert not c.get("/api/jobs").json()


def test_existing_queued_model_job_cannot_bypass_external_mode(env):
    settings, db, key, _ = env
    plan = make_preset("quality", [key])
    job = Job(id=new_id("job"), name="old queued model task", status="queued", plan=plan.model_dump(), asset_ids=[key])
    with db.session() as s:
        s.add(job)
    (settings.runtime / "settings.json").write_text('{"usage_mode":"external"}', encoding="utf-8")
    manager = ModelManager(settings)
    with pytest.raises(ValueError, match="模式"):
        manager.load("topiq_nr", {})
    Engine(db, settings, manager).execute(job.id)
    assert manager.load_count == 0
    with db.session() as s:
        assert s.get(Job, job.id).status == "failed"


def test_cpu_small_presets_are_available_and_queued_jobs_block_mode_switch(env):
    settings, db, key, _ = env
    with TestClient(create_app(settings)) as c:
        headers = {"X-Review-Token": settings.token}
        c.patch("/api/settings", headers=headers, json={"usage_mode": "cpu"}).raise_for_status()
        for preset in ["quality", "both", "crop"]:
            plan = make_preset(preset, [key]).model_dump()
            plan["scope"]["input_policy"] = "as_selected"
            assert c.post("/api/plans/validate", headers=headers, json=plan).status_code == 200
        plan = make_preset("report", [key])
        with db.session() as s:
            s.add(Job(id=new_id("job"), name="queued", status="queued", plan=plan.model_dump(), asset_ids=[key]))
        blocked = c.patch("/api/settings", headers=headers, json={"usage_mode": "external"})
        assert blocked.status_code == 422
        assert c.get("/api/settings").json()["usage_mode"] == "cpu"


def test_external_mode_releases_a_previously_warm_model(env):
    settings, _, _, _ = env
    manager = ModelManager(settings)
    manager.key = ("qwen", "mini", "test-only")
    manager.model = object()
    manager.idle_deadline = 99999999999
    (settings.runtime / "settings.json").write_text('{"usage_mode":"external"}', encoding="utf-8")
    manager.release_idle()
    assert manager.key is None and manager.model is None and manager.idle_deadline is None


def test_external_review_and_report_work_without_importing_inference_frameworks(env, monkeypatch):
    settings, db, key, path = env
    before = digest_file(path)
    original_import = builtins.__import__

    def no_inference_import(name, *args, **kwargs):
        if name.split(".")[0] in {"torch", "transformers", "pyiqa", "peft", "timm", "accelerate"}:
            raise AssertionError("External mode attempted inference framework import: " + name)
        return original_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", no_inference_import)
    with TestClient(create_app(settings)) as c:
        headers = {"X-Review-Token": settings.token}
        c.patch("/api/settings", headers=headers, json={"usage_mode": "external"}).raise_for_status()
        crop = c.post("/api/crops", headers=headers, json={"image_id": key, "box": [0.1, 0.1, 0.9, 0.9]})
        crop.raise_for_status()
        crop_plan = Plan(name="manual crop without models", scope=Scope(image_ids=[key], crop_ids=[crop.json()["id"]], input_policy="as_selected"),
            nodes=[NodeSpec(id="preview", type="crop_preview", inputs={"images": "input.images", "boxes": "input.boxes"})])
        crop_job = c.post("/api/jobs", headers=headers, json=crop_plan.model_dump())
        crop_job.raise_for_status()
        crop_manager = ModelManager(settings)
        Engine(db, settings, crop_manager).execute(crop_job.json()["id"])
        crop_result = c.get("/api/jobs/" + crop_job.json()["id"]).json()
        assert crop_result["status"] == "completed" and crop_manager.load_count == 0
        assert crop_result["outputs"]["preview.renditions"]
        plan = Plan(name="report only", scope=Scope(image_ids=[key], input_policy="as_selected"),
                    nodes=make_preset("report", [key]).nodes)
        checked = c.post("/api/plans/validate", headers=headers, json=plan.model_dump())
        assert checked.status_code == 200 and not checked.json()["readiness"]
        job = c.post("/api/jobs", headers=headers, json=plan.model_dump()).json()
        review = {"schema_version": "visual-review-v2", "job_id": job["id"], "source": "test-text-only",
            "image_ids": [key], "saw_images": False, "evidence_scope": "未看图，仅文字整理",
            "summary": "测试记录，不是实际审片结论", "items": []}
        c.post("/api/agent/reviews", headers=headers, json=review).raise_for_status()
        assert c.get(f"/api/assets/{key}/view").headers["content-type"] == "image/png"
        manager = ModelManager(settings)
        Engine(db, settings, manager).execute(job["id"])
        detail = c.get("/api/jobs/" + job["id"]).json()
        assert detail["status"] == "completed" and manager.load_count == 0
        artifact = detail["outputs"]["report.report"]
        assert c.get(f"/api/artifacts/{artifact}/final-reviews.csv").status_code == 200
        assert runtime_options(settings)["effective_device"] == "cpu"
    assert digest_file(path) == before


@pytest.mark.parametrize("vram,ready,expected,reason", [
    (None, [], "external", "no_supported_gpu"),
    (None, ["topiq_nr"], "external", "no_supported_gpu"),
    (8192, [], "external", "models_unavailable"),
    (4096, ["topiq_nr"], "cpu", "limited_vram"),
    (4096, ["qwen"], "external", "limited_vram"),
    (8192, ["qwen"], "local", "local_candidate"),
])
def test_setup_advice_conservative_no_inference(vram, ready, expected, reason):
    hardware = {"machine_id": "test", "gpus": [{"total_mb": vram}] if vram else [], "detection_error": None}
    models = [{"id": key, "label": key, "state": "ready_to_validate" if key in ready else "missing_files",
        "missing": [] if key in ready else ["weights"], "missing_packages": [], "runtime_notes": []}
        for key in ["topiq_nr", "qwen"]]
    result = setup_advice(hardware, models, "external")
    assert result["recommended_mode"] == expected and result["reason"] == reason
    assert result["current_mode"] == "external" and result["automatic_changes"] is False
    assert not any(row["available_in_current_mode"] for row in result["model_capabilities"])
    assert result["ready_models"] == ready


def test_setup_advice_api_does_not_write_settings_or_start_jobs(env, monkeypatch):
    settings, _, _, _ = env
    monkeypatch.setattr("backend.app.hardware.detect_hardware", lambda **kw: {
        "machine_id": "no-gpu-test", "gpus": [], "detection_error": "probe_failed", "memory": None})
    config = settings.runtime / "settings.json"
    config.write_text('{"usage_mode":"cpu","device":"cuda"}', encoding="utf-8")
    before = config.read_bytes()
    with TestClient(create_app(settings)) as client:
        result = client.get("/api/setup-advice")
        result.raise_for_status()
        assert result.json()["recommended_mode"] == "external"
        assert result.json()["current_mode"] == "cpu"
        assert result.json()["hardware"]["detection_error"] == "probe_failed"
        assert not client.get("/api/jobs").json()
    assert config.read_bytes() == before


@pytest.mark.parametrize("size", ["mini", "lite", "pro"])
def test_selected_qrealign_size_checks_its_own_shards(env, size):
    settings, _, key, _ = env
    other = "lite" if size == "mini" else "mini"
    for name in MODEL_FILES["qrealign"]:
        path = settings.models / name.replace("qrealign_mini", f"qrealign_{other}")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("fixture", encoding="utf-8")
    with TestClient(create_app(settings)) as c:
        plan = make_preset("aesthetic", [key], size=size).model_dump()
        plan["scope"]["input_policy"] = "as_selected"
        def readiness():
            response = c.post("/api/plans/validate", headers={"X-Review-Token": settings.token}, json=plan)
            response.raise_for_status()
            return next(row for row in response.json()["readiness"] if row["id"] == "qrealign")
        row = readiness()
        assert row["size"] == size and not row["files_ready"]
        assert all(f"qrealign_{size}/" in path for path in row["missing"])
        folder = settings.models / f"qrealign_{size}"
        folder.mkdir(exist_ok=True)
        for name in ("config.json", "tokenizer.json", "preprocessor_config.json"):
            (folder / name).write_text("{}", encoding="utf-8")
        index = folder / "model.safetensors.index.json"
        index.write_text(json.dumps({"weight_map": {"a": "part1.safetensors", "b": "part2.safetensors"}}), encoding="utf-8")
        (folder / "part1.safetensors").write_bytes(b"fixture")
        row = readiness()
        assert row["missing"] == [f"qrealign_{size}/part2.safetensors"]
        (folder / "part2.safetensors").write_bytes(b"fixture")
        assert readiness()["files_ready"]
        index.write_text("invalid JSON", encoding="utf-8")
        assert readiness()["runtime_notes"]
        assert readiness()["state"] != "ready_to_validate"
        (folder / "model.safetensors").write_bytes(b"fixture")
        assert next(row for row in model_status(settings, size) if row["id"] == "qrealign")["files_ready"]


def test_cancelling_job_blocks_environment_changes_until_finished(env):
    settings, db, _, _ = env
    config = settings.runtime / "settings.json"
    config.write_text('{"usage_mode":"local","device":"cuda"}', encoding="utf-8")
    with db.session() as session:
        session.add(Job(id="cancel_test", name="test", status="cancelling", plan={"nodes": []}, asset_ids=[]))
    with TestClient(create_app(settings)) as client:
        headers = {"X-Review-Token": settings.token}
        before = config.read_bytes()
        for payload in ({"usage_mode": "external"}, {"device": "cpu"}, {"gguf_gpu_layers": 0}):
            assert client.patch("/api/settings", headers=headers, json=payload).status_code == 422
            assert config.read_bytes() == before
        with db.session() as session:
            session.get(Job, "cancel_test").status = "cancelled"
        assert client.patch("/api/settings", headers=headers, json={"usage_mode": "external"}).status_code == 200


def test_explicit_advice_refresh_bypasses_hardware_cache(env, monkeypatch):
    settings, _, _, _ = env
    calls = []
    def probe(refresh=False):
        calls.append(refresh)
        return {"machine_id": "refreshed" if refresh else "cached", "gpus": []}
    monkeypatch.setattr("backend.app.hardware.detect_hardware", probe)
    with TestClient(create_app(settings)) as client:
        assert client.get("/api/setup-advice").json()["machine_id"] == "cached"
        assert client.get("/api/setup-advice?refresh=true").json()["machine_id"] == "refreshed"
    assert calls[-2:] == [False, True]
