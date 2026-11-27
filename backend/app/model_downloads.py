"""Explicit, user-triggered model downloader with live progress tracking.

NEVER called automatically during startup, validation, or inference.
Only runs when the user explicitly clicks a Download button in Settings
or invokes `tools/download_models.py`.
"""
from __future__ import annotations

import os
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from pathlib import Path

from .core import Settings

HF_OFFICIAL = "https://huggingface.co"
HF_MIRROR = "https://hf-mirror.com"

# Shared by the settings page and the installer CLI, keyed by backend model ID.
MODEL_DOWNLOAD_MANIFEST: dict[str, dict] = {
    "topiq_nr": {
        "label": "TOPIQ-NR KonIQ",
        "size_hint": "约 181 MB",
        "files": {
            "topiq_nr/cfanet_nr_koniq_res50-9a73138b.pth": (
                "{hf}/chaofengc/IQA-PyTorch-Weights/resolve/main/cfanet_nr_koniq_res50-9a73138b.pth",
                100_000_000,
            ),
        },
    },
    "aesthetic_predictor": {
        "label": "Aesthetic Predictor V2.5 + SigLIP",
        "size_hint": "约 3.5 GB",
        "files": {
            "aesthetic_predictor_v25/aesthetic_predictor_v2_5.pth": (
                "https://github.com/discus0434/aesthetic-predictor-v2-5/raw/refs/heads/main/models/aesthetic_predictor_v2_5.pth",
                1_000_000,
            ),
            "aesthetic_predictor_v25/siglip/config.json": (
                "{hf}/google/siglip-so400m-patch14-384/resolve/main/config.json",
                100,
            ),
            "aesthetic_predictor_v25/siglip/preprocessor_config.json": (
                "{hf}/google/siglip-so400m-patch14-384/resolve/main/preprocessor_config.json",
                50,
            ),
            "aesthetic_predictor_v25/siglip/model.safetensors": (
                "{hf}/google/siglip-so400m-patch14-384/resolve/main/model.safetensors",
                1_000_000_000,
            ),
        },
    },
    "qrealign": {
        "label": "Q-ReAlign Mini 0.8B",
        "size_hint": "约 2.2 GB",
        "files": {
            f"qrealign_mini/{name}": (
                f"{{hf}}/q-future/Q-ReAlign-Mini-0.8B/resolve/main/{name}",
                500_000_000 if name.endswith(".safetensors") else 20,
            )
            for name in (
                "config.json",
                "generation_config.json",
                "chat_template.jinja",
                "tokenizer.json",
                "tokenizer_config.json",
                "preprocessor_config.json",
                "processor_config.json",
                "model.safetensors",
            )
        },
    },
    "framelite": {
        "label": "FrameLite + Qwen3.5-0.8B 基座",
        "size_hint": "约 2.0 GB",
        "files": {
            "FrameLite/framelite.safetensors": (
                "{hf}/zlab-sjtu/FrameLite/resolve/main/framelite.safetensors",
                50_000_000,
            ),
            "FrameLite/inference_config.json": (
                "{hf}/zlab-sjtu/FrameLite/resolve/main/inference_config.json",
                20,
            ),
            **{
                f"FrameLite/base/{name}": (
                    f"{{hf}}/Qwen/Qwen3.5-0.8B/resolve/main/{name}",
                    500_000_000 if name.endswith(".safetensors") else 20,
                )
                for name in (
                    "config.json",
                    "chat_template.jinja",
                    "preprocessor_config.json",
                    "tokenizer.json",
                    "tokenizer_config.json",
                    "merges.txt",
                    "vocab.json",
                    "video_preprocessor_config.json",
                    "model.safetensors.index.json",
                    "model.safetensors-00001-of-00001.safetensors",
                )
            },
        },
    },
    "qwen": {
        "label": "Qwen3.5-4B UD-Q6_K_XL + mmproj",
        "size_hint": "约 4.8 GB",
        "files": {
            "Qwen3.5-4B/Qwen3.5-4B-UD-Q6_K_XL.gguf": (
                "{hf}/unsloth/Qwen3.5-4B-GGUF/resolve/main/Qwen3.5-4B-UD-Q6_K_XL.gguf",
                1_000_000_000,
            ),
            "Qwen3.5-4B/mmproj-F16.gguf": (
                "{hf}/unsloth/Qwen3.5-4B-GGUF/resolve/main/mmproj-F16.gguf",
                100_000_000,
            ),
        },
    },
    "qinsight": {
        "label": "Q-Insight Q5_K_M + mmproj",
        "size_hint": "约 6.8 GB",
        "files": {
            "qinsight/q-insight-q5_k_m.gguf": (
                "{hf}/wcde/Q-Insight-Q5_K_M-GGUF/resolve/main/q-insight-q5_k_m.gguf",
                1_000_000_000,
            ),
            "qinsight/mmproj-BF16.gguf": (
                "{hf}/wcde/Q-Insight-Q5_K_M-GGUF/resolve/main/mmproj-BF16.gguf",
                100_000_000,
            ),
        },
    },
}


def model_file_ready(path: Path, minimum_bytes: int) -> bool:
    return path.is_file() and path.stat().st_size >= minimum_bytes


