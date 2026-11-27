"""Fetch a small, version-specific visual review bundle from the local app. No inference. Visual stage excludes prior results for isolated requests."""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import re
import sys
from pathlib import Path

import httpx
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
PRESETS = {"quick": 1024, "standard": 1536, "detail": 2048}


def fetch_json(client, path):
    response = client.get(path)
    response.raise_for_status()
    return response.json()


def make_bundle(client, root, job_id, image_ids, output, max_edge=None, *, preset=None, regions=None, stage="visual", claim_token=None):
    root, output = root.resolve(), output.resolve()
    if stage not in {"visual", "context"}:
        raise ValueError("stage需为visual或context")
    if not output.is_relative_to(root / "outputs") or output == root / "outputs":
        raise ValueError("看图包必须存到项目 outputs 下的独立新目录")
    if output.exists():
        raise FileExistsError("看图包需使用不存在的新目录")
    if (max_edge is not None and (type(max_edge) is not int or not 512 <= max_edge <= 2048)) or not 1 <= len(image_ids) <= 8 or len(set(image_ids)) != len(image_ids):
        raise ValueError("每包选择1–8个不重复图片ID，预览长边512–2048")
    if preset is not None and (preset not in PRESETS or max_edge is not None):
        raise ValueError("选择quick/standard/detail之一，不同时指定max-edge")
    regions = regions or []
    if len(regions) > 8:
        raise ValueError("每包最多8个局部，按需追加，不对每张强制切图")
    for region in regions:
        if set(region) != {"image_id", "x", "y", "width", "height"} or region["image_id"] not in image_ids:
            raise ValueError("局部必须属于本包真实图片，坐标使用x/y/width/height")
        if (any(type(region[k]) is not int for k in ("x", "y", "width", "height"))
                or min(region["x"], region["y"]) < 0 or not 1 <= region["width"] <= 2048 or not 1 <= region["height"] <= 2048):
            raise ValueError("局部坐标需为非负整数，宽高1–2048；不放大预览")
    if not re.fullmatch(r"job_[A-Za-z0-9_]+", job_id) or any(
            not re.fullmatch(r"img_[A-Za-z0-9_]+", key) for key in image_ids):
        raise ValueError("任务与图片必须使用API返回的真实ID")
    health = fetch_json(client, "/api/health")
    if Path(health["root"]).resolve() != root:
        raise ValueError("端口上的服务不属于当前项目")
    policy_response = client.get(f"/api/review-requests/{job_id}/brief")
    if policy_response.status_code == 404:
        policy_response = client.get(f"/api/review-requests/{job_id}?include_reviews=false")
    brief = policy_response.json() if policy_response.is_success else {}
    blind = bool(brief.get("blind_review", False))
    policy = None
    if policy_response.is_success:
        policy = policy_response.json().get("preview_policy")
    elif policy_response.status_code != 404:
        policy_response.raise_for_status()
    max_edge = max_edge or (PRESETS[preset] if preset else policy["max_edge"] if policy else PRESETS["standard"])
    if policy and (max_edge < policy["max_edge"] or not policy["adaptive_details"] and (regions or max_edge > policy["max_edge"])):
        raise ValueError("看图尺寸或局部请求与本次复核策略不符，请沿用请求设置")
    if stage == "context":
        if not claim_token:
            raise ValueError("context阶段需提供本次接单凭据文件，不在命令行暴露令牌")
        session_token = fetch_json(client, "/api/session")["token"]
        response = client.post(f"/api/review-requests/{job_id}/context", headers={"X-Review-Token": session_token},
            json={"claim_token": claim_token, "image_ids": image_ids})
        response.raise_for_status()
        output.mkdir(parents=True, exist_ok=False)
        manifest = {"job_id": job_id, "phase": "cross_check", "saw_images": False, "items": response.json()["items"],
            "note": "这是前置结果核对包；封存的独立观察不可覆盖，变化需说明原因。"}
        (output / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
        return manifest
    selected, offset = {}, 0
    if blind:
        selected = {row["id"]: {"image_id": row["id"], "name": row["name"], "assessments": [], "assessments_locked": True}
            for row in brief["images"] if row["id"] in image_ids}
        page = {"batch_id": brief.get("batch_id")}
    while not blind:
        page = fetch_json(client, f"/api/agent/results?job_id={job_id}&offset={offset}&limit=20")
        for item in page["items"]:
            if item["image_id"] in image_ids:
                selected[item["image_id"]] = item
        if len(selected) == len(image_ids) or not page["has_more"]:
            break
        next_offset = page["next_offset"]
        if next_offset <= offset:
            raise ValueError("结果分页未前进，请读取任务详情核查")
        offset = next_offset
    if set(selected) != set(image_ids):
        raise ValueError("图片ID不在该任务结果范围内；先选择包含所需版本的任务")
    output.mkdir(parents=True, exist_ok=False)
    manifest = {"job_id": job_id, "batch_id": page.get("batch_id"), "saw_images": False,
        "requested_max_edge": max_edge, "request_preview_policy": policy, "phase": "independent_viewing" if blind else "context_visible",
        "blind_review": blind,
        "note": "仅下载预览不代表Agent已看图；使用视觉工具打开后才能逐图声明。", "items": []}
    for key in image_ids:
        if blind:
            neutral = next(row for row in brief["images"] if row["id"] == key)
            detail = {"path": None, "parent_id": neutral["parent_id"], "sha256": neutral["sha256"],
                "assessments": [], "assessment_scope": "job"}
        else:
            detail = fetch_json(client, f"/api/assets/{key}?job_id={job_id}")
        allowed = {row["id"] for row in selected[key]["assessments"]}
        if detail.get("assessment_scope") != "job":
            # Safe fallback for an old service that ignores the new query parameter.
            detail["assessments"] = [row for row in detail.get("assessments", []) if row["id"] in allowed]
            detail["crops"] = []
        detail["assessment_scope"] = "This job's batch/frozen assessment IDs only; no photo history"
        response = client.get(f"/api/assets/{key}/view?max_edge={max_edge}")
        response.raise_for_status()
        with Image.open(io.BytesIO(response.content)) as image:
            view_size = [int(response.headers.get("X-Review-Source-Width", image.width)),
                         int(response.headers.get("X-Review-Source-Height", image.height))]
            image.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
            preview = output / f"{key}.png"
            image.info.clear()
            image.save(preview, format="PNG", compress_level=2)
            preview_size = list(image.size)
        item = {**selected[key], "path": detail["path"], "parent_id": detail["parent_id"],
            "source_sha256_from_database": detail["sha256"], "view_size": view_size,
            "preview_size": preview_size, "preview_path": str(preview),
            "preview_sha256": hashlib.sha256(preview.read_bytes()).hexdigest(), "saw_images": False,
            "view_kind": "whole_frame", "regions": []}
        for index, region in enumerate(r for r in regions if r["image_id"] == key):
            query = "&".join(f"{k}={region[k]}" for k in ("x", "y", "width", "height"))
            response = client.get(f"/api/assets/{key}/region?{query}")
            response.raise_for_status()
            if response.headers.get("X-Review-View-Kind") != "source-region" or response.headers.get("X-Review-Region-Scale") != "1":
                raise ValueError("服务未确认原尺寸局部，不能把缩略图放大当细节")
            with Image.open(io.BytesIO(response.content)) as region_image:
                if region_image.size != (region["width"], region["height"]):
                    raise ValueError("局部实际尺寸与请求不同，不声明为1:1像素")
                region_path = output / f"{key}.region-{index+1}.png"
                region_image.save(region_path, format="PNG", compress_level=2)
            item["regions"].append({**region, "view_kind": "source_region", "pixel_scale": 1,
                "source_box_xywh": [region[k] for k in ("x", "y", "width", "height")],
                "size": [region["width"], region["height"]], "path": str(region_path),
                "sha256": hashlib.sha256(region_path.read_bytes()).hexdigest(), "saw_images": False,
                "coordinate_space": "decoded full-resolution RGB after EXIF orientation; not a composition crop"})
        manifest["items"].append(item)
        if not blind:
            (output / f"{key}.assessments.json").write_text(json.dumps(detail, ensure_ascii=False, indent=2), encoding="utf-8")
    (output / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--job", required=True)
    parser.add_argument("--ids", nargs="+", required=True)
    parser.add_argument("--out", type=Path, required=True)
    size = parser.add_mutually_exclusive_group()
    size.add_argument("--max-edge", type=int)
    size.add_argument("--preset", choices=list(PRESETS))
    parser.add_argument("--region", action="append", default=[], metavar="IMAGE_ID:X,Y,WIDTH,HEIGHT",
                        help="从原文件解码后提取1:1局部，可重复，需同时有该图整图预览")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--stage", choices=["visual", "context"], default="visual")
    parser.add_argument("--claim-file", type=Path, help="context阶段从本地JSON文件读取claim_token；不输出令牌")
    args = parser.parse_args()
    regions = []
    for value in args.region:
        try:
            key, coordinates = value.split(":", 1)
            x, y, width, height = map(int, coordinates.split(","))
            regions.append({"image_id": key, "x": x, "y": y, "width": width, "height": height})
        except ValueError:
            parser.error("region格式为真实图片ID:X,Y,WIDTH,HEIGHT")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    with httpx.Client(base_url=f"http://127.0.0.1:{args.port}", trust_env=False, timeout=120) as client:
        claim_token = None
        if args.claim_file:
            claim_token = json.loads(args.claim_file.read_text(encoding="utf-8-sig"))["claim_token"]
        manifest = make_bundle(client, ROOT, args.job, args.ids, args.out, args.max_edge, preset=args.preset, regions=regions,
                               stage=args.stage, claim_token=claim_token)
    print(json.dumps({"manifest": str(args.out.resolve() / "manifest.json"),
        "images": len(manifest["items"]), "saw_images": False}, ensure_ascii=False))


if __name__ == "__main__":
    main()
