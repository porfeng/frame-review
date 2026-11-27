from __future__ import annotations

import json
import sqlite3

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw
from sqlalchemy import select

from backend.app.api import create_app
from backend.app.core import Settings, digest_file
from backend.app.db import Asset, Assessment, Database, InputPreparation, Job, new_id
from backend.app.engine import Engine
from backend.app.images import import_image
from backend.app.plans import Plan, NodeSpec, Scope, make_preset
from backend.app.preparation import (automatic_prepare_input, border_suggestion, inspect_input, preparation_info,
    standardize_input, update_profile)


@pytest.fixture
def prepared_env(tmp_path):
    settings = Settings(tmp_path / "project")
    db = Database(settings)
    source = tmp_path / "photos"
    source.mkdir()
    pixels = np.zeros((80, 120, 3), dtype=np.uint8)
    pixels[:, :60] = (255, 0, 0)
    pixels[:, 60:] = (0, 0, 255)
    Image.fromarray(pixels).save(source / "shot.tif")
    Image.fromarray(pixels).save(source / "shot.jpg", quality=95)
    Image.new("RGB", (120, 80), "white").save(source / "contactSheet.jpg")
    ids = {name: import_image(source / name, db, settings)["id"] for name in (
        "shot.tif", "shot.jpg", "contactSheet.jpg")}
    yield settings, db, source, ids
    db.engine.dispose()


def confirm(db, asset_id, **values):
    with db.session() as session:
        revision = session.get(InputPreparation, asset_id).revision
    return update_profile(db, asset_id, {"expected_revision": revision, "confirmed": True, **values})


def test_rotation_region_copy_cache_and_no_score_inheritance(prepared_env):
    settings, db, source, ids = prepared_env
    before = digest_file(source / "shot.tif")
    confirm(db, ids["shot.tif"], rotation=90, region=[0., 0., 1., .5], scan_mode=True)
    row = standardize_input(db, settings, ids["shot.tif"])
    with db.session() as session:
        asset = session.get(Asset, row["normalized_id"])
        assert (asset.width, asset.height) == (80, 60)
        assert asset.parent_id == ids["shot.tif"] and asset.metadata_json["rendition_kind"] == "standardized"
        assert not list(session.scalars(select(Assessment).where(Assessment.asset_id == asset.id)))
    with Image.open(row["path"]) as result:
        assert result.getpixel((20, 20)) == (255, 0, 0)  # CW90 maps the red left half to the top.
        assert result.mode == "RGB" and result.info.get("icc_profile")
    again = standardize_input(db, settings, ids["shot.tif"])
    assert again["reused"] and again["normalized_id"] == row["normalized_id"]
    assert digest_file(source / "shot.tif") == before


def test_revision_and_changed_settings_invalidate_current_copy(prepared_env):
    settings, db, _, ids = prepared_env
    info = confirm(db, ids["shot.tif"], rotation=0)
    old = standardize_input(db, settings, ids["shot.tif"])
    changed = update_profile(db, ids["shot.tif"], {"expected_revision": info["profile"]["revision"], "rotation": 90})
    assert not changed["profile"]["confirmed"] and changed["profile"]["normalized_asset_id"] is None
    with pytest.raises(ValueError, match="已被更新"):
        update_profile(db, ids["shot.tif"], {"expected_revision": info["profile"]["revision"], "rotation": 180})
    confirm(db, ids["shot.tif"])
    newer = standardize_input(db, settings, ids["shot.tif"])
    assert newer["normalized_id"] != old["normalized_id"]
    assert __import__("pathlib").Path(old["path"]).is_file()


def test_file_change_does_not_reuse_old_workcopy(prepared_env):
    settings, db, source, ids = prepared_env
    confirm(db, ids["shot.tif"])
    old = standardize_input(db, settings, ids["shot.tif"])
    Image.new("RGB", (120, 80), "green").save(source / "shot.tif")
    with pytest.raises(ValueError, match="已改变"):
        standardize_input(db, settings, ids["shot.tif"])
    assert __import__("pathlib").Path(old["path"]).is_file()


