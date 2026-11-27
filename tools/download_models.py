"""Explicit, opt-in model weight downloader for Frame Photo Review.

Never invoked automatically by the web app or worker. Run manually by the user
or by an Agent during initial deployment:

  python tools/download_models.py --list
  python tools/download_models.py --preset quick --mirror
  python tools/download_models.py --models topiq_nr aesthetic_predictor --mirror
"""
from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODELS_DIR = ROOT / "runtime" / "models"

sys.path.insert(0, str(ROOT))
from backend.app.model_downloads import (
    HF_MIRROR,
    HF_OFFICIAL,
    MODEL_DOWNLOAD_MANIFEST,
    download_model_file,
    model_file_ready,
)

# Keep the established CLI IDs and preset membership.
MANIFEST = {
    key: MODEL_DOWNLOAD_MANIFEST["qrealign" if key == "qrealign_mini" else key]
    for key in ("topiq_nr", "aesthetic_predictor", "qrealign_mini", "qwen", "framelite")
}

PRESETS = {
    "quick": ["topiq_nr", "qrealign_mini"],
    "dual": ["topiq_nr", "qrealign_mini", "aesthetic_predictor"],
    "full": ["topiq_nr", "qrealign_mini", "aesthetic_predictor", "framelite", "qwen"],
}


def check_status() -> None:
    print(f"模型目录：{MODELS_DIR}\n")
    for key, spec in MANIFEST.items():
        total = len(spec["files"])
        ready = sum(
            1
            for rel, (_, min_b) in spec["files"].items()
            if model_file_ready(MODELS_DIR / rel, min_b)
        )
        mark = "OK" if ready == total else f"缺 {total - ready}/{total}"
        print(f"  [{mark:^8}] {key:20s} - {spec['label']}（{spec['size_hint']}）")


def download_file(url: str, dest: Path, min_bytes: int, dry_run: bool = False) -> None:
    if model_file_ready(dest, min_bytes):
        print(f"  [跳过] 已就绪：{dest.relative_to(MODELS_DIR)}")
        return
    if dry_run:
        print(f"  [预览] {dest.relative_to(MODELS_DIR)} <- {url}")
        return
    relative = dest.relative_to(MODELS_DIR)
    print(f"  [下载] {relative}")
    last_percent = -1

    def print_progress(written: int, total: int):
        nonlocal last_percent
        if not total:
            return
        percent = written * 100 // total
        if percent >= last_percent + 10 or percent == 100:
            last_percent = percent
            mib = 1024 * 1024
            print(f"         {percent:3d}% ({written / mib:.1f} / {total / mib:.1f} MB)", flush=True)

    download_model_file(url, dest, min_bytes, on_progress=print_progress)
    print(f"  [完成] {relative}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Frame 图片评审 · 显式可选模型下载器")
    parser.add_argument("--list", action="store_true", help="查看所有模型本地就绪状态")
    parser.add_argument("--preset", choices=sorted(PRESETS.keys()), help="按预设档位下载：quick / dual / full")
    parser.add_argument("--models", nargs="+", choices=sorted(MANIFEST.keys()), help="指定要下载的单个或多个模型")
    parser.add_argument("--mirror", action="store_true", help="使用 hf-mirror.com 镜像（国内网络推荐）")
    parser.add_argument("--hf-endpoint", default="", help="自定义 HuggingFace 域名（覆盖 HF_ENDPOINT）")
    parser.add_argument("--dry-run", action="store_true", help="仅打印将下载的文件与地址，不实际下载")
    args = parser.parse_args(argv)

    if args.list or (not args.preset and not args.models):
        check_status()
        if not args.list:
            print("\n用法示例：")
            print("  python tools/download_models.py --preset quick --mirror")
            print("  python tools/download_models.py --preset dual --mirror")
            print("  python tools/download_models.py --models topiq_nr aesthetic_predictor --mirror")
        return 0

    hf_base = (args.hf_endpoint or os.environ.get("HF_ENDPOINT") or (HF_MIRROR if args.mirror else HF_OFFICIAL)).rstrip("/")
    targets: list[str] = []
    if args.preset:
        targets.extend(PRESETS[args.preset])
    if args.models:
        targets.extend(args.models)
    targets = list(dict.fromkeys(targets))

    print(f"HuggingFace 源：{hf_base}")
    print(f"目标模型：{', '.join(targets)}\n")
    for key in targets:
        spec = MANIFEST[key]
        print(f"==> {spec['label']}（{spec['size_hint']}）")
        for rel, (tpl, min_b) in spec["files"].items():
            url = tpl.format(hf=hf_base)
            download_file(url, MODELS_DIR / rel, min_b, dry_run=args.dry_run)
        print()

    if not args.dry_run:
        check_status()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
