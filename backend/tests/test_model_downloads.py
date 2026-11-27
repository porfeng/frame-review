from io import BytesIO
from threading import Event
import time

from fastapi.testclient import TestClient

from backend.app.api import create_app
from backend.app.core import Settings
from backend.app import model_downloads
from tools import download_models


def test_download_cancellation_prevents_concurrent_restart_and_resumes_partial(tmp_path, monkeypatch):
    filename = "fixture/weights.bin"
    model_id = "topiq_nr"
    mock_catalog = {model_id: {"label": "fixture", "size_hint": "6 B", "files": {
        filename: ("{hf}/fixture", 6),
    }}}
    monkeypatch.setattr(model_downloads, "MODEL_DOWNLOAD_MANIFEST", mock_catalog)
    waiting_for_eof, release_eof = Event(), Event()
    requests = []

    class Response(BytesIO):
        def __init__(self, data, status, paused=False):
            super().__init__(data)
            self.status = status
            self.headers = {"Content-Length": str(len(data))}
            self.paused = paused

        def read(self, size=-1):
            data = super().read(min(size, 3))
            if self.paused and self.tell() == 6:
                waiting_for_eof.set()
                assert release_eof.wait(5)
            return data

    def open_fixture(request, **kwargs):
        range_value = request.get_header("Range")
        requests.append(range_value)
        return Response(b"def" if range_value else b"abcdef", 206 if range_value else 200,
                        paused=len(requests) == 1)

    def wait_status(client, expected):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            status = client.get("/api/models/downloads").json()["downloads"][model_id]["status"]
            if status == expected:
                return
            time.sleep(0.025)
        raise AssertionError(f"Expected download status {expected}, got {status}")

    monkeypatch.setattr(model_downloads.urllib.request, "urlopen", open_fixture)
    settings = Settings(tmp_path)
    app = create_app(settings)
    with TestClient(app) as client:
        headers = {"X-Review-Token": settings.token}

        def start():
            response = client.post("/api/models/download", headers=headers, json={"model_id": model_id})
            response.raise_for_status()
            return response.json()

        assert client.get("/api/models/downloads").json()["catalog"][model_id]["file_count"] == 1
        assert start()["status"] == "downloading"
        try:
            assert waiting_for_eof.wait(5)
            response = client.post(f"/api/models/download/{model_id}/cancel", headers=headers)
            assert response.json()["status"] == "cancelling"
            assert start()["status"] == "cancelling"
            assert requests == [None]
        finally:
            release_eof.set()
        wait_status(client, "cancelled")
        path = settings.models / filename
        assert not path.exists()
        assert path.with_suffix(".bin.part").read_bytes() == b"abc"
        start()
        wait_status(client, "completed")
        assert requests == [None, "bytes=3-"]
        assert path.read_bytes() == b"abcdef"


def test_installer_preview_keeps_existing_model_ids_and_does_not_download(tmp_path, monkeypatch, capsys):
    def unexpected_transfer(*args, **kwargs):
        raise AssertionError("A dry run must not fetch a model")

    directory = tmp_path / "models"
    monkeypatch.setattr(download_models, "MODELS_DIR", directory)
    monkeypatch.setattr(download_models, "download_model_file", unexpected_transfer)
    assert download_models.main(["--preset", "quick", "--hf-endpoint", "https://example.invalid", "--dry-run"]) == 0
    output = capsys.readouterr().out
    assert "topiq_nr, qrealign_mini" in output
    assert "https://example.invalid/q-future/Q-ReAlign-Mini-0.8B/resolve/main/model.safetensors" in output
    assert not directory.exists()
