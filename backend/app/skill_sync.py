"""Read-only Agent skill sync status checker & atomic, backup-preserving sync."""
from __future__ import annotations

import hashlib
import os
import shutil
import uuid
from datetime import datetime, timezone
from pathlib import Path

from .core import Settings


def _skill_targets() -> list[dict]:
    home = Path(os.environ.get("USERPROFILE") or Path.home())
    return [
        {"id": "codex", "label": "Codex (CLI / Desktop)", "base": home / ".codex", "skills_dir": home / ".codex" / "skills"},
        {"id": "dsh", "label": "DeepSeek Harness (DSH)", "base": home / ".dsh", "skills_dir": home / ".dsh" / "skills"},
        {"id": "antigravity", "label": "Antigravity", "base": home / ".gemini" / "antigravity", "skills_dir": home / ".gemini" / "antigravity" / "skills"},
        {"id": "claude", "label": "Claude Code", "base": home / ".claude", "skills_dir": home / ".claude" / "skills"},
        {"id": "cursor", "label": "Cursor IDE", "base": home / ".cursor", "skills_dir": home / ".cursor" / "skills"},
    ]


def _dir_fingerprints(root: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    try:
        if not root.is_dir():
            return out
        for path in sorted(root.rglob("*")):
            if not path.is_file():
                continue
            rel = path.relative_to(root).as_posix()
            if "__pycache__" in rel.split("/") or path.name == ".DS_Store":
                continue
            raw = path.read_bytes().replace(b"\r\n", b"\n")
            out[rel] = hashlib.sha256(raw).hexdigest()
    except OSError:
        return {}
    return out


def _project_skills(settings: Settings) -> list[Path]:
    skills_root = settings.root / "skills"
    if not skills_root.is_dir():
        return []
    return sorted(
        p for p in skills_root.iterdir()
        if p.is_dir() and p.name.startswith("frame-review-") and (p / "SKILL.md").is_file()
    )


def get_skill_sync_status(settings: Settings) -> dict:
    source_dirs = _project_skills(settings)
    source_maps = {d.name: _dir_fingerprints(d) for d in source_dirs}
    targets_out = []
    for target in _skill_targets():
        base: Path = target["base"]
        skills_dir: Path = target["skills_dir"]
        try:
            detected = base.exists()
        except OSError:
            detected = False
        synced_skills: list[str] = []
        outdated_skills: list[dict] = []
        missing_skills: list[str] = []
        custom_files_found: list[str] = []
        access_error = False
        if detected:
            for name, src_fp in source_maps.items():
                dst = skills_dir / name
                try:
                    if not dst.is_dir():
                        missing_skills.append(name)
                        continue
                    dst_fp = _dir_fingerprints(dst)
                except OSError:
                    access_error = True
                    continue
                # Compare managed project files; extra user-added files are tracked separately as custom files
                managed_diff = sorted(f for f in src_fp if dst_fp.get(f) != src_fp.get(f))
                extra_custom = sorted(f for f in dst_fp if f not in src_fp)
                for cf in extra_custom:
                    custom_files_found.append(f"{name}/{cf}")
                if not managed_diff:
                    synced_skills.append(name)
                else:
                    outdated_skills.append({"skill": name, "changed_files": managed_diff[:6]})
        if not detected:
            status = "not_detected"
        elif access_error and not synced_skills and not outdated_skills:
            status = "no_access"
        elif not missing_skills and not outdated_skills:
            status = "synced"
        elif synced_skills or outdated_skills:
            status = "outdated"
        else:
            status = "not_installed"
        targets_out.append({
            "id": target["id"],
            "label": target["label"],
            "detected": detected,
            "skills_dir": str(skills_dir),
            "status": status,
            "synced_count": len(synced_skills),
            "total_skills": len(source_maps),
            "outdated": outdated_skills,
            "missing": missing_skills,
            "custom_files": custom_files_found[:10],
        })
    return {
        "project_skills": list(source_maps.keys()),
        "targets": targets_out,
    }


def _copy_skill_tree(src: Path, dst: Path) -> None:
    shutil.copytree(src, dst, ignore=shutil.ignore_patterns("__pycache__", "*.pyc", ".DS_Store"))


def sync_skills_to_target(settings: Settings, target_id: str) -> dict:
    """Atomically stage, verify, preserve user custom files, backup previous version, then swap."""
    target = next((t for t in _skill_targets() if t["id"] == target_id), None)
    if not target:
        raise ValueError(f"未知 Agent 目标：{target_id}")
    source_dirs = _project_skills(settings)
    if not source_dirs:
        raise ValueError("项目 skills/ 目录下未找到 frame-review-* 技能")
    skills_dir: Path = target["skills_dir"]
    skills_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    backup_root = skills_dir / ".frame_skill_backups" / stamp
    synced: list[str] = []
    preserved_custom: list[str] = []
    backups_made: list[str] = []

    for src in source_dirs:
        dst = skills_dir / src.name
        src_fp = _dir_fingerprints(src)
        stage = skills_dir / f".frame_sync_tmp_{src.name}_{uuid.uuid4().hex[:8]}"
        backup_dst = backup_root / src.name
        moved_old = False
        try:
            # 1. Stage copy into temporary sibling directory first (old dst stays untouched!)
            _copy_skill_tree(src, stage)
            # 2. Verify staged managed files match source SHA256
            staged_fp = _dir_fingerprints(stage)
            if any(staged_fp.get(rel) != digest for rel, digest in src_fp.items()):
                raise RuntimeError(f"技能 {src.name} 暂存校验失败，已保留原版本")
            # 3. Preserve any user-added custom files from existing dst into staged tree
            if dst.is_dir():
                existing_fp = _dir_fingerprints(dst)
                for rel in sorted(existing_fp):
                    if rel not in src_fp:
                        src_custom = dst / rel
                        dst_custom = stage / rel
                        dst_custom.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copy2(src_custom, dst_custom)
                        preserved_custom.append(f"{src.name}/{rel}")
                # 4. Move previous version to timestamped backup before promoting stage
                backup_root.mkdir(parents=True, exist_ok=True)
                shutil.move(str(dst), str(backup_dst))
                moved_old = True
                backups_made.append(str(backup_dst))
            # 5. Promote verified staged directory into place
            shutil.move(str(stage), str(dst))
            synced.append(src.name)
        except Exception:
            # Roll back: restore old dst from backup if it was moved, and clean up failed temp stage
            if moved_old and backup_dst.exists() and not dst.exists():
                try:
                    shutil.move(str(backup_dst), str(dst))
                except OSError:
                    pass
            if stage.exists():
                shutil.rmtree(stage, ignore_errors=True)
            raise

    return {
        "target_id": target_id,
        "label": target["label"],
        "skills_dir": str(skills_dir),
        "synced": synced,
        "preserved_custom_files": preserved_custom,
        "backup_dir": str(backup_root) if backups_made else None,
        "status": get_skill_sync_status(settings),
    }