def download_model_file(
    url: str, dest: Path, minimum_bytes: int, *,
    on_progress: Callable[[int, int], None],
    cancel: threading.Event | None = None,
) -> bool:
    """Download or resume a partial file. Return false when cancelled."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_suffix(dest.suffix + ".part")
    existing = part.stat().st_size if part.is_file() else 0
    headers = {"User-Agent": "FramePhotoReview-Downloader/1.0"}
    if existing:
        headers["Range"] = f"bytes={existing}-"
    request = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            mode = "ab" if getattr(response, "status", 200) == 206 and existing else "wb"
            written = existing if mode == "ab" else 0
            length = response.headers.get("Content-Length")
            total = written + (int(length) if length and length.isdigit() else 0)
            on_progress(written, total)
            with part.open(mode) as handle:
                while cancel is None or not cancel.is_set():
                    chunk = response.read(512 * 1024)
                    if cancel is not None and cancel.is_set():
                        return False
                    if not chunk:
                        break
                    handle.write(chunk)
                    written += len(chunk)
                    on_progress(written, total)
    except urllib.error.HTTPError as error:
        if error.code != 416 or not part.is_file():
            raise RuntimeError(f"下载失败 (HTTP {error.code})：{dest.name}") from error
    if cancel is not None and cancel.is_set():
        return False
    if not model_file_ready(part, minimum_bytes):
        size = part.stat().st_size if part.is_file() else 0
        raise RuntimeError(f"文件体积异常（仅 {size} 字节）：{dest.name}，请切换镜像或检查网络")
    part.replace(dest)
    return True


class ModelDownloadManager:
    """In-memory progress tracker for explicit user-initiated model downloads."""

    def __init__(self, settings: Settings):
        self.settings = settings
        self._lock = threading.Lock()
        self._states: dict[str, dict] = {}
        self._cancel_events: dict[str, threading.Event] = {}

    def catalog(self) -> dict[str, dict]:
        return {
            mid: {"model_id": mid, "label": spec["label"], "size_hint": spec["size_hint"], "file_count": len(spec["files"])}
            for mid, spec in MODEL_DOWNLOAD_MANIFEST.items()
        }

    def snapshot(self) -> dict[str, dict]:
        with self._lock:
            return {k: dict(v) for k, v in self._states.items()}

    def start(self, model_id: str, *, mirror: bool = True) -> dict:
        if model_id not in MODEL_DOWNLOAD_MANIFEST:
            raise ValueError(f"不支持网页直接下载模型：{model_id}")
        spec = MODEL_DOWNLOAD_MANIFEST[model_id]
        with self._lock:
            current = self._states.get(model_id)
            if current and current["status"] in {"downloading", "cancelling"}:
                return dict(current)
            cancel_ev = threading.Event()
            self._cancel_events[model_id] = cancel_ev
            state = {
                "model_id": model_id,
                "label": spec["label"],
                "size_hint": spec["size_hint"],
                "status": "downloading",
                "mirror": mirror,
                "file_index": 0,
                "file_total": len(spec["files"]),
                "current_file": "",
                "downloaded_bytes": 0,
                "total_bytes": 0,
                "percent": 0,
                "error": "",
                "updated_at": time.time(),
            }
            self._states[model_id] = state
        thread = threading.Thread(
            target=self._run_download,
            args=(model_id, mirror, cancel_ev),
            daemon=True,
        )
        thread.start()
        return dict(state)

    def cancel(self, model_id: str) -> dict:
        with self._lock:
            ev = self._cancel_events.get(model_id)
            if ev:
                ev.set()
            state = self._states.get(model_id)
            if not state:
                return {"model_id": model_id, "status": "idle"}
            if state["status"] == "downloading":
                state["status"] = "cancelling"
                state["updated_at"] = time.time()
            return dict(state)

    def _update(self, model_id: str, **patch):
        with self._lock:
            if model_id in self._states:
                self._states[model_id].update(patch, updated_at=time.time())

    def _run_download(self, model_id: str, mirror: bool, cancel_ev: threading.Event):
        spec = MODEL_DOWNLOAD_MANIFEST[model_id]
        hf_base = (os.environ.get("HF_ENDPOINT") or (HF_MIRROR if mirror else HF_OFFICIAL)).rstrip("/")
        files = list(spec["files"].items())
        try:
            for idx, (rel, (tpl, min_bytes)) in enumerate(files, start=1):
                if cancel_ev.is_set():
                    self._update(model_id, status="cancelled", error="")
                    return
                dest = self.settings.models / rel
                self._update(
                    model_id,
                    file_index=idx,
                    file_total=len(files),
                    current_file=rel,
                    downloaded_bytes=0,
                    total_bytes=0,
                )
                if model_file_ready(dest, min_bytes):
                    self._update(model_id, percent=int(idx * 100 / len(files)))
                    continue

                def update_progress(written: int, total: int):
                    file_percent = (written / total) if total else 0
                    percent = int((idx - 1 + file_percent) * 100 / len(files))
                    self._update(model_id, downloaded_bytes=written, total_bytes=total, percent=min(99, percent))

                if not download_model_file(tpl.format(hf=hf_base), dest, min_bytes,
                                           on_progress=update_progress, cancel=cancel_ev):
                    self._update(model_id, status="cancelled", error="")
                    return
                self._update(model_id, percent=int(idx * 100 / len(files)))
            self._update(model_id, status="completed", percent=100, error="")
        except Exception as exc:
            self._update(model_id, status="failed", error=str(exc))
