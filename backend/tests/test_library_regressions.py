import json
import subprocess

from fastapi.testclient import TestClient
from sqlalchemy import event

from backend.app.api import create_app
from backend.app.core import Settings
from backend.app.db import Asset, Assessment


def test_custom_port_allows_same_origin_and_still_requires_local_session(tmp_path):
    settings = Settings(tmp_path)
    base = "http://127.0.0.1:8877"
    with TestClient(create_app(settings), base_url=base) as client:
        path = "/api/plans/preset"
        payload = {"preset": "quality", "image_ids": ["photo"]}
        token = client.get("/api/session").json()["token"]
        headers = {"Origin": base, "X-Review-Token": token}
        client.post(path, json=payload, headers=headers).raise_for_status()
        assert client.post(path, json=payload, headers={"Origin": base}).status_code == 401
        assert client.post(path, json=payload, headers={**headers, "Origin": "http://outside.test"}).status_code == 403


def test_choose_directory_returns_path_or_cancel_and_surfaces_missing_gui(tmp_path, monkeypatch):
    settings = Settings(tmp_path)
    with TestClient(create_app(settings)) as client:
        headers = {"X-Review-Token": settings.token}
        endpoint = "/api/import/choose-directory"
        for path in (str(tmp_path / "照片"), None):
            monkeypatch.setattr(subprocess, "run", lambda *args, **kwargs:
                                subprocess.CompletedProcess(args, 0, stdout=json.dumps(path)))
            assert client.post(endpoint, headers=headers).json() == {"path": path}

        def unavailable(*args, **kwargs):
            raise subprocess.CalledProcessError(1, args)

        monkeypatch.setattr(subprocess, "run", unavailable)
        assert client.post(endpoint, headers=headers).status_code == 503


def test_photo_page_loads_scores_and_preparation_in_bounded_queries(tmp_path):
    app = create_app(Settings(tmp_path))
    db = app.state.db
    with db.session() as session:
        for counter in range(48):
            identifier = f"photo_{counter:02}"
            session.add(Asset(id=identifier, path=f"{identifier}.png", name=f"{identifier}.png",
                              sha256=identifier, width=60, height=50, format="PNG"))
        for identifier, score, timestamp in (("a_old", 90, "2025-01-01"), ("b_tie", 21, "2025-01-02"),
                                             ("c_latest", 27, "2025-01-02")):
            session.add(Assessment(id=identifier, asset_id="photo_00", task="technical_quality",
                                   model_id="topiq_nr", score=score, created_at=timestamp,
                                   cache_key=identifier, provenance={}))
    counts = []

    @event.listens_for(db.engine, "before_cursor_execute")
    def count_selects(_, __, statement, *args):
        if statement.lstrip().upper().startswith("SELECT"):
            counts.append(statement)

    with TestClient(app) as client:
        data = client.get("/api/assets", params={"limit": 48, "sort": "quality_desc"}).json()
        assert len(data["items"]) == 48
        score = data["items"][0]["scores"]["technical_quality"]
        assert score["assessment_id"] == "c_latest" and score["score"] == 27
        assert len(counts) <= 4
