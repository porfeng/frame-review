from __future__ import annotations

import math
from pathlib import Path

import numpy as np
from PIL import Image
from sqlalchemy import func, select

from .core import stable_hash
from .db import Asset, InputPreparation, now, row_dict
from .images import decode, safe_asset_path, save_working_image

VERSION = "input-standardization-v1"
FULL_REGION = [0., 0., 1., 1.]
KINDS = {"photo", "contact_sheet", "reference"}


def default_kind(name):
    compact = Path(name).stem.casefold().replace("_", "").replace("-", "").replace(" ", "")
    return "contact_sheet" if "contactsheet" in compact or "联系表" in compact else "photo"


def ensure_profile(session, asset):
    profile = session.get(InputPreparation, asset.id)
    if profile is None:
        kind = default_kind(asset.name)
        profile = InputPreparation(asset_id=asset.id, content_kind=kind,
            scan_mode=asset.format.lower() in {"tif", "tiff"} and "48bit" in asset.name.casefold(),
            rotation=0, region=list(FULL_REGION), confirmed=False, revision=1,
            manual_overrides={}, suggestions={"classification": "文件名提示，允许修改"} if kind != "photo" else {})
        session.add(profile)
        session.flush()
    return profile


def populate_profiles(db, session=None):
    if session is None:
        with db.session() as owned:
            populate_profiles(db, owned)
        return
    rows = session.scalars(select(Asset).where(Asset.parent_id.is_(None),
        ~Asset.id.in_(select(InputPreparation.asset_id))).execution_options(yield_per=200))
    for asset in rows:
        ensure_profile(session, asset)


def source_asset(session, asset_id):
    asset = session.get(Asset, asset_id)
    if not asset:
        raise ValueError("图片不存在")
    if asset.metadata_json.get("rendition_kind") == "standardized":
        asset = session.get(Asset, asset.parent_id)
    if asset is None or asset.parent_id:
        raise ValueError("输入整理需选择源文件或标准化副本；裁剪候选请先返回父图")
    return asset


def version_family(session, source):
    stem = Path(source.name).stem.casefold()
    folder = source.metadata_json.get("import_collection") or str(Path(source.path).parent).casefold()
    names = [stem + suffix for suffix in (".jpg", ".jpeg", ".png", ".tif", ".tiff")]
    candidates = session.scalars(select(Asset).where(Asset.parent_id.is_(None), func.lower(Asset.name).in_(names)))
    members = [asset for asset in candidates if (
        asset.metadata_json.get("import_collection") or str(Path(asset.path).parent).casefold()) == folder]
    return "family_" + stable_hash([folder, stem])[:16], sorted(members, key=lambda asset: asset.name)


def signature(asset, profile):
    return stable_hash({"source_sha256": asset.sha256, "rotation_clockwise": profile.rotation,
        "region_after_rotation": profile.region, "version": VERSION, "rgb": "8bit-sRGB",
        "decision": profile.suggestions.get("automation", {"status": "manual", "issues": []})})


def profile_state(session, asset, profile):
    if profile.content_kind != "photo":
        return "reference"
    if not profile.confirmed:
        return "needs_confirmation"
    child = session.get(Asset, profile.normalized_asset_id) if profile.normalized_asset_id else None
    if child and profile.rendered_signature == signature(asset, profile) and Path(child.path).is_file():
        return "ready"
    return "needs_render"


def preparation_info(session, asset_id):
    asset = source_asset(session, asset_id)
    profile = ensure_profile(session, asset)
    family_id, siblings = version_family(session, asset)
    width, height = (asset.height, asset.width) if profile.rotation in (90, 270) else (asset.width, asset.height)
    return {"source": row_dict(asset), "profile": row_dict(profile), "state": profile_state(session, asset, profile),
        "rotated_width": width, "rotated_height": height, "family_id": family_id,
        "versions": [{"id": member.id, "name": member.name, "format": member.format,
            "normalized_asset_id": (session.get(InputPreparation, member.id).normalized_asset_id
                if session.get(InputPreparation, member.id) else None)} for member in siblings],
        "preview_url": f"/api/assets/{asset.id}/preparation/preview?rotation={profile.rotation}"}


def validate_region(region):
    if len(region) != 4 or not all(isinstance(v, (float, int)) and math.isfinite(v) for v in region):
        raise ValueError("有效区域需要四个有限数值")
    x1, y1, x2, y2 = map(float, region)
    if not (0 <= x1 < x2 <= 1 and 0 <= y1 < y2 <= 1) or (x2-x1)*(y2-y1) < .01:
        raise ValueError("有效区域需位于画面内，并至少保留 1% 面积")
    return [x1, y1, x2, y2]


