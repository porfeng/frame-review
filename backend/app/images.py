from __future__ import annotations

import io
import warnings
from pathlib import Path

import numpy as np
from PIL import Image, ImageCms, ImageOps
from sqlalchemy import select

from .core import Settings, digest_file, is_within
from .db import Asset, AssetLocation, Database, LibraryRemoval, new_id, row_dict

SUPPORTED = {".jpg", ".jpeg", ".png", ".tif", ".tiff"}
PREPROCESS_VERSION = "rgb-srgb-orientation-white-16bit-fixed-v1"
# A 64 KiB lookup avoids several full-size uint32 temporaries for 48-bit scans.
_UINT16_TO_UINT8 = ((np.arange(65536, dtype=np.uint32) + 128) // 257).astype(np.uint8)


class ImageError(ValueError):
    pass


def decode(path: Path, settings: Settings) -> tuple[Image.Image, dict]:
    if path.suffix.lower() not in SUPPORTED:
        raise ImageError("只支持 JPG、静态 PNG 和普通单页 TIFF；RAW/DNG 延期")
    Image.MAX_IMAGE_PIXELS = settings.max_pixels
    with warnings.catch_warnings():
        warnings.simplefilter("error", Image.DecompressionBombWarning)
        with Image.open(path) as source:
            if getattr(source, "n_frames", 1) != 1:
                raise ImageError("不支持多页 TIFF 或动画图片")
            if source.width * source.height > settings.max_pixels:
                raise ImageError("图片超过像素资源上限")
            metadata = {"original_mode": source.mode, "preprocess_version": PREPROCESS_VERSION,
                        "orientation": source.getexif().get(274, 1), "alpha_background": "white",
                        "color_policy": "embedded ICC to sRGB; untagged assumed sRGB"}
            if path.suffix.lower() in {".tif", ".tiff"}:
                import tifffile
                with tifffile.TiffFile(path) as tif:
                    page = tif.pages[0]
                    if len(tif.pages) != 1 or page.samplesperpixel not in (1, 3, 4):
                        raise ImageError("仅支持单页灰度/RGB/RGBA TIFF")
                    if int(page.photometric) not in (0, 1, 2):
                        raise ImageError("不支持 CMYK、CFA 或其他特殊 TIFF")
                    if page.dtype.kind != "u" or page.dtype.itemsize not in (1, 2):
                        raise ImageError("仅支持 8/16 位整数 TIFF")
                    array = page.asarray()
                    if page.planarconfig == 2 and array.ndim == 3:
                        array = np.moveaxis(array, 0, -1)
                    if int(page.photometric) == 0:
                        array = np.iinfo(array.dtype).max - array
                    metadata["bit_depth"] = array.dtype.itemsize * 8
                    if array.dtype.itemsize == 2:
                        array = _UINT16_TO_UINT8[array]
                        metadata["bit_depth_mapping"] = "uint16 full-range /257, no histogram adjustment"
                    image = Image.fromarray(array.squeeze())
                    image = _orient(image, metadata["orientation"])
            elif path.suffix.lower() == ".png" and source.mode in ("I", "I;16", "I;16B"):
                array = np.asarray(source)
                if array.min() < 0 or array.max() > 65535:
                    raise ImageError("PNG 灰度范围不支持")
                image = Image.fromarray(((array.astype(np.uint32) + 128) // 257).astype(np.uint8))
                image = _orient(image, metadata["orientation"])
                metadata.update(bit_depth=16, bit_depth_mapping="uint16 full-range /257")
            else:
                # Pillow silently truncates multi-channel 16-bit PNG: inspect IHDR before accepting it.
                if path.suffix.lower() == ".png":
                    with path.open("rb") as handle:
                        ihdr = handle.read(29)
                    if len(ihdr) >= 26 and ihdr[24] == 16 and ihdr[25] != 0:
                        raise ImageError("16 位多通道 PNG 当前需扩展读取器，不会静默降位深")
                if source.mode not in ("L", "LA", "P", "RGB", "RGBA", "CMYK", "1"):
                    raise ImageError(f"暂不支持像素模式 {source.mode}")
                image = ImageOps.exif_transpose(source).copy()
            alpha = image.convert("RGBA").getchannel("A") if (
                "A" in image.getbands() or image.mode == "P" and "transparency" in source.info) else None
            if source.info.get("icc_profile"):
                try:
                    profile = ImageCms.ImageCmsProfile(io.BytesIO(source.info["icc_profile"]))
                    if image.mode in ("P", "RGBA", "LA", "1"):
                        image = image.convert("RGB")
                    image = ImageCms.profileToProfile(image, profile, ImageCms.createProfile("sRGB"), outputMode="RGB")
                    metadata["icc_converted"] = True
                except Exception as error:
                    raise ImageError(f"ICC 色彩转换失败：{error}") from error
            else:
                image = image.convert("RGB")
            if alpha is not None:
                image.putalpha(alpha)
                image = Image.alpha_composite(Image.new("RGBA", image.size, "white"), image).convert("RGB")
            return image, metadata


def _orient(image: Image.Image, orientation: int) -> Image.Image:
    operations = {2: Image.Transpose.FLIP_LEFT_RIGHT, 3: Image.Transpose.ROTATE_180,
                  4: Image.Transpose.FLIP_TOP_BOTTOM, 5: Image.Transpose.TRANSPOSE,
                  6: Image.Transpose.ROTATE_270, 7: Image.Transpose.TRANSVERSE,
                  8: Image.Transpose.ROTATE_90}
    return image.transpose(operations[orientation]) if orientation in operations else image


def import_image(path: Path, db: Database, settings: Settings, parent_id: str | None = None,
                 display_name: str | None = None, import_collection: str | None = None) -> dict:
    path = path.resolve(strict=True)
    with db.session() as session:
        old = session.scalar(select(Asset).where(Asset.path == str(path), Asset.parent_id == parent_id).order_by(Asset.created_at.desc(), Asset.id.desc()))
    digest = digest_file(path)
    if old and old.sha256 == digest:
        with db.session() as session:
            if not session.get(AssetLocation, (digest, str(path))):
                session.add(AssetLocation(sha256=digest, path=str(path)))
            removal = session.get(LibraryRemoval, old.id)
            if removal is not None:
                session.delete(removal)
        return row_dict(old)
    image, metadata = decode(path, settings)
    if import_collection:
        metadata["import_collection"] = import_collection
    try:
        return _register_decoded(path, image, metadata, digest, db, settings,
                                 parent_id=parent_id, display_name=display_name)
    finally:
        image.close()


def _register_decoded(path, image, metadata, digest, db, settings, *, parent_id=None, display_name=None):
    """Register known decoded pixels without decoding the just-written file again."""
    asset = Asset(id=new_id("img"), path=str(path), name=display_name or path.name, sha256=digest,
                  width=image.width, height=image.height, format=path.suffix.lower()[1:],
                  metadata_json=metadata, parent_id=parent_id)
    thumbnail = ImageOps.contain(image, (min(640, image.width), min(640, image.height)), Image.Resampling.LANCZOS)
    try:
        thumbnail.save(settings.runtime / "thumbnails" / f"{asset.id}.jpg", quality=85)
    finally:
        thumbnail.close()
    with db.session() as session:
        session.add(asset)
        if not session.get(AssetLocation, (digest, str(path))):
            session.add(AssetLocation(sha256=digest, path=str(path)))
        session.flush()
        if parent_id is None:
            from .preparation import ensure_profile
            ensure_profile(session, asset)
    return row_dict(asset)


def save_working_image(path: Path, image: Image.Image, db: Database, settings: Settings, *, parent_id: str) -> dict:
    """Save a full-resolution sRGB working PNG and register its in-memory pixels.

    Exclusive creation keeps existing versions intact. Compression affects bytes,
    never pixel values. Original EXIF/ICC must not be applied a second time.
    The caller owns the image and closes it.
    """
    path = path.resolve()
    if not is_within(path, settings.runtime / "crops") and not is_within(path, settings.runtime / "standardized"):
        raise ImageError("工作副本只能写入裁剪或标准化目录")
    if path.suffix.lower() != ".png" or image.mode != "RGB" or image.width * image.height > settings.max_pixels:
        raise ImageError("工作副本需要资源上限内的 RGB PNG")
    profile = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
    with path.open("xb") as handle:
        image.save(handle, format="PNG", compress_level=2, icc_profile=profile, exif=b"", transparency=None)
    metadata = {"original_mode": "RGB", "preprocess_version": PREPROCESS_VERSION, "orientation": 1,
                "alpha_background": "white", "color_policy": "embedded ICC to sRGB; untagged assumed sRGB",
                "icc_converted": True}
    return _register_decoded(path, image, metadata, digest_file(path), db, settings, parent_id=parent_id)


def ensure_thumbnail(asset: Asset, settings: Settings, db: Database | None = None) -> Path:
    """Return the cached thumbnail, rebuilding it from the read-only source if needed."""
    path = settings.runtime / "thumbnails" / f"{asset.id}.jpg"
    if path.is_file():
        return path
    image = None
    thumbnail = None
    temp = path.with_name(f".{path.name}.{new_id('thumb')}.tmp")
    try:
        image, _ = decode(safe_asset_path(asset, db), settings)
        thumbnail = image.copy()
        thumbnail.thumbnail((640, 640), Image.Resampling.LANCZOS)
        path.parent.mkdir(parents=True, exist_ok=True)
        thumbnail.save(temp, format="JPEG", quality=85)
        temp.replace(path)
    finally:
        if thumbnail is not None:
            thumbnail.close()
        if image is not None:
            image.close()
        temp.unlink(missing_ok=True)
    return path


def import_directory(raw: str, db: Database, settings: Settings, recursive: bool = True) -> dict:
    directory = Path(raw).expanduser().resolve(strict=True)
    if not directory.is_dir() or directory == Path(directory.anchor):
        raise ImageError("请选择具体的图片目录，不能扫描整个磁盘")
    if is_within(directory, settings.root):
        raise ImageError("请使用项目外的原图目录；截图请使用上传入口")
    imported, skipped = [], []
    import os
    for current, dirs, files in os.walk(directory, followlinks=False):
        marker = Path(current) / ".photo-review-report"
        try:
            generated_report = marker.is_file() and marker.stat().st_size < 100 and (
                marker.read_text(encoding="utf-8").strip() == "photo-review-report-v2")
        except (OSError, UnicodeError):
            generated_report = False
        if generated_report:
            dirs[:] = []
            skipped.append({"name": Path(current).name, "reason": "跳过已导出的审片报告，预览图不重复导入"})
            continue
        dirs[:] = sorted(d for d in dirs if not (Path(current) / d).is_symlink()
                         and not (getattr((Path(current) / d), "is_junction", lambda: False)())) if recursive else []
        for filename in sorted(files):
            path = Path(current) / filename
            if path.is_symlink() or not is_within(path, directory):
                skipped.append({"name": filename, "reason": "跳过链接或越界路径"})
                continue
            if path.suffix.lower() not in SUPPORTED:
                skipped.append({"name": filename, "reason": "格式未支持或 RAW/DNG 延期"})
                continue
            try:
                imported.append(import_image(path, db, settings)["id"])
            except Exception as error:
                skipped.append({"name": filename, "reason": str(error)})
    return {"asset_ids": imported, "imported": len(imported), "skipped": skipped[:100],
            "skipped_count": len(skipped), "truncated": len(skipped) > 100}


def safe_asset_path(asset: Asset, db: Database | None = None) -> Path:
    path = Path(asset.path)
    if path.exists():
        path = path.resolve(strict=True)
        if digest_file(path) != asset.sha256:
            # A changed original must remain visible as an error, even if an old copy exists.
            raise ImageError("源文件内容已改变，请重新导入，不复用旧结果")
        return path
    if db is not None:
        with db.session() as session:
            locations = list(session.scalars(select(AssetLocation.path).where(
                AssetLocation.sha256 == asset.sha256).order_by(AssetLocation.first_seen.desc())))
        formats = {"jpeg": "jpg", "tif": "tiff"}
        for raw in locations:
            candidate = Path(raw)
            if formats.get(candidate.suffix.lower()[1:], candidate.suffix.lower()[1:]) != formats.get(asset.format, asset.format):
                continue
            try:
                if candidate.is_file() and digest_file(candidate) == asset.sha256:
                    return candidate.resolve(strict=True)
            except OSError:
                continue
    raise ImageError("原文件路径已丢失，且没有校验一致的已登记副本；请重新导入移动后的文件")

