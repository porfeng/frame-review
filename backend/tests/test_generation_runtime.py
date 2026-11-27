from __future__ import annotations

import builtins
import json

from fastapi.testclient import TestClient
from PIL import Image

from backend.app.adapters import MODEL_FILES, ModelManager, gguf_profile, runtime_options
from backend.app.api import create_app
from backend.app.core import Settings


def test_model_profiles_validate_and_preserve_legacy_fallback(tmp_path):
    settings = Settings(tmp_path)
    with TestClient(create_app(settings)) as client:
        headers = {"X-Review-Token": settings.token}
        valid = {"qwen": {"gpu_layers": 999, "flash_attention": "on"},
                 "qinsight": {"gpu_layers": 26, "flash_attention": "on"}}
        response = client.patch("/api/settings", headers=headers, json={"gguf_model_profiles": valid})
        assert response.status_code == 200
        assert client.get("/api/settings").json()["gguf_model_profiles"] == valid
        before = (settings.runtime / "settings.json").read_bytes()
        for invalid in [None, [], {"wrong-model": {}}, {"qwen": {"gpu_layers": True}},
                        {"qwen": {"gpu_layers": 1.5}}, {"qwen": {"gpu_layers": 1000}},
                        {"qwen": {"flash_attention": []}}, {"qwen": {"download": True}}]:
            assert client.patch("/api/settings", headers=headers,
                json={"gguf_model_profiles": invalid}).status_code == 422
            assert (settings.runtime / "settings.json").read_bytes() == before
        for invalid_seconds in [-1, 301, True, 1.5]:
            assert client.patch("/api/settings", headers=headers,
                json={"gguf_idle_seconds": invalid_seconds}).status_code == 422
        client.patch("/api/settings", headers=headers, json={"gguf_model_profiles": {}, "gguf_gpu_layers": 12})
        options = runtime_options(settings)
        assert gguf_profile(options, "qwen")["gpu_layers"] == 12
        assert gguf_profile(options, "qinsight")["gpu_layers"] == 12


def test_only_changed_model_invalidates_its_cache_fingerprint(tmp_path):
    settings = Settings(tmp_path)
    settings.initialize()
    for model_id in ("qwen", "qinsight"):
        for relative in MODEL_FILES[model_id]:
            path = settings.models / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"test-only-weight-placeholder")
    manager = ModelManager(settings)
    before = {key: manager.fingerprint(key, {}) for key in ("qwen", "qinsight")}
    (settings.runtime / "settings.json").write_text(json.dumps({
        "gguf_model_profiles": {"qwen": {"gpu_layers": 999}}}), encoding="utf-8")
    assert before["qwen"] != manager.fingerprint("qwen", {})
    assert before["qinsight"] == manager.fingerprint("qinsight", {})


def test_external_gguf_inference_does_not_require_torch_import(tmp_path, monkeypatch):
    manager = ModelManager(Settings(tmp_path))
    monkeypatch.setattr(manager, "load", lambda *args: None)
    monkeypatch.setattr(manager, "_chat", lambda *args: {"text": "external backend", "score": None})
    import_original = builtins.__import__

    def reject_local_model_import(name, *args, **kwargs):
        if name.split(".")[0] in {"torch", "numpy"}:
            raise ImportError("GGUF must run without loading a local PyTorch/CUDA model")
        return import_original(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", reject_local_model_import)
    with Image.new("RGB", (32, 32)) as picture:
        assert manager.run("qwen", picture, "detailed_aesthetics", {})["score"] is None


def test_warm_model_expires_and_changed_config_or_weights_reload(tmp_path, monkeypatch):
    import backend.app.adapters as adapters
    from types import SimpleNamespace

    settings = Settings(tmp_path)
    settings.initialize()
    for relative in MODEL_FILES["qwen"]:
        path = settings.models / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"test-placeholder")
    config = settings.runtime / "settings.json"
    config.write_text(json.dumps({"gguf_idle_seconds": 60}), encoding="utf-8")
    clock = [0.0]
    monkeypatch.setattr(adapters.time, "monotonic", lambda: clock[0])

    class Probe(ModelManager):
        def close(self):
            self.key = self.process = self.model = self.idle_deadline = None

        def fingerprint(self, model_id, params):
            return {"test_double": True}

        def _load_gguf(self, model_id, options):
            self.process = SimpleNamespace(poll=lambda: None)
            self.model = "test-only"

    manager = Probe(settings)
    manager.load("qwen", {})
    manager.release_after_job()
    assert manager.idle_deadline == 60
    clock[0] = 20
    manager.release_after_job()  # A report/cache-only job must not extend the timer.
    assert manager.idle_deadline == 60
    manager.load("qwen", {})
    assert manager.load_count == 1 and manager.idle_deadline is None
    config.write_text(json.dumps({"gguf_idle_seconds": 60,
        "gguf_model_profiles": {"qwen": {"gpu_layers": 999}}}), encoding="utf-8")
    manager.load("qwen", {})
    assert manager.load_count == 2
    (settings.models / MODEL_FILES["qwen"][0]).write_bytes(b"replacement-checkpoint")
    manager.load("qwen", {})
    assert manager.load_count == 3
    manager.release_after_job()
    clock[0] = 79
    manager.release_idle()
    assert manager.key is not None
    clock[0] = 80
    manager.release_idle()
    assert manager.key is None
    manager.load("qwen", {})
    manager.release_after_job()
    config.write_text(json.dumps({"gguf_idle_seconds": 0}), encoding="utf-8")
    manager.release_idle()
    assert manager.key is None
