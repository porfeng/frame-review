from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from backend.app.adapters import MODEL_FILES, ModelManager, model_status
from backend.app.api import create_app
from backend.app.core import Settings
from backend.app.db import Database
from backend.app.images import import_image
from backend.app.plans import make_preset, validate_plan
from backend.app.usage_modes import validate_mode_plan


def test_predictor_readiness_and_plan_routing(tmp_path):
    settings = Settings(tmp_path)
    db = Database(settings)
    row = next(row for row in model_status(settings) if row["id"] == "aesthetic_predictor")
    assert row["state"] == "missing_files" and len(row["missing"]) == 4
    for relative in MODEL_FILES["aesthetic_predictor"]:
        path = settings.models / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"inventory-test-only")
    manager = ModelManager(settings)
    fingerprint = manager.fingerprint("aesthetic_predictor", {})
    assert len(fingerprint["files_sha256"]) == 4
    (settings.models / MODEL_FILES["aesthetic_predictor"][0]).write_bytes(b"changed-head")
    assert fingerprint["checkpoint_hash"] != manager.fingerprint("aesthetic_predictor", {})["checkpoint_hash"]
    plan = make_preset("crop_score", ["image"], aesthetic_model="aesthetic_predictor")
    assert "aesthetic_predictor" in validate_plan(plan)["models"]
    assert plan.nodes[-1].type == "crop_predictor_recheck" and "size" not in plan.nodes[-1].params
    validate_mode_plan({"usage_mode": "cpu"}, plan)
    with pytest.raises(ValueError, match="不允许"):
        validate_mode_plan({"usage_mode": "external"}, plan)
    plan.nodes[-1].params["size"] = "mini"
    with pytest.raises(ValueError, match="不接受"):
        validate_plan(plan)
    with TestClient(create_app(settings)) as client:
        path = tmp_path / "photo.png"
        Image.new("RGB", (100, 80), "red").save(path)
        image_id = import_image(path, db, settings)["id"]
        response = client.post("/api/plans/preset", headers={"X-Review-Token": settings.token},
            json={"preset": "both", "image_ids": [image_id], "aesthetic_model": "aesthetic_predictor"})
        assert response.status_code == 200
        plan_json = response.json()
        result = client.post("/api/plans/validate", headers={"X-Review-Token": settings.token}, json=plan_json)
        assert result.status_code == 200 and result.json()["models"] == ["topiq_nr", "aesthetic_predictor"]
        assert any(row["id"] == "aesthetic_predictor" for row in result.json()["readiness"])
    db.engine.dispose()


def test_local_inference_matches_normalized_feature_head(tmp_path, request):
    """Tiny randomly initialized SigLIP checks wiring; not a real aesthetic-quality test."""
    import torch
    from torch import nn
    from transformers import SiglipConfig, SiglipImageProcessor, SiglipModel, SiglipTextConfig, SiglipVisionConfig
    from backend.app.aesthetic_predictor import AestheticPredictor

    previous_threads = torch.get_num_threads()
    torch.set_num_threads(2)
    request.addfinalizer(lambda: torch.set_num_threads(previous_threads))
    torch.manual_seed(7)
    folder = Path(tmp_path)
    vision_config = SiglipVisionConfig(hidden_size=16, intermediate_size=32, num_hidden_layers=1,
                                     num_attention_heads=2, image_size=28, patch_size=7)
    text_config = SiglipTextConfig(hidden_size=16, intermediate_size=32, num_hidden_layers=1,
                                  num_attention_heads=2, vocab_size=32, max_position_embeddings=16)
    # Match the official base repo's complete image+text checkpoint; inference loads vision only.
    SiglipModel(SiglipConfig(vision_config=vision_config.to_dict(), text_config=text_config.to_dict())).save_pretrained(folder / "siglip")
    SiglipImageProcessor(size={"height": 28, "width": 28}).save_pretrained(folder / "siglip")
    layers = nn.Sequential(nn.Linear(16, 1024), nn.Dropout(.5), nn.Linear(1024, 128), nn.Dropout(.5),
        nn.Linear(128, 64), nn.Dropout(.5), nn.Linear(64, 16), nn.Dropout(.2), nn.Linear(16, 1))
    with torch.no_grad():
        layers[-1].bias.fill_(6.25)
    torch.save({"scoring_head." + key: value for key, value in layers.state_dict().items()}, folder / "aesthetic_predictor_v2_5.pth")
    model = AestheticPredictor(folder, "cpu")
    image = Image.new("RGB", (100, 60), "green")
    with torch.inference_mode():
        embeds = model.vision(**model.processor(images=image, return_tensors="pt")).pooler_output
        expected = float(layers.eval()(embeds / embeds.norm(dim=-1, keepdim=True)).squeeze())
    first = model.predict(image)
    assert first["raw_score"] == pytest.approx(expected, abs=1e-6)
    assert first["score"] == pytest.approx(expected * 10)
    assert first["source_resolution"] == [100, 60] and first["evaluated_resolution"] == [28, 28]
    assert not first["requires_review"] and model.predict(image)["raw_score"] == first["raw_score"]
    with torch.no_grad():
        model.head[-1].weight.zero_()
        model.head[-1].bias.fill_(11)
    assert model.predict(image)["raw_score"] == 11 and model.predict(image)["score"] == 100
    assert model.predict(image)["requires_review"]
    with torch.no_grad():
        model.head[-1].bias.fill_(float("nan"))
    with pytest.raises(ValueError, match="非有限"):
        model.predict(image)