def test_border_detector_is_suggestion_and_keeps_blank_image():
    image = Image.new("RGB", (1000, 800), "white")
    draw = ImageDraw.Draw(image)
    draw.rectangle((70, 60, 930, 740), fill="black")
    draw.rectangle((90, 80, 910, 720), fill="#aa9988")
    box = border_suggestion(image)
    assert box["reliable"] and box["method"] == "enclosed_dark_film_frame"
    assert np.allclose(box["region"], [.09, .10, .912, .9025], atol=.01)
    assert border_suggestion(Image.new("RGB", (400, 300), "white"))["region"] == [0., 0., 1., 1.]


def test_version_linking_stays_in_source_collection_and_scan_confirmation(prepared_env, tmp_path):
    settings, db, source, ids = prepared_env
    other = tmp_path / "other"
    other.mkdir()
    Image.new("RGB", (120, 80)).save(other / "shot.jpg")
    extra = import_image(other / "shot.jpg", db, settings)
    with db.session() as session:
        info = preparation_info(session, ids["shot.tif"])
        assert {member["id"] for member in info["versions"]} == {ids["shot.tif"], ids["shot.jpg"]}
        assert extra["id"] not in [member["id"] for member in info["versions"]]
    confirm(db, ids["shot.tif"], scan_mode=True)
    before = digest_file(source / "shot.tif")
    inspect_input(db, settings, ids["shot.tif"])
    with db.session() as session:
        profile = session.get(InputPreparation, ids["shot.tif"])
        assert profile.confirmed  # Detection does not silently change confirmed geometry.
    assert digest_file(source / "shot.tif") == before


def test_api_contact_separation_input_routing_and_snapshot(prepared_env):
    settings, db, _, ids = prepared_env
    confirm(db, ids["shot.tif"], rotation=90)
    normalized = standardize_input(db, settings, ids["shot.tif"])
    with TestClient(create_app(settings)) as client:
        headers = {"X-Review-Token": settings.token}
        assert client.get("/api/assets").json()["total"] == 2
        assert client.get("/api/assets", params={"view": "references"}).json()["total"] == 1
        assert client.get("/api/assets", params={"view": "prepared"}).json()["total"] == 1
        plan = make_preset("quality", [ids["shot.tif"], ids["contactSheet.jpg"]]).model_dump()
        checked = client.post("/api/plans/validate", headers=headers, json=plan).json()
        assert checked["images"] == 1 and len(checked["excluded_inputs"]) == 1
        assert checked["input_mappings"][0]["actual_id"] == normalized["normalized_id"]
        job = client.post("/api/jobs", headers=headers, json=plan).json()
        assert job["asset_ids"] == [normalized["normalized_id"]]
        only_sheet = make_preset("quality", [ids["contactSheet.jpg"]]).model_dump()
        assert client.post("/api/jobs", headers=headers, json=only_sheet).status_code == 422
        response = client.get(f"/api/assets/{ids['shot.tif']}/preparation/preview?rotation=90")
        assert response.status_code == 200
        import io
        assert Image.open(io.BytesIO(response.content)).size == (80, 120)


def test_unconfirmed_scans_block_default_scoring_but_allow_explicit_source(prepared_env):
    settings, _, _, ids = prepared_env
    with TestClient(create_app(settings)) as client:
        headers = {"X-Review-Token": settings.token}
        client.patch(f"/api/assets/{ids['shot.tif']}/preparation", headers=headers,
            json={"expected_revision": 1, "scan_mode": True})
        plan = make_preset("quality", [ids["shot.tif"]]).model_dump()
        assert client.post("/api/plans/validate", headers=headers, json=plan).status_code == 422
        plan["scope"]["input_policy"] = "as_selected"
        assert client.post("/api/plans/validate", headers=headers, json=plan).status_code == 200


def test_cpu_standardization_node_and_manifest(prepared_env):
    settings, db, _, ids = prepared_env
    confirm(db, ids["shot.tif"])
    plan = Plan(scope=Scope(image_ids=[ids["shot.tif"], ids["contactSheet.jpg"]]), nodes=[
        NodeSpec(id="prepare", type="standardize_inputs", inputs={"images": "input.images"})])
    job = Job(id=new_id("job"), name="标准化", plan=plan.model_dump(), asset_ids=plan.scope.image_ids)
    with db.session() as session:
        session.add(job)
    Engine(db, settings).execute(job.id)
    with db.session() as session:
        row = session.get(Job, job.id)
        assert row.status == "completed" and len(row.outputs["prepare.images"]) == 1
    manifest = next((settings.root / "outputs").rglob("normalization-manifest.json"))
    rows = json.loads(manifest.read_text(encoding="utf-8"))
    assert rows[1]["status"] == "excluded" and rows[0]["operations"]["source_sha256"]


