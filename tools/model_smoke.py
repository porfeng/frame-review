"""Offline runtime smoke test; the generated fixture is NOT an image-quality benchmark."""
from __future__ import annotations

import argparse
import json
import sys
import time
import traceback
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from backend.app.core import Settings
from backend.app.adapters import ModelManager


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("models", nargs="*", default=["topiq_nr", "qrealign", "framelite"])
    args = parser.parse_args()
    settings = Settings.load()
    settings.initialize()
    from PIL import Image, ImageDraw
    image = Image.new("RGB", (640, 448), "#c1d6dd")
    draw = ImageDraw.Draw(image)
    draw.polygon([(0, 280), (260, 80), (440, 280)], fill="#697b76")
    draw.rectangle((0, 280, 640, 448), fill="#627454")
    draw.ellipse((445, 65, 520, 140), fill="#e9d6a3")
    draw.rectangle((350, 250, 460, 365), fill="#b6a48c")
    fixture = settings.runtime / "cache" / "smoke-fixture.png"
    image.save(fixture)
    target = settings.runtime / "model-verification.json"
    results = json.loads(target.read_text(encoding="utf-8")) if target.exists() else {}
    tasks = {"topiq_nr": "technical_quality", "qrealign": "aesthetic_score", "aesthetic_predictor": "aesthetic_score",
             "framelite": "crop_proposal", "qinsight": "detailed_quality", "qwen": "detailed_aesthetics"}
    for model_id in args.models:
        manager = ModelManager(settings)
        started = time.monotonic()
        print("START", model_id, flush=True)
        try:
            import torch
            torch.cuda.reset_peak_memory_stats()
            output = manager.run(model_id, image, tasks[model_id], {"max_tokens": 180})
            result = {"success": True, "seconds": round(time.monotonic()-started, 2),
                      "peak_cuda_mib": round(torch.cuda.max_memory_allocated()/1024**2),
                      "message": "本机合成图离线推理通过；仅验证运行，未验证评分准确率。",
                      "fixture": str(fixture), "output": {k:v for k,v in output.items() if k != "prompt"},
                      "provenance": manager.provenance}
            if model_id in ("qinsight", "qwen"):
                result.pop("peak_cuda_mib", None)
                result["gpu_memory_note"] = "GGUF 在独立进程运行，torch 显存计数不包含它；此处未测峰值。"
        except Exception as error:
            traceback.print_exc()
            result = {"success": False, "seconds": round(time.monotonic()-started, 2), "message": str(error)}
        finally:
            manager.close()
        results[model_id] = result
        target.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps({model_id:result}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
