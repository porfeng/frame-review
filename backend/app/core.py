from __future__ import annotations

import hashlib
import json
import os
import secrets
from dataclasses import dataclass
from pathlib import Path


@dataclass
class Settings:
    root: Path
    max_pixels: int = 60_000_000
    max_upload_bytes: int = 100 * 1024 * 1024

    @classmethod
    def load(cls) -> "Settings":
        root = Path(os.environ.get("PHOTO_REVIEW_ROOT", Path(__file__).resolve().parents[2]))
        return cls(root.resolve())

    @property
    def runtime(self) -> Path:
        return self.root / "runtime"

    @property
    def models(self) -> Path:
        return self.runtime / "models"

    def initialize(self) -> None:
        for name in ("db", "cache", "cache/tmp", "thumbnails", "uploads", "crops", "logs", "runs",
                     "preparation/previews", "standardized"):
            (self.runtime / name).mkdir(parents=True, exist_ok=True)
        for key in ("HF_HOME", "TORCH_HOME", "TMPDIR"):
            os.environ[key] = str(self.runtime / "cache" / ("tmp" if key == "TMPDIR" else key.lower()))
        os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")
        token_path = self.runtime / "session.token"
        if not token_path.exists():
            try:
                with token_path.open("x", encoding="utf-8") as handle:
                    handle.write(secrets.token_urlsafe(32))
            except FileExistsError:
                pass

    @property
    def token(self) -> str:
        return (self.runtime / "session.token").read_text(encoding="utf-8").strip()


def digest_file(path: Path) -> str:
    value = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(4 * 1024 * 1024), b""):
            value.update(chunk)
    return value.hexdigest()


def stable_hash(value: object) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def is_within(path: Path, parent: Path) -> bool:
    return path.resolve().is_relative_to(parent.resolve())


def export_destination(raw: str, settings: Settings, source_paths: list[Path]) -> Path:
    if not raw:
        raise ValueError("请指定导出目录")
    target = Path(raw).expanduser()
    if not target.is_absolute():
        target = settings.root / target
    target = target.resolve()
    if target.exists() and not target.is_dir():
        raise ValueError(f"导出目标路径是已存在的文件，请选择文件夹：{raw}")
    if target == Path(target.anchor) or is_within(target, settings.runtime):
        raise ValueError("不能将磁盘根目录或运行/模型目录作为导出目标")
    if is_within(target, settings.root) and not is_within(target, settings.root / "outputs"):
        raise ValueError("项目内导出请使用 outputs 目录")
    for source in source_paths:
        if target == source.resolve() or is_within(target, source.parent):
            raise ValueError("请使用独立于原图目录的新导出目录，避免覆盖或再次扫描")
    return target