def update_profile(db, asset_id, values):
    with db.session() as session:
        asset = source_asset(session, asset_id)
        profile = ensure_profile(session, asset)
        if values["expected_revision"] != profile.revision:
            raise ValueError("设置已被更新，请刷新后重试")
        overrides = dict(profile.manual_overrides)
        changed = False
        for key in ("rotation", "region", "content_kind", "scan_mode"):
            if key not in values:
                continue
            value = values[key]
            if key == "rotation" and (isinstance(value, bool) or value not in (0, 90, 180, 270)):
                raise ValueError("方向仅支持顺时针 0/90/180/270 度")
            if key == "region":
                value = validate_region(value)
            if key == "content_kind" and value not in KINDS:
                raise ValueError("未知资料类型")
            if key == "scan_mode" and not isinstance(value, bool):
                raise ValueError("扫描边框设置必须为布尔值")
            changed |= getattr(profile, key) != value
            setattr(profile, key, value)
            overrides[key] = True
        if changed:
            profile.normalized_asset_id, profile.rendered_signature = None, None
            profile.confirmed = False
        if "confirmed" in values:
            if not isinstance(values["confirmed"], bool):
                raise ValueError("确认状态必须为布尔值")
            profile.confirmed = values["confirmed"]
            if values["confirmed"]:
                profile.suggestions = {**profile.suggestions,
                    "automation": {"status": "manual", "issues": [], "method": "manual_confirmation"}}
        profile.manual_overrides = overrides
        profile.revision += 1
        profile.updated_at = now()
        return preparation_info(session, asset.id)


def rotate_image(image, clockwise):
    operations = {90: Image.Transpose.ROTATE_270, 180: Image.Transpose.ROTATE_180, 270: Image.Transpose.ROTATE_90}
    return image.transpose(operations[clockwise]) if clockwise else image.copy()


def preview_path(settings, asset, rotation):
    return settings.runtime / "preparation" / "previews" / f"{asset.id}_{asset.sha256[:12]}_{rotation}.jpg"


def border_suggestion(image):
    """Conservative rectangular film-frame detection; a suggestion always needs confirmation."""
    import cv2
    rgb = np.asarray(image)
    original_h, original_w = rgb.shape[:2]
    corners = np.concatenate([rgb[:8, :8].reshape(-1, 3), rgb[:8, -8:].reshape(-1, 3),
                              rgb[-8:, :8].reshape(-1, 3), rgb[-8:, -8:].reshape(-1, 3)])
    color = np.median(corners, axis=0)
    light_region = list(FULL_REGION)
    if float(color.min()) > 200 and float(np.median(np.abs(corners-color))) < 8:
        same = np.max(np.abs(rgb.astype(np.int16)-color), axis=2) < 16

        def trim(profile, start):
            limit = max(1, int(len(profile)*.24))
            values = profile[:limit] if start else profile[-limit:][::-1]
            different = np.flatnonzero(values < .985)
            return int(different[0]) if len(different) else 0
        left, right = trim(same.mean(axis=0), True), trim(same.mean(axis=0), False)
        top, bottom = trim(same.mean(axis=1), True), trim(same.mean(axis=1), False)
        if left+right+top+bottom > 6:
            light_region = [left/original_w, top/original_h,
                            (original_w-right)/original_w, (original_h-bottom)/original_h]
            rgb = rgb[top:original_h-bottom, left:original_w-right]
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    h, w = gray.shape
    mask = (gray < 48).astype(np.uint8) * 255
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
    contours, hierarchy = cv2.findContours(mask, cv2.RETR_TREE, cv2.CHAIN_APPROX_SIMPLE)
    candidates = []

    def to_source(region):
        x, y, x2, y2 = light_region
        return [x+region[0]*(x2-x), y+region[1]*(y2-y),
                x+region[2]*(x2-x), y+region[3]*(y2-y)]
    if hierarchy is not None:
        for index, contour in enumerate(contours):
            if hierarchy[0][index][3] < 0:
                continue  # use the enclosed hole, not the entire black film surround
            x, y, width, height = cv2.boundingRect(contour)
            area = cv2.contourArea(contour)
            fraction = area / (w*h)
            rectangle = area / max(1, width*height)
            if .4 < fraction < .985 and rectangle > .93 and x < w*.25 and y < h*.25 and (
                    x+width > w*.75 and y+height > h*.75):
                candidates.append((fraction*rectangle, [x/w, y/h, (x+width)/w, (y+height)/h]))
    if candidates:
        return {"region": validate_region(to_source(max(candidates, key=lambda item: item[0])[1])),
            "method": "enclosed_dark_film_frame", "reliable": True, "note": "矩形边框建议，生成前请检查主体边缘"}
    # Some scans have broken rings or an adjacent frame. Look only in the outer quarter.
    dark = gray < 48
    xp = dark[int(h*.10):int(h*.90)].mean(axis=0)
    yp = dark[:, int(w*.10):int(w*.90)].mean(axis=1)

    def band(profile, left):
        length = len(profile)
        indices = np.flatnonzero(profile[:int(length*.25)] > .88) if left else (
            np.flatnonzero(profile[int(length*.75):] > .88) + int(length*.75))
        if not len(indices):
            return None
        runs = np.split(indices, np.flatnonzero(np.diff(indices) > 1)+1)
        runs = [run for run in runs if len(run) >= 2]
        if not runs:
            return None
        chosen = max(runs, key=len)
        return (int(chosen[-1])+1) / length if left else int(chosen[0]) / length
    box = [band(xp, True), band(yp, True), band(xp, False), band(yp, False)]
    if all(value is not None for value in box):
        try:
            region = validate_region(box)
            if (region[2]-region[0])*(region[3]-region[1]) > .4:
                return {"region": to_source(region), "method": "outer_dark_bands", "reliable": False,
                    "note": "边框线推测，可能混入邻帧，需手动检查"}
        except ValueError:
            pass
    if light_region != FULL_REGION:
        return {"region": light_region, "method": "uniform_light_margin", "reliable": False,
                "note": "已找到浅色外边，黑色内框可能仍需手动调整"}
    return {"region": list(FULL_REGION), "method": "keep_full_image", "reliable": False,
            "note": "未可靠识别边框，保留整图，请手动指定有效区域"}


