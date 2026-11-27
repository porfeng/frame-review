import io
from pathlib import Path

import httpx
import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import func, select

from backend.app.api import create_app
from backend.app.core import Settings, digest_file
from backend.app.db import Asset, Crop, Database
from backend.app.images import decode, import_image
from tools.agent_review_bundle import make_bundle


@pytest.fixture
def env(tmp_path):
    settings = Settings(tmp_path / "project")
    db = Database(settings)
    path = tmp_path / "source.png"
    data = np.random.default_rng(7).integers(0, 256, (1300, 2000, 3), dtype=np.uint8)
    with Image.fromarray(data) as image:
        image.save(path)
    key = import_image(path, db, settings)["id"]
    with TestClient(create_app(settings)) as client:
        yield settings, db, path, key, client
    db.engine.dispose()


def test_region_is_exact_source_pixels_and_never_creates_crop_or_asset(env):
    settings, db, path, key, client = env
    before = digest_file(path)
    response = client.get(f"/api/assets/{key}/region?x=1400&y=700&width=400&height=350")
    assert response.status_code == 200 and response.headers["X-Review-Region-Scale"] == "1"
    assert response.headers["X-Review-Region-Box"] == "1400,700,400,350"
    expected, _ = decode(path, settings)
    try:
        with Image.open(io.BytesIO(response.content)) as actual:
            assert actual.size == (400, 350)
            assert actual.tobytes() == expected.crop((1400, 700, 1800, 1050)).tobytes()
    finally:
        expected.close()
    with db.session() as session:
        assert session.scalar(select(func.count()).select_from(Asset)) == 1
        assert session.scalar(select(func.count()).select_from(Crop)) == 0
    assert digest_file(path) == before
    for query in ["x=-1&y=0&width=50&height=50", "x=1900&y=0&width=400&height=50",
                  "x=0&y=0&width=2049&height=1", "x=0&y=0&width=0&height=1"]:
        assert client.get(f"/api/assets/{key}/region?{query}").status_code == 422
    path.write_bytes(b"changed source")
    assert client.get(f"/api/assets/{key}/region?x=0&y=0&width=50&height=50").status_code == 422


@pytest.mark.parametrize("kind", ["exif", "tiff16"])
def test_region_uses_the_same_oriented_rgb_decode_as_whole_view(env, kind):
    settings, db, path, _, client = env
    if kind == "exif":
        source = path.with_suffix(".jpg")
        with Image.open(path) as im:
            exif = Image.Exif()
            exif[274] = 6
            im.save(source, exif=exif)
    else:
        import tifffile
        source = path.with_suffix(".tif")
        tifffile.imwrite(source, np.arange(100*120*3, dtype=np.uint16).reshape(100, 120, 3), photometric="rgb")
    key = import_image(source, db, settings)["id"]
    response = client.get(f"/api/assets/{key}/region?x=5&y=7&width=50&height=60")
    assert response.status_code == 200
    expected, _ = decode(source, settings)
    try:
        with Image.open(io.BytesIO(response.content)) as actual:
            assert actual.tobytes() == expected.crop((5, 7, 55, 67)).tobytes()
    finally:
        expected.close()


def bundle_client(client):
    def handle(request):
        assert request.method == "GET"
        response = client.get(request.url.raw_path.decode())
        return httpx.Response(response.status_code, content=response.content, headers=response.headers)
    return httpx.Client(base_url="http://127.0.0.1:8765", transport=httpx.MockTransport(handle))


def test_bundle_follows_request_policy_and_records_native_regions(env):
    settings, _, _, key, client = env
    request = client.post("/api/review-requests", headers={"X-Review-Token": settings.token}, json={"image_ids": [key]}).json()
    out = settings.root / "outputs" / "bundle"
    with bundle_client(client) as http:
        manifest = make_bundle(http, settings.root, request["id"], [key], out,
            regions=[{"image_id": key, "x": 1400, "y": 700, "width": 400, "height": 350}])
    item = manifest["items"][0]
    assert manifest["requested_max_edge"] == 1536 and item["preview_size"] == [1536, 998]
    assert item["view_size"] == [2000, 1300] and not item["saw_images"]
    region = item["regions"][0]
    assert region["pixel_scale"] == 1 and region["source_box_xywh"] == [1400, 700, 400, 350]
    assert region["size"] == [400, 350] and not region["saw_images"]
    assert Path(region["path"]).is_file()
    with bundle_client(client) as http, pytest.raises(ValueError, match="策略"):
        make_bundle(http, settings.root, request["id"], [key], settings.root / "outputs" / "too-small", max_edge=1024)


def test_no_adaptive_regions_when_user_disabled_details(env):
    settings, _, _, key, client = env
    request = client.post("/api/review-requests", headers={"X-Review-Token": settings.token},
        json={"image_ids": [key], "preview_mode": "quick", "adaptive_details": False}).json()
    out = settings.root / "outputs" / "disallowed"
    with bundle_client(client) as http, pytest.raises(ValueError, match="策略"):
        make_bundle(http, settings.root, request["id"], [key], out,
            regions=[{"image_id": key, "x": 0, "y": 0, "width": 100, "height": 100}])
    assert not out.exists()
