"""Local-only AP V2.5 inference, matching the author's vision + normalized-feature head.

Architecture/weight source: https://github.com/discus0434/aesthetic-predictor-v2-5
No hub downloads or repository Python code are executed by this adapter.
"""
from __future__ import annotations

import math


class AestheticPredictor:
    def __init__(self, folder, device):
        import torch
        from torch import nn
        from transformers import SiglipImageProcessor, SiglipVisionModel

        self.device = device
        self.dtype = torch.float16 if device.startswith("cuda") else torch.float32
        self.processor = SiglipImageProcessor.from_pretrained(folder / "siglip", local_files_only=True)
        self.vision = SiglipVisionModel.from_pretrained(folder / "siglip", local_files_only=True,
            dtype=self.dtype, attn_implementation="sdpa").to(device).eval()
        dimensions = [self.vision.config.hidden_size, 1024, 128, 64, 16, 1]
        layers = []
        for index, (source, target) in enumerate(zip(dimensions, dimensions[1:])):
            layers.append(nn.Linear(source, target))
            if index < 4:
                layers.append(nn.Dropout([.5, .5, .5, .2][index]))
        self.head = nn.Sequential(*layers)
        weights = torch.load(folder / "aesthetic_predictor_v2_5.pth", map_location="cpu", weights_only=True)
        # The official checkpoint is the state_dict of AestheticPredictorV2_5Head.
        if not isinstance(weights, dict) or not weights or any(not key.startswith("scoring_head.") for key in weights):
            raise ValueError("Aesthetic Predictor V2.5 评分头格式不符，请使用官方 aesthetic_predictor_v2_5.pth")
        self.head.load_state_dict({key.removeprefix("scoring_head."): value for key, value in weights.items()}, strict=True)
        self.head = self.head.to(device=device, dtype=self.dtype).eval()

    def predict(self, image):
        import torch

        inputs = self.processor(images=image, return_tensors="pt")
        pixels = inputs.pixel_values.to(device=self.device, dtype=self.dtype)
        with torch.inference_mode():
            embeddings = self.vision(pixel_values=pixels).pooler_output
            embeddings = embeddings / embeddings.norm(dim=-1, keepdim=True)
            raw = float(self.head(embeddings).squeeze().float().cpu())
        if not math.isfinite(raw):
            raise ValueError("Aesthetic Predictor 返回非有限分数")
        return {"raw_score": raw, "score": max(0., min(100., raw * 10)), "raw_range": [1, 10],
                "higher_better": True, "score_mapping": "raw * 10, display clipped to [0,100]; not calibrated against Q-ReAlign",
                "source_resolution": list(image.size), "evaluated_resolution": [pixels.shape[-1], pixels.shape[-2]],
                "resolution_policy": "official SigLIP processor; fixed-size whole-image resize",
                "requires_review": not 1 <= raw <= 10}