def orientation_suggestion(image, reference):
    import cv2
    first, second = image.copy(), reference.copy()
    first.thumbnail((1000, 1000))
    second.thumbnail((1000, 1000))
    orb = cv2.ORB_create(nfeatures=2500)
    a, da = orb.detectAndCompute(cv2.cvtColor(np.asarray(first), cv2.COLOR_RGB2GRAY), None)
    b, db = orb.detectAndCompute(cv2.cvtColor(np.asarray(second), cv2.COLOR_RGB2GRAY), None)
    if da is None or db is None:
        return None
    pairs = cv2.BFMatcher(cv2.NORM_HAMMING).knnMatch(da, db, k=2)
    good = [pair[0] for pair in pairs if len(pair) == 2 and pair[0].distance < .70*pair[1].distance]
    if len(good) < 20:
        return None
    src = np.float32([a[m.queryIdx].pt for m in good])
    dst = np.float32([b[m.trainIdx].pt for m in good])
    matrix, mask = cv2.findHomography(src, dst, cv2.RANSAC, 3)
    if matrix is None or int(mask.sum()) < 20 or float(mask.mean()) < .55:
        return None
    angle = math.degrees(math.atan2(matrix[1, 0], matrix[0, 0])) % 360
    rotation = int(round(angle / 90) * 90) % 360
    error = abs((angle-rotation+180) % 360-180)
    singular = np.linalg.svd(matrix[:2, :2], compute_uv=False)
    if error > 8 or np.linalg.det(matrix[:2, :2]) <= 0 or singular[0]/singular[-1] > 1.4:
        return None
    return {"rotation": rotation, "method": "same_name_JPG_geometric_alignment", "inliers": int(mask.sum()),
            "matches": len(good), "note": "与同名 JPG 的相对方向建议，不保证 JPG 本身方向正确"}