def test_schema_upgrade_preserves_existing_assets_and_makes_backup(prepared_env):
    settings, db, _, ids = prepared_env
    db.engine.dispose()
    path = settings.runtime / "db" / "review.sqlite3"
    with sqlite3.connect(str(path)) as connection:
        connection.execute("DROP TABLE input_preparations")
        connection.execute("PRAGMA user_version=1")
    upgraded = Database(settings)
    with upgraded.session() as session:
        assert session.get(Asset, ids["shot.tif"])
        assert session.get(InputPreparation, ids["contactSheet.jpg"]).content_kind == "contact_sheet"
    with upgraded.engine.connect() as connection:
        assert connection.exec_driver_sql("PRAGMA user_version").scalar() == 4
    assert list((settings.runtime / "db" / "backups").glob("before-v4-*.sqlite3"))
    upgraded.engine.dispose()


def test_auto_prepares_without_confirmation_and_conservatively_falls_back(prepared_env):
    settings, db, source, ids = prepared_env
    before = digest_file(source / "shot.tif")
    with db.session() as session:
        session.get(InputPreparation, ids["shot.tif"]).scan_mode = True
    row = automatic_prepare_input(db, settings, ids["shot.tif"])
    assert row["warnings"] and row["operations"]["region_after_rotation"] == [0., 0., 1., 1.]
    assert row["operations"]["rotation_clockwise"] == 0
    assert row["operations"]["decision"]["status"] == "needs_review"
    assert digest_file(source / "shot.tif") == before
    again = automatic_prepare_input(db, settings, ids["shot.tif"])
    assert again["reused"] and again["normalized_id"] == row["normalized_id"]
    assert automatic_prepare_input(db, settings, ids["contactSheet.jpg"])["status"] == "excluded"


def test_auto_preserves_manual_geometry_and_accepts_reliable_border(prepared_env):
    settings, db, _, ids = prepared_env
    confirmed = confirm(db, ids["shot.tif"], rotation=270, region=[.1, .1, .9, .9])
    row = automatic_prepare_input(db, settings, ids["shot.tif"])
    assert row["operations"]["rotation_clockwise"] == 270
    assert row["operations"]["region_after_rotation"] == confirmed["profile"]["region"]
    image = Image.new("RGB", (1000, 800), "white")
    draw = ImageDraw.Draw(image)
    draw.rectangle((70, 60, 930, 740), fill="black")
    draw.rectangle((90, 80, 910, 720), fill="#aa9988")
    path = settings.root / "scan.tif"
    image.save(path)
    scan = import_image(path, db, settings)
    with db.session() as session:
        session.get(InputPreparation, scan["id"]).scan_mode = True
    prepared = automatic_prepare_input(db, settings, scan["id"])
    assert prepared["operations"]["region_after_rotation"] != [0., 0., 1., 1.]
    assert any("方向" in warning for warning in prepared["warnings"])


def test_auto_preparation_can_feed_models_in_one_graph(prepared_env):
    settings, _, _, ids = prepared_env
    plan = Plan(scope=Scope(image_ids=[ids["shot.tif"]]), nodes=[
        NodeSpec(id="auto", type="auto_prepare_inputs", inputs={"images": "input.images"}),
        NodeSpec(id="quality", type="technical_quality", inputs={"images": "auto.images"})])
    with TestClient(create_app(settings)) as client:
        headers = {"X-Review-Token": settings.token}
        client.patch(f"/api/assets/{ids['shot.tif']}/preparation", headers=headers,
            json={"expected_revision": 1, "scan_mode": True})
        result = client.post("/api/plans/validate", headers=headers, json=plan.model_dump())
        assert result.status_code == 200
        assert result.json()["order"] == ["auto", "quality"]
