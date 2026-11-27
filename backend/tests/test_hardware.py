import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from backend.app.adapters import MODEL_FILES, ModelManager, gguf_profile, runtime_options
from backend.app.api import create_app
from backend.app.core import Settings
from backend.app.db import Assessment, Database, Job
from backend.app.engine import Engine
from backend.app.hardware import calibrate, effective_profiles, environment_signature, read_profiles


@pytest.fixture
def env(tmp_path, monkeypatch):
    import backend.app.hardware as hw
    settings = Settings(tmp_path)
    db = Database(settings)
    hardware = {"machine_id": "machine-a", "gpus": [{"total_mb": 8192, "free_mb": 7000}], "memory": {}, "cpu": "test"}
    monkeypatch.setattr(hw, "detect_hardware", lambda **kwargs: hardware)
    for model in ("qwen", "qinsight"):
        for file in MODEL_FILES[model]:
            p = settings.models / file
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(b"not-real-weights")
    config = {"device": "cuda", "usage_mode": "local", "gguf_model_profiles": {"qwen": {"gpu_layers": 999}}}
    (settings.runtime / "settings.json").write_text(json.dumps(config), encoding="utf-8")
    yield settings, db, hardware
    db.engine.dispose()


class FakeProbe:
    def __init__(self):
        self.profile_overrides = {}
        self.load_count = 0
        self.calls = []
    def close(self):
        pass
    def run(self, model, image, task, params):
        self.calls.append((model, self.profile_overrides[model].copy(), image.size, params.copy()))
        self.load_count += 1
        if model == "qinsight":
            raise ValueError("unsupported model architecture")
        if len(self.calls) == 1:
            raise MemoryError("CUDA out of memory")
        return {"text": "test response"}


def test_bounded_memory_retry_saves_only_success_and_does_not_change_manual_settings(env):
    settings, _, hardware = env
    probe = FakeProbe()
    result = calibrate(settings, probe, ["qwen", "qinsight"], "stable", lambda *args: None)
    assert result["saved"] and result["results"]["qwen"]["success"]
    assert not result["results"]["qinsight"]["success"]
    assert [c[1]["fit_target_mb"] for c in probe.calls] == [1024, 1536, 1024]
    assert all(c[2] == (1536, 1152) and c[3]["max_tokens"] == 128 for c in probe.calls)
    options = runtime_options(settings)
    assert options["hardware_auto_enabled"]
    assert options["gguf_model_profiles"]["qwen"]["gpu_layers"] == 999
    assert gguf_profile(options, "qwen")["fit_target_mb"] == 1536
    before = (settings.runtime / "hardware-profiles.json").read_bytes()
    # Transient available VRAM does not invalidate the machine's verified default.
    hardware["gpus"][0]["free_mb"] = 500
    assert effective_profiles(settings, options)
    assert (settings.runtime / "hardware-profiles.json").read_bytes() == before
    hardware["machine_id"] = "machine-b"
    assert not effective_profiles(settings, options)


def test_weight_or_backend_change_invalidates_configuration(env):
    settings, _, _ = env
    probe = FakeProbe()
    calibrate(settings, probe, ["qwen"], "speed", lambda *args: None)
    options = runtime_options(settings)
    signature = environment_signature(settings, "qwen", options)
    (settings.models / MODEL_FILES["qwen"][0]).write_bytes(b"changed-weights")
    assert environment_signature(settings, "qwen", options) != signature
    assert not effective_profiles(settings, options)


def test_cancel_does_not_save_incomplete_configuration(env):
    settings, _, _ = env
    probe = FakeProbe()
    def cancel(*args):
        raise RuntimeError("cancelled")
    with pytest.raises(RuntimeError, match="cancelled"):
        calibrate(settings, probe, ["qwen"], "stable", cancel)
    assert not read_profiles(settings)["profiles"]
    assert probe.profile_overrides == {}


def test_configuration_api_uses_single_worker_queue_and_blocks_environment_changes(env, monkeypatch):
    settings, db, _ = env
    import backend.app.api as api_module
    monkeypatch.setattr(api_module, "model_status", lambda settings: [{"id": "qwen", "state": "ready_to_validate"}])
    with TestClient(create_app(settings)) as client:
        assert client.post("/api/hardware/configure", json={}).status_code == 401
        headers = {"X-Review-Token": settings.token}
        assert client.post("/api/hardware/configure", headers=headers, json={"models": ["unknown"]}).status_code == 422
        response = client.post("/api/hardware/configure", headers=headers, json={"models": ["qwen"]})
        assert response.status_code == 200
        job_id = response.json()["id"]
        assert client.post("/api/hardware/configure", headers=headers, json={}).status_code == 422
        assert client.patch("/api/settings", headers=headers, json={"device": "cpu"}).status_code == 422
        Engine(db, settings, FakeProbe()).execute(job_id)
        status = client.get("/api/jobs/" + job_id).json()
        assert status["status"] == "completed"
        assert client.get("/api/hardware").json()["profiles"]["qwen"]["valid"]
        assert client.patch("/api/settings", headers=headers, json={"hardware_auto_enabled": False}).status_code == 200
        assert not client.get("/api/hardware").json()["enabled"]
        with db.session() as session:
            from sqlalchemy import select
            assert not session.scalar(select(Assessment.id))
            assert session.get(Job, job_id).asset_ids == []


def test_runtime_load_memory_fallback_is_temporary(env):
    settings, _, _ = env
    config_path = settings.runtime / "settings.json"
    config = json.loads(config_path.read_text(encoding="utf-8"))
    config["gguf_model_profiles"]["qwen"] = {"gpu_layers": "auto", "fit_target_mb": 1024}
    config_path.write_text(json.dumps(config), encoding="utf-8")
    before = config_path.read_bytes()
    class Probe(ModelManager):
        def close(self):
            self.key = self.process = self.model = None
        def fingerprint(self, *args):
            return {"test_only": True}
        def _load_gguf(self, model, options):
            profile = gguf_profile(options, model)
            if profile["fit_target_mb"] == 1024:
                raise MemoryError("out of memory")
            self.model = "fake"
            self.process = SimpleNamespace(poll=lambda: None)
    probe = Probe(settings)
    probe.load("qwen", {})
    assert probe.provenance["temporary_memory_fallback"]["fit_target_mb"] == 2048
    assert config_path.read_bytes() == before
    assert gguf_profile(runtime_options(settings), "qwen")["fit_target_mb"] == 1024


def test_cancel_at_save_boundary_keeps_previous_configuration(env):
    settings, _, _ = env
    before = (settings.runtime / "settings.json").read_bytes()
    def cancel_before_save(index, total, model):
        if index == total:
            raise RuntimeError("cancel before save")
    with pytest.raises(RuntimeError, match="cancel before save"):
        calibrate(settings, FakeProbe(), ["qwen"], "stable", cancel_before_save)
    assert not read_profiles(settings)["profiles"]
    assert (settings.runtime / "settings.json").read_bytes() == before


def test_worker_rechecks_usage_mode_instead_of_bypassing_it(env):
    settings, _, _ = env
    (settings.runtime / "settings.json").write_text('{"usage_mode":"external"}', encoding="utf-8")
    with pytest.raises(ValueError, match="本地模式"):
        calibrate(settings, FakeProbe(), ["qwen"], "stable", lambda *args: None)