def inspect_input(db, settings, asset_id, reset_region=False):
    with db.session() as session:
        source = source_asset(session, asset_id)
        profile = ensure_profile(session, source)
        revision = profile.revision
        _, siblings = version_family(session, source)
    image, _ = decode(safe_asset_path(source, db), settings)
    image.thumbnail((1600, 1600), Image.Resampling.LANCZOS)
    suggestions = {}
    rotation = profile.rotation
    if profile.scan_mode and not profile.confirmed and not profile.manual_overrides.get("rotation"):
        reference = next((member for member in siblings if member.id != source.id
                          and member.format.lower() in ("jpg", "jpeg")), None)
        if reference:
            ref_image, _ = decode(safe_asset_path(reference, db), settings)
            try:
                suggestion = orientation_suggestion(image, ref_image)
            finally:
                ref_image.close()
            if suggestion:
                rotation = suggestion["rotation"]
                suggestions["orientation"] = {**suggestion, "reference_id": reference.id}
        if "orientation" not in suggestions:
            suggestions["orientation"] = {"note": "无可靠方向建议，请人工确认"}
    for angle in (0, 90, 180, 270):
        preview = rotate_image(image, angle)
        preview.save(preview_path(settings, source, angle), quality=92)
        preview.close()
    oriented = rotate_image(image, rotation)
    image.close()
    border = border_suggestion(oriented) if profile.scan_mode and profile.content_kind == "photo" else None
    oriented.close()
    if border:
        suggestions["border"] = border
    with db.session() as session:
        current = session.get(InputPreparation, source.id)
        if current.revision != revision:
            return {"asset_id": source.id, "note": "设置已更新，检测未覆盖新设置"}
        if not current.confirmed:
            current.rotation = rotation
            if border and (reset_region or not current.manual_overrides.get("region")):
                current.region = border["region"]
                if reset_region:
                    current.manual_overrides = {**current.manual_overrides, "region": False}
        current.suggestions = {**current.suggestions, **suggestions}
        current.revision += 1
        current.updated_at = now()
        return preparation_info(session, source.id)


def standardize_input(db, settings, asset_id):
    with db.session() as session:
        source = source_asset(session, asset_id)
        profile = ensure_profile(session, source)
        if profile.content_kind != "photo":
            return {"source_id": source.id, "status": "excluded", "reason": profile.content_kind}
        if not profile.confirmed:
            raise ValueError(f"请先确认方向和有效区域：{source.name}")
        revision = profile.revision
        key = signature(source, profile)
        old = session.scalar(select(Asset).where(Asset.parent_id == source.id,
            Asset.metadata_json["input_standardization"]["signature"].as_string() == key))
        family_id, _ = version_family(session, source)
    safe_asset_path(source, db)
    reused = old is not None
    if old:
        safe_asset_path(old, db)
        child_id = old.id
    else:
        image, metadata = decode(safe_asset_path(source, db), settings)
        oriented = rotate_image(image, profile.rotation)
        image.close()
        region = validate_region(profile.region)
        pixel_box = [math.floor(region[0]*oriented.width), math.floor(region[1]*oriented.height),
                     math.ceil(region[2]*oriented.width), math.ceil(region[3]*oriented.height)]
        work = oriented.crop(pixel_box)
        oriented.close()
        work.info.clear()
        from .db import new_id
        path = settings.runtime / "standardized" / f"{source.id}_{new_id('std')}.png"
        try:
            child = save_working_image(path, work, db, settings, parent_id=source.id)
        finally:
            work.close()
        child_id = child["id"]
        with db.session() as session:
            row = session.get(Asset, child_id)
            row.name = Path(source.name).stem + f" · 标准化 {source.format.upper()}.png"
            row.metadata_json = {**row.metadata_json, "rendition_kind": "standardized", "version_family_id": family_id,
                "input_standardization": {"version": VERSION, "signature": key, "source_id": source.id,
                    "source_sha256": source.sha256, "source_name": source.name,
                    "rotation_clockwise": profile.rotation, "region_after_rotation": region,
                    "pixel_box_after_rotation": pixel_box, "source_exif_orientation": metadata.get("orientation", 1),
                    "source_bit_depth": metadata.get("bit_depth", 8), "output": "8bit sRGB full-resolution working PNG",
                    "profile_revision": revision, "confirmed": True,
                    "decision": profile.suggestions.get("automation", {"status": "manual", "issues": []})}}
    with db.session() as session:
        current = session.get(InputPreparation, source.id)
        if current.revision != revision or signature(source, current) != key or not current.confirmed:
            raise ValueError("生成期间设置已改变；副本保留供追溯，但未设为当前输入，请重新生成")
        current.normalized_asset_id, current.rendered_signature = child_id, key
        current.updated_at = now()
        child = session.get(Asset, child_id)
        return {"source_id": source.id, "source_path": source.path, "source_sha256": source.sha256,
            "normalized_id": child.id, "path": child.path, "sha256": child.sha256,
            "operations": child.metadata_json["input_standardization"], "family_id": family_id,
            "status": "ready", "reused": reused,
            "warnings": child.metadata_json["input_standardization"].get("decision", {}).get("issues", [])}


