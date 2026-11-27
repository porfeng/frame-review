from __future__ import annotations

import base64
import io
from pathlib import Path

import httpx
import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageCms

from backend.app.adapters import ModelManager
from backend.app.api import create_app
from backend.app.core import Settings, digest_file
from backend.app.db import Asset, Crop, Database, Job
from backend.app.engine import Engine
from backend.app.images import decode, import_image
from backend.app.plans import NodeSpec


@pytest.mark.parametrize("kind", ["oriented_jpeg", "tiff16"])
def test_crop_renders_once_with_exact_pixels_and_reuses_existing_file(tmp_path, monkeypatch, kind):
    import backend.app.engine as engine_module
    import backend.app.images as images_module

    settings = Settings(tmp_path / "project")
    db = Database(settings)
    data = np.random.default_rng(5).integers(0, 256, (57, 83, 3), dtype=np.uint8)
    if kind == "oriented_jpeg":
        path = tmp_path / "source.jpg"
        with Image.fromarray(data) as im:
            exif = Image.Exif()
            exif[274] = 6
            im.save(path, exif=exif, icc_profile=ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes())
    else:
        import tifffile
        path = tmp_path / "source.tif"
        tifffile.imwrite(path, data.astype(np.uint16) * 257, photometric="rgb")
    original_hash = digest_file(path)
    source_id = import_image(path, db, settings)["id"]
    source, _ = decode(path, settings)
    w, h = source.size
    expected = source.crop((int(w * .1), int(h * .2), int(np.ceil(w * .9)), int(np.ceil(h * .8))))
    source.close()
    with db.session() as session:
        session.add(Job(id="job_io", name="test", plan={}, asset_ids=[source_id]))
        session.add(Crop(id="crop_io", asset_id=source_id, box=[.1, .2, .9, .8], origin="manual"))
    calls = []
    original_decode = images_module.decode

    def tracked_decode(path, settings):
        calls.append(path)
        return original_decode(path, settings)

    monkeypatch.setattr(engine_module, "decode", tracked_decode)
    monkeypatch.setattr(images_module, "decode", tracked_decode)
    engine = Engine(db, settings)
    node = NodeSpec(id="preview", type="crop_preview", inputs={"images": "input.images", "boxes": "input.boxes"})
    inputs = {"images": [source_id], "boxes": ["crop_io"]}
    try:
        result, _ = engine.render_crops("job_io", node, inputs)
        assert calls == [path.resolve()]  # No second decode of the generated full-size PNG.
        with db.session() as session:
            asset = session.get(Asset, result["renditions"][0])
        actual, metadata = original_decode(Path(asset.path), settings)
        try:
            assert actual.size == expected.size
            assert actual.tobytes() == expected.tobytes()
            assert metadata["orientation"] == 1
            assert digest_file(Path(asset.path)) == asset.sha256
        finally:
            actual.close()
        calls.clear()
        assert engine.render_crops("job_io", node, inputs)[0] == result
        assert not calls
        assert digest_file(path) == original_hash
    finally:
        expected.close()
        db.engine.dispose()


def test_16bit_mapping_matches_original_rounding_for_every_value(tmp_path):
    import tifffile
    values = np.arange(65536, dtype=np.uint16).reshape(256, 256)
    path = tmp_path / "ramp.tif"
    tifffile.imwrite(path, values, photometric="minisblack")
    image, _ = decode(path, Settings(tmp_path))
    try:
        expected = ((values.astype(np.uint32) + 128) // 257).astype(np.uint8)
        assert np.array_equal(np.asarray(image)[:, :, 0], expected)
    finally:
        image.close()


def test_rgb_view_can_resize_before_transfer_without_altering_source(tmp_path):
    settings = Settings(tmp_path / "project")
    with TestClient(create_app(settings)) as client:
        path = tmp_path / "portrait.jpg"
        with Image.new("RGB", (1200, 600), "green") as im:
            exif = Image.Exif()
            exif[274] = 6
            im.save(path, exif=exif)
        before = digest_file(path)
        db = Database(settings)
        try:
            key = import_image(path, db, settings)["id"]
            full = client.get(f"/api/assets/{key}/view")
            small = client.get(f"/api/assets/{key}/view?max_edge=512")
            with Image.open(io.BytesIO(full.content)) as full_image, Image.open(io.BytesIO(small.content)) as preview:
                assert full_image.size == (600, 1200)
                assert preview.size == (256, 512)
                assert small.headers["X-Review-Source-Width"] == "600"
                full_image.thumbnail((512, 512), Image.Resampling.LANCZOS)
                assert preview.tobytes() == full_image.tobytes()
            assert client.get(f"/api/assets/{key}/view?max_edge=100000").status_code == 422
            assert digest_file(path) == before
            path.write_bytes(b"changed source")
            assert client.get(f"/api/assets/{key}/view?max_edge=512").status_code == 422
        finally:
            db.engine.dispose()


def test_chat_transport_preserves_resized_pixels_and_parameters(tmp_path, monkeypatch):
    manager = ModelManager(Settings(tmp_path))
    manager.key = ("qinsight", "mini", "test")
    manager.model = "http://127.0.0.1:9999"
    manager._gguf_token = "test"
    with Image.fromarray(np.random.default_rng(2).integers(0, 256, (700, 1200, 3), dtype=np.uint8)) as image:
        expected = image.copy()
        expected.thumbnail((768, 768))

        def post(url, **kwargs):
            body = kwargs["json"]
            assert body["max_tokens"] == 700 and body["temperature"] == 0
            uri = body["messages"][1]["content"][1]["image_url"]["url"]
            with Image.open(io.BytesIO(base64.b64decode(uri.split(",", 1)[1]))) as actual:
                assert actual.size == expected.size and actual.tobytes() == expected.tobytes()
            return httpx.Response(200, request=httpx.Request("POST", url), json={
                "choices": [{"message": {"content": "test"}, "finish_reason": "stop"}]})

        monkeypatch.setattr(httpx, "post", post)
        result = manager._chat(image, "detailed_quality", {"max_image_side": 768})
        assert result["input_resolutions"] == [list(expected.size)]
        expected.close()