def automatic_prepare_input(db, settings, asset_id, *, correct_orientation=True, trim_scan_borders=True):
    """Execute the same automatic policy for every input. No batch-specific boxes or rotations."""
    with db.session() as session:
        source = source_asset(session, asset_id)
        profile = ensure_profile(session, source)
        # Manual decisions take precedence. Re-running this node never erases them.
        if profile.confirmed and profile.suggestions.get("automation", {}).get("status") == "manual":
            return standardize_input(db, settings, source.id)
        if any(profile.manual_overrides.get(key) for key in ("rotation", "region")) and not profile.confirmed:
            raise ValueError("存在未确认的手动修改，请先保存或恢复设置，再自动整理")
    inspection = inspect_input(db, settings, source.id)
    if "profile" not in inspection:
        raise ValueError("检测期间输入设置已更新，请重试")
    with db.session() as session:
        current = session.get(InputPreparation, source.id)
        if current.revision != inspection["profile"]["revision"]:
            raise ValueError("检测期间输入设置已更新，请重试")
        if current.content_kind != "photo":
            current.suggestions = {**current.suggestions,
                "automation": {"status": "reference", "issues": [], "method": "content_classification"}}
            current.confirmed = True
            return {"source_id": source.id, "status": "excluded", "reason": current.content_kind}
        warnings = []
        orientation = current.suggestions.get("orientation", {})
        rotation = 0
        if correct_orientation and current.scan_mode:
            if orientation.get("method") == "same_name_JPG_geometric_alignment":
                rotation = orientation["rotation"]
            else:
                warnings.append("无可靠的附加方向依据，保留 EXIF 校正后的方向；需要时可复核")
        region = list(FULL_REGION)
        border = current.suggestions.get("border", {})
        # A border proposal is tied to its preview orientation.
        if trim_scan_borders and current.scan_mode:
            if rotation != current.rotation:
                with Image.open(preview_path(settings, source, rotation)) as preview:
                    border = border_suggestion(preview.convert("RGB"))
            # A uniform white surround can safely be removed even if the inner black frame is unresolved.
            if border.get("reliable") or border.get("method") == "uniform_light_margin":
                region = border["region"]
                if border.get("method") == "uniform_light_margin":
                    warnings.append("仅去除了可靠的浅色外边；黑色内框未确认，不进一步裁切")
            else:
                warnings.append("扫描边框把握不足，保留整图，不采用推测裁剪框")
        current.rotation, current.region = rotation, region
        current.confirmed = True  # Policy-accepted, not a claim of human confirmation.
        current.suggestions = {**current.suggestions, "border": border,
            "automation": {"status": "needs_review" if warnings else "ready", "issues": warnings,
                "method": "automatic_conservative_v1", "correct_orientation": correct_orientation,
                "trim_scan_borders": trim_scan_borders,
                "rotation_applied": rotation, "region_applied": region}}
        current.normalized_asset_id, current.rendered_signature = None, None
        current.revision += 1
        current.updated_at = now()
    return standardize_input(db, settings, source.id)


def resolve_review_inputs(session, asset_ids, policy="current", db=None):
    result, excluded, mappings = [], [], {}
    for key in asset_ids:
        asset = session.get(Asset, key)
        if not asset:
            raise ValueError(f"图片不存在：{key}")
        source = asset
        # Content classification follows lineage, while an actual crop is never replaced by its parent.
        seen = set()
        while source.parent_id:
            if source.id in seen:
                raise ValueError("图片来源关系循环")
            seen.add(source.id)
            source = session.get(Asset, source.parent_id)
            if not source:
                raise ValueError("来源图片不存在")
        profile = ensure_profile(session, source)
        if profile.content_kind != "photo":
            excluded.append({"id": key, "name": asset.name, "reason": profile.content_kind})
            continue
        actual = key
        if policy == "current" and (asset.parent_id is None or asset.metadata_json.get("rendition_kind") == "standardized"):
            state = profile_state(session, source, profile)
            if state == "ready":
                safe_asset_path(source, db)
                actual = profile.normalized_asset_id
            elif profile.confirmed or profile.scan_mode or profile.rotation or profile.region != FULL_REGION:
                raise ValueError(f"{source.name} 尚未生成已确认的标准化输入；请先整理输入，或明确选择原文件评测")
        mappings[key] = actual
        result.append(actual)
    return list(dict.fromkeys(result)), excluded, mappings
