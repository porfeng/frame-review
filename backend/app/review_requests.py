"""Visible, explicit handoff to an external visual Agent. No Agent is launched here."""
from __future__ import annotations

import hashlib
import json
import os
import secrets
import shutil
import subprocess
import threading
from pathlib import Path
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select

from .batches import attach_job, snapshot, visible_job
from .db import AgentReview, Assessment, Asset, BatchJob, Job, NodeRun, ReviewBatch, ReviewObservation, new_id, now, row_dict
from .images import safe_asset_path
from .review_integrity import agent_identity, blind_enabled, current_observation, frozen_assessments
from .final_reviews import normalize_review, validate_review
from .plans import NodeSpec, Plan, Scope
from .progress import job_progress

ACTIVE_REVIEW = {"awaiting_agent", "reviewing"}
PREVIEW_MODES = {"quick": 1024, "standard": 1536, "detail": 2048}


def preview_policy(job):
    params = job.plan["nodes"][0].get("params", {})
    # A pre-existing request retains the old 1024 policy; new requests default to standard.
    mode = params.get("preview_mode", "quick")
    return {"mode": mode, "max_edge": PREVIEW_MODES[mode], "adaptive_details": params.get("adaptive_details", True)}


def is_review(job):
    return any(n.get("type") == "external_review" for n in job.plan.get("nodes", []))


class CreateReview(BaseModel):
    model_config = ConfigDict(extra="forbid")
    batch_id: str | None = None
    image_ids: list[str] = Field(default_factory=list, max_length=500)
    note: str = Field(default="", max_length=1500)
    preview_mode: Literal["quick", "standard", "detail"] = "standard"
    adaptive_details: bool = True
    blind_review: bool = True
    language: Literal["zh", "en"] = "zh"
    target_agent: str | None = Field(default=None, max_length=64)
    allow_parallel: bool = False
    include_prior_scores: bool | None = None
    include_prior_critiques: bool | None = None
    include_cross_batch: bool = False
    batch_name: str | None = Field(default=None, max_length=160)


class AvailableContextIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    batch_id: str | None = None
    image_ids: list[str] = Field(default_factory=list, max_length=500)


class ClaimReview(BaseModel):
    model_config = ConfigDict(extra="forbid")
    agent: str = Field(min_length=1, max_length=100)
    reviewer_id: str | None = Field(default=None, max_length=128)
    prior_exposure: Literal["none", "already_seen", "unknown"] = "unknown"


class VisualEvidence(BaseModel):
    model_config = ConfigDict(extra="forbid")
    region: str = Field(min_length=1, max_length=300)
    observation: str = Field(min_length=1, max_length=1000)


class FirstLook(BaseModel):
    model_config = ConfigDict(extra="forbid")
    image_id: str
    saw_images: Literal[True]
    evidence_scope: str = Field(min_length=1, max_length=1500)
    observation: str = Field(min_length=1, max_length=3000)
    evidence: list[VisualEvidence] = Field(min_length=1, max_length=12)
    uncertainty: str = Field(default="", max_length=1000)


class SaveObservations(BaseModel):
    model_config = ConfigDict(extra="forbid")
    claim_token: str = Field(min_length=16, max_length=200)
    items: list[FirstLook] = Field(min_length=1, max_length=8)


class RevealContext(BaseModel):
    model_config = ConfigDict(extra="forbid")
    claim_token: str = Field(min_length=16, max_length=200)
    image_ids: list[str] = Field(min_length=1, max_length=8)


class UpdateReview(BaseModel):
    model_config = ConfigDict(extra="forbid")
    claim_token: str = Field(min_length=16, max_length=200)
    phase: Literal["viewing", "writing", "saving"] = "viewing"
    image_id: str | None = None
    viewed_image_ids: list[str] = Field(default_factory=list, max_length=500)
    message: str = Field(default="", max_length=500)


class ReviewResult(BaseModel):
    model_config = ConfigDict(extra="forbid")
    claim_token: str = Field(min_length=16, max_length=200)
    review: dict


class FinishReview(BaseModel):
    model_config = ConfigDict(extra="forbid")
    claim_token: str = Field(min_length=16, max_length=200)


class DispatchReview(BaseModel):
    model_config = ConfigDict(extra="forbid")
    agent_id: str = Field(min_length=1, max_length=64)
    launch_mode: Literal["terminal", "background"] = "terminal"


class FocusAgent(BaseModel):
    model_config = ConfigDict(extra="forbid")
    agent_id: str = Field(min_length=1, max_length=64)


_NON_APP_PROCESSES = {
    "chrome.exe", "msedge.exe", "firefox.exe", "brave.exe", "opera.exe", "vivaldi.exe",
    "powershell.exe", "pwsh.exe", "cmd.exe", "windowsterminal.exe", "wt.exe", "conhost.exe",
    "explorer.exe", "python.exe", "pythonw.exe", "node.exe",
}

LOCAL_AGENT_SPECS = [
    {
        "id": "codex",
        "label": "Codex CLI",
        "desktop_id": "codex_app",
        "desktop_label": "Codex 桌面端",
        "bins": ["codex.cmd", "codex.exe", "codex", "codex.ps1"],
        "desktop_process_hints": ["codex"],
        "window_title_hints": ["codex"],
        "desktop_paths": [
            "{LOCALAPPDATA}/Programs/Codex/Codex.exe",
            "{LOCALAPPDATA}/Programs/OpenAI Codex/Codex.exe",
            "{LOCALAPPDATA}/Codex/Codex.exe",
        ],
        "desktop_globs": ["Packages/OpenAI.Codex_*"],
        "supports_dispatch": True,
        "supports_background": True,
        "description": "OpenAI Codex CLI，支持新开终端窗口自动填入指令并运行。",
        "desktop_description": "OpenAI Codex 桌面客户端；支持自动复制指令并切换到应用窗口，按 Ctrl+V 回车即可接单。",
    },
    {
        "id": "agy",
        "label": "Antigravity CLI",
        "desktop_id": "agy_app",
        "desktop_label": "Antigravity 桌面端",
        "bins": ["agy.cmd", "agy.exe", "agy", "antigravity.cmd", "antigravity.exe"],
        "desktop_process_hints": ["antigravity"],
        "window_title_hints": ["antigravity"],
        "desktop_paths": [
            "{LOCALAPPDATA}/Programs/Antigravity/Antigravity.exe",
            "{LOCALAPPDATA}/Antigravity/Antigravity.exe",
            "{USERPROFILE}/.gemini/antigravity",
        ],
        "desktop_globs": [],
        "supports_dispatch": True,
        "supports_background": False,
        "description": "Google Antigravity CLI，支持新开终端一键派发。",
        "desktop_description": "Google Antigravity 桌面 IDE；支持自动复制短指令并切换到窗口，直接 Ctrl+V 回车发送。",
    },
    {
        "id": "dsh",
        "label": "DSH CLI",
        "desktop_id": "dsh_app",
        "desktop_label": "DeepSeek Harness (DSH)",
        "bins": ["dsh.cmd", "dsh.exe", "dsh"],
        "desktop_process_hints": ["deepseek", "harness", "dsh"],
        "window_title_hints": ["deepseek", "harness"],
        "desktop_paths": [
            "{LOCALAPPDATA}/Programs/DeepSeek Harness/DeepSeek Harness.exe",
            "{LOCALAPPDATA}/Programs/DeepSeek Harness",
            "{LOCALAPPDATA}/Programs/deepseek-harness",
            "{LOCALAPPDATA}/Programs/dsh",
            "{APPDATA}/deepseek-harness",
            "{APPDATA}/DeepSeek Harness",
            "{USERPROFILE}/.dsh",
        ],
        "desktop_globs": [],
        "supports_dispatch": True,
        "supports_background": True,
        "description": "DeepSeek Harness CLI，支持终端一键派发或后台运行。",
        "desktop_description": "DeepSeek Harness 桌面客户端；支持自动复制短指令并切换到窗口，直接 Ctrl+V 回车发送。",
    },
    {
        "id": "claude",
        "label": "Claude Code CLI",
        "desktop_id": "claude_app",
        "desktop_label": "Claude 桌面端",
        "bins": ["claude.cmd", "claude.exe", "claude"],
        "desktop_process_hints": ["claude"],
        "window_title_hints": ["claude"],
        "desktop_paths": [
            "{LOCALAPPDATA}/AnthropicClaude/claude.exe",
            "{LOCALAPPDATA}/Programs/Claude/Claude.exe",
        ],
        "desktop_globs": [],
        "supports_dispatch": True,
        "supports_background": True,
        "description": "Anthropic Claude Code CLI，支持终端一键派发并直接看图。",
        "desktop_description": "Anthropic Claude 桌面客户端；支持复制短指令并切换到窗口。",
    },
    {
        "id": "gemini",
        "label": "Gemini CLI",
        "desktop_id": None,
        "desktop_label": None,
        "bins": ["gemini.cmd", "gemini.exe", "gemini"],
        "desktop_process_hints": [],
        "window_title_hints": [],
        "desktop_paths": [],
        "desktop_globs": [],
        "supports_dispatch": True,
        "supports_background": True,
        "description": "Google Gemini CLI，支持命令行一键派发视觉复核任务。",
        "desktop_description": "",
    },
    {
        "id": "opencode",
        "label": "OpenCode CLI",
        "desktop_id": None,
        "desktop_label": None,
        "bins": ["opencode.cmd", "opencode.exe", "opencode"],
        "desktop_process_hints": [],
        "window_title_hints": [],
        "desktop_paths": [],
        "desktop_globs": [],
        "supports_dispatch": True,
        "supports_background": False,
        "description": "OpenCode 终端 Agent。",
        "desktop_description": "",
    },
    {
        "id": "cursor",
        "label": "Cursor IDE",
        "desktop_id": "cursor",
        "desktop_label": "Cursor IDE",
        "bins": [],
        "desktop_process_hints": ["cursor"],
        "window_title_hints": ["cursor"],
        "desktop_paths": ["{LOCALAPPDATA}/Programs/cursor/Cursor.exe"],
        "desktop_globs": [],
        "supports_dispatch": False,
        "supports_background": False,
        "description": "Cursor IDE 桌面端；支持复制指令并切换到窗口，按 Ctrl+V 发送。",
        "desktop_description": "Cursor IDE 桌面端；支持复制指令并切换到窗口，按 Ctrl+V 发送。",
    },
]


def _running_process_names() -> set[str]:
    names: set[str] = set()
    if os.name != "nt":
        return names
    try:
        out = subprocess.check_output(
            ["tasklist", "/FO", "CSV", "/NH"],
            stderr=subprocess.DEVNULL,
            timeout=2.5,
            creationflags=subprocess.CREATE_NO_WINDOW,
        ).decode("mbcs", errors="ignore")
        for line in out.splitlines():
            parts = [p.strip().strip('"') for p in line.split(",")]
            if parts and parts[0]:
                names.add(parts[0].lower())
    except Exception:
        pass
    return names


def _find_agent_binary(bins: list[str]) -> str | None:
    extra_dirs = []
    if os.name == "nt":
        appdata = os.environ.get("APPDATA")
        localappdata = os.environ.get("LOCALAPPDATA")
        programfiles = os.environ.get("PROGRAMFILES")
        userprofile = os.environ.get("USERPROFILE")
        if appdata:
            extra_dirs.append(Path(appdata) / "npm")
        if localappdata:
            extra_dirs.extend([
                Path(localappdata) / "Programs" / "cursor" / "resources" / "app" / "bin",
                Path(localappdata) / "Programs" / "Antigravity" / "bin",
                Path(localappdata) / "Programs" / "Antigravity" / "resources" / "app" / "bin",
                # Official DeepSeek Harness (DSH) Desktop bundled dsh.cmd locations
                Path(localappdata) / "Programs" / "DeepSeek Harness" / "resources" / "bin",
                Path(localappdata) / "Programs" / "DeepSeek Harness" / "resources" / "app" / "bin",
                Path(localappdata) / "Programs" / "DeepSeek Harness" / "bin",
                Path(localappdata) / "Programs" / "DeepSeek Harness",
                Path(localappdata) / "Programs" / "deepseek-harness" / "resources" / "bin",
                Path(localappdata) / "Programs" / "deepseek-harness" / "resources" / "app" / "bin",
                Path(localappdata) / "Programs" / "deepseek-harness" / "bin",
                Path(localappdata) / "Programs" / "dsh" / "bin",
                Path(localappdata) / "DeepSeek Harness" / "bin",
            ])
        if programfiles:
            extra_dirs.extend([
                Path(programfiles) / "DeepSeek Harness" / "resources" / "bin",
                Path(programfiles) / "DeepSeek Harness" / "bin",
                Path(programfiles) / "DeepSeek Harness",
            ])
        if userprofile:
            extra_dirs.extend([
                Path(userprofile) / ".local" / "bin",
                Path(userprofile) / ".claude" / "local",
                Path(userprofile) / ".dsh" / "bin",
            ])
    for name in bins:
        found = shutil.which(name)
        if found:
            return found
        for directory in extra_dirs:
            candidate = directory / name
            if candidate.is_file():
                return str(candidate)
    return None


def _find_desktop_install(templates: list[str], globs: list[str] | None = None) -> str | None:
    env_map = {
        "APPDATA": os.environ.get("APPDATA", ""),
        "LOCALAPPDATA": os.environ.get("LOCALAPPDATA", ""),
        "USERPROFILE": os.environ.get("USERPROFILE", ""),
        "PROGRAMFILES": os.environ.get("PROGRAMFILES", ""),
    }
    for tpl in templates:
        try:
            raw = tpl.format(**env_map)
        except KeyError:
            continue
        if not raw or raw.startswith("/"):
            continue
        path = Path(raw)
        if path.exists():
            return str(path)
    if globs and env_map["LOCALAPPDATA"]:
        base = Path(env_map["LOCALAPPDATA"])
        for pat in globs:
            for match in sorted(base.glob(pat)):
                if match.exists():
                    return str(match)
    return None


def _visible_desktop_windows() -> list[dict]:
    if os.name != "nt":
        return []
    try:
        import ctypes
        import ctypes.wintypes as wt

        user32 = ctypes.windll.user32
        kernel32 = ctypes.windll.kernel32
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        windows: list[dict] = []

        @ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
        def _cb(hwnd, _lparam):
            if not user32.IsWindowVisible(hwnd):
                return True
            length = user32.GetWindowTextLengthW(hwnd)
            if length <= 0:
                return True
            tbuf = ctypes.create_unicode_buffer(length + 1)
            user32.GetWindowTextW(hwnd, tbuf, length + 1)
            title = tbuf.value.strip()
            if not title:
                return True
            pid = wt.DWORD()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            proc_name = ""
            hproc = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid.value)
            if hproc:
                try:
                    pbuf = ctypes.create_unicode_buffer(512)
                    size = wt.DWORD(512)
                    if kernel32.QueryFullProcessImageNameW(hproc, 0, pbuf, ctypes.byref(size)):
                        proc_name = Path(pbuf.value).name.lower()
                finally:
                    kernel32.CloseHandle(hproc)
            if proc_name in _NON_APP_PROCESSES:
                return True
            windows.append({"hwnd": int(hwnd), "pid": int(pid.value), "proc": proc_name, "title": title})
            return True

        user32.EnumWindows(_cb, 0)
        return windows
    except Exception:
        return []


def _match_desktop_window(spec: dict, windows: list[dict]) -> dict | None:
    proc_hints = [h.lower() for h in spec.get("desktop_process_hints", [])]
    title_hints = [h.lower() for h in spec.get("window_title_hints", [])]
    # Prefer exact process-name match first, then window title match
    for win in windows:
        if proc_hints and any(h in win["proc"] for h in proc_hints):
            return win
    for win in windows:
        tl = win["title"].lower()
        if title_hints and any(h in tl for h in title_hints):
            return win
    return None


def _focus_desktop_window(spec: dict, desktop_path: str | None) -> dict:
    if os.name != "nt":
        return {"focused": False, "action": "unsupported", "reason": "当前仅支持 Windows 自动切换桌面应用窗口。"}
    windows = _visible_desktop_windows()
    match = _match_desktop_window(spec, windows)
    if match:
        try:
            import ctypes
            user32 = ctypes.windll.user32
            hwnd = match["hwnd"]
            SW_RESTORE = 9
            SW_SHOW = 5
            if user32.IsIconic(hwnd):
                user32.ShowWindow(hwnd, SW_RESTORE)
            else:
                user32.ShowWindow(hwnd, SW_SHOW)
            user32.AllowSetForegroundWindow(-1)
            user32.BringWindowToTop(hwnd)
            ok = bool(user32.SetForegroundWindow(hwnd))
            if not ok:
                # Fallback via WScript.Shell AppActivate(pid) to bypass Windows foreground lock cleanly
                subprocess.run(
                    ["powershell", "-NoProfile", "-Command", f"(New-Object -ComObject WScript.Shell).AppActivate({match['pid']})"],
                    stderr=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    timeout=2.5,
                    creationflags=subprocess.CREATE_NO_WINDOW,
                )
            return {"focused": True, "action": "focused", "window_title": match["title"], "pid": match["pid"]}
        except Exception as exc:
            return {"focused": False, "action": "error", "reason": str(exc)}
    # If app is installed but not open yet, try launching it
    if desktop_path:
        p = Path(desktop_path)
        try:
            if p.is_file() and p.suffix.lower() == ".exe":
                subprocess.Popen([str(p)], creationflags=subprocess.DETACHED_PROCESS)
                return {"focused": True, "action": "launched", "window_title": p.name}
            if p.is_dir() and "Packages" in p.parts:
                # MSIX / Store package (e.g. OpenAI.Codex_*)
                pkg_family = p.name
                subprocess.Popen(["explorer.exe", f"shell:AppsFolder\\{pkg_family}!App"])
                return {"focused": True, "action": "launched", "window_title": pkg_family}
            if p.is_dir():
                for exe_candidate in p.glob("*.exe"):
                    if "uninstall" not in exe_candidate.name.lower():
                        subprocess.Popen([str(exe_candidate)], creationflags=subprocess.DETACHED_PROCESS)
                        return {"focused": True, "action": "launched", "window_title": exe_candidate.name}
        except Exception as exc:
            return {"focused": False, "action": "error", "reason": str(exc)}
    return {"focused": False, "action": "not_found", "reason": "未找到正在运行的对应桌面窗口，请手动切换后按 Ctrl+V 发送。"}


def detect_local_agents() -> list[dict]:
    running_procs = _running_process_names()
    visible_wins = _visible_desktop_windows()
    items = []
    for spec in LOCAL_AGENT_SPECS:
        exe = _find_agent_binary(spec["bins"]) if spec["bins"] else None
        has_cli = bool(exe) and spec["supports_dispatch"]

        desktop_id = spec.get("desktop_id")
        desktop_path = _find_desktop_install(spec.get("desktop_paths", []), spec.get("desktop_globs", [])) if desktop_id else None
        win_match = _match_desktop_window(spec, visible_wins) if desktop_id else None
        proc_hints = [h.lower() for h in spec.get("desktop_process_hints", [])]
        # For dual-mode apps (e.g. codex), avoid mistaking a CLI binary process for the desktop GUI unless a GUI window or desktop install exists
        proc_running = any(any(h in proc for h in proc_hints) for proc in running_procs) if (proc_hints and not has_cli) else False
        desktop_running = bool(win_match) or proc_running
        has_desktop = bool(desktop_id) and (desktop_running or bool(desktop_path))

        if has_cli:
            items.append({
                "id": spec["id"],
                "label": spec["label"],
                "available": True,
                "running": any(any(h in proc for h in proc_hints) for proc in running_procs) if proc_hints else False,
                "kind": "cli",
                "executable": exe,
                "supports_dispatch": True,
                "supports_background": spec["supports_background"],
                "supports_focus": False,
                "description": spec["description"],
            })
        if has_desktop:
            items.append({
                "id": desktop_id,
                "label": spec["desktop_label"] or spec["label"],
                "available": True,
                "running": desktop_running,
                "kind": "desktop",
                "executable": desktop_path or (win_match["proc"] if win_match else None),
                "supports_dispatch": False,
                "supports_background": False,
                "supports_focus": True,
                "description": spec.get("desktop_description") or spec["description"],
            })
        if not has_cli and not has_desktop:
            items.append({
                "id": spec["id"],
                "label": spec["desktop_label"] if (desktop_id == spec["id"]) else spec["label"],
                "available": False,
                "running": False,
                "kind": "none",
                "executable": None,
                "supports_dispatch": False,
                "supports_background": False,
                "supports_focus": False,
                "description": spec["description"],
            })
    return items


def install_review_routes(app, db, settings):
    def get(session, key):
        job = session.get(Job, key)
        if not job or not visible_job(session, key) or not is_review(job):
            raise HTTPException(404, "复核请求不存在")
        return job

    def owned(job, token):
        if job.status != "reviewing" or not secrets.compare_digest(
                job.outputs.get("_review_claim", {}).get("hash", ""), hashlib.sha256(token.encode()).hexdigest()):
            raise ValueError("接单凭据已失效、请求已取消或已结束；请先核对当前请求")

    def req_lang(job) -> str:
        val = job.plan["nodes"][0].get("params", {}).get("language", "zh")
        return "en" if val == "en" else "zh"

    def prompt(job):
        policy = preview_policy(job)
        lang = req_lang(job)
        user_note = job.plan["nodes"][0]["params"].get("note")
        if lang == "en":
            return (
                f"In project {settings.root}, read skills/frame-review-final/SKILL.md and its API reference, "
                f"visually inspect the images for review request {job.id}, and do NOT rerun local scoring models.\n"
                f"First call GET /api/review-requests/{job.id}{'/brief' if blind_enabled(job) else ''} to confirm the batch and image list, then claim via POST /claim "
                "(include your exact LLM model name & host in agent/source/reviewer_name, e.g. 'Antigravity (Gemini 2.5 Pro)'). "
                "Keep claim_token in a local file only; never paste it into chat. Open each image version in small packs (4-6 per pack), "
                "update /progress per pack, and save visual-review-v2 via /results. "
                "Never claim saw_images=true without actually viewing the image. "
                f"Use full-frame preview max_edge={policy['max_edge']}px (aspect-preserving, no upscaling). "
                + (
                    "When small subjects, focus, grain, or detail doubts arise, fetch 2048px full-frame or 1:1 RGB regions as needed with exact coordinates."
                    if policy["adaptive_details"]
                    else "Extra detail views are not authorized; mark uncertain fine details honestly."
                )
                + " Detail crops are for evidence inspection only and never mutate originals or scores. "
                + (
                    f"Staged blind review is enabled: read GET /api/review-requests/{job.id}/brief first without reading prior scores/critiques; "
                    "declare prior_exposure honestly on claim; open default visual pack first, POST /observations to seal independent observations, "
                    "then POST /context to unlock frozen model scores; submit independent_observation_id, claim_checks, and non-empty conflicts in /results. "
                    if blind_enabled(job)
                    else "Legacy non-isolated request; do not claim blind review. "
                )
                + "Write ALL review text fields (summary, observation, score_review, conflicts, recommendation, evidence_scope) in clear English. "
                + "Call /finish when done, keeping the same batch_id for any report.\n"
                + f"User focus / notes: {user_note or 'Verify visible facts, scoring rationale, model conflicts, and keeper recommendations.'}"
            )
        return (f"请在项目 {settings.root} 读取 skills/frame-review-final/SKILL.md 及其接口参考，"
            f"实际看图处理复核请求 {job.id}，不要重跑本地模型。\n"
            f"先 GET /api/review-requests/{job.id}{'/brief' if blind_enabled(job) else ''} 确认批次和图片清单，再通过claim接口接单（agent/source/reviewer_name 请写明具体评审模型名与宿主）。"
            "接单凭据仅保存在本地，不贴到对话。按小包逐张打开对应版本的图片，"
            "每包更新progress，并通过本请求的results接口保存visual-review-v2。"
            "未看图不能声明已看；阶段进度和逐图结论要回传到程序，便于页面实时显示。"
            f"整图预览长边使用{policy['max_edge']}，保持比例、不放大低分辨率源图。"
            + ("遇到小主体、对焦/颗粒或细节疑点时，按需追加2048整图或从原文件提取1:1局部，记录坐标与尺寸；不必每张都追加。" if policy["adaptive_details"] else "未授权追加细节视图；不清楚的细节保留不确定。")
            + "局部只用于证据核查，不是构图裁剪候选，不改变原图或旧分数。"
            + ("本请求启用分阶段复核：先GET /api/review-requests/"+job.id+"/brief读取中性清单，勿先读批次表或已有评语；"
               "在未读已有结果的干净上下文接单，claim如实声明prior_exposure。先用默认visual看图包实际打开图片，"
               "POST observations保存独立观察与具体区域，再POST context解锁相应图片的冻结模型意见。"
               "最后通过results提交观察ID、逐条核对及非空分歧；不设冲突数量目标。已经读过历史结果须标记already_seen，不能冒称盲评。"
               if blind_enabled(job) else "这是旧版非隔离请求，不能声称完成了盲评。")
            + "独立阶段与核对阶段都需真实图片证据；普通本地API/文件仍可读取历史，流程隔离不是访问控制。"
            "请使用简体中文撰写所有评审意见；完成后调用finish接口，沿用同一个batch_id生成报告。\n"
            f"用户备注（评审要求）：{user_note or '核对可见事实、评分依据、模型分歧和选片取舍。'}")

    def short_prompt(job):
        if req_lang(job) == "en":
            return (
                f"Use frame-review-final to claim Frame review request {job.id} "
                f"({len(job.asset_ids)} photo(s), do not rerun local models; project root: {settings.root}). "
                "Visually inspect the images, follow staged blind review, write all review output in English, and submit results back to Frame."
            )
        return (
            f"用 frame-review-final 接手 Frame 里的待复核请求 {job.id}"
            f"（共 {len(job.asset_ids)} 张，不重跑本地模型；项目目录 {settings.root}），实际看图并按两阶段盲评用中文把结果回传到 Frame。"
        )

    def _available_prior_assessments(session, image_ids: list[str], allowed_ids: set[str] | None = None):
        from .adapters import RETIRED_MODEL_IDS
        if not image_ids:
            return [], [], set(), set(), []
        if allowed_ids is not None and not allowed_ids:
            return [], [], set(), set(), []
        stmt = select(Assessment).where(
            Assessment.asset_id.in_(image_ids),
            Assessment.model_id.not_in(RETIRED_MODEL_IDS),
        )
        if allowed_ids is not None:
            stmt = stmt.where(Assessment.id.in_(allowed_ids))
        rows = list(session.scalars(stmt.order_by(Assessment.created_at.desc(), Assessment.id.desc())))
        score_ids, critique_ids = [], []
        score_assets, critique_assets = set(), set()
        seen_score_key, seen_critique_key = set(), set()
        score_models_seen: list[str] = []
        model_label_map = {
            "topiq_nr": "TOPIQ-NR",
            "qrealign": "Q-ReAlign",
            "aesthetic_predictor": "AP V2.5",
            "qwen": "Qwen3.5",
            "qinsight": "Q-Insight",
        }
        for row in rows:
            if row.score is not None:
                k = (row.asset_id, row.task, row.model_id)
                if k in seen_score_key:
                    continue
                seen_score_key.add(k)
                score_ids.append(row.id)
                score_assets.add(row.asset_id)
                lbl = model_label_map.get(row.model_id, row.model_id)
                if lbl not in score_models_seen:
                    score_models_seen.append(lbl)
            elif row.model_id in {"qwen", "qinsight"} and isinstance(row.evidence, dict) and str(row.evidence.get("text") or "").strip():
                k = (row.asset_id, row.task, row.model_id)
                if k in seen_critique_key:
                    continue
                seen_critique_key.add(k)
                critique_ids.append(row.id)
                critique_assets.add(row.asset_id)
        return score_ids, critique_ids, score_assets, critique_assets, score_models_seen

    @app.post("/api/review-requests/available-context")
    def available_context(payload: AvailableContextIn):
        with db.session() as session:
            ids = list(dict.fromkeys(payload.image_ids))
            batch_eval_ids: set[str] | None = None
            if payload.batch_id:
                _, _, scope, batch_evals, _ = snapshot(session, payload.batch_id)
                ids = ids or sorted(scope)
                batch_eval_ids = set(batch_evals)
            # Project-scoped context (strictly within this batch when batch_id is set)
            score_ids, critique_ids, score_assets, critique_assets, score_models = _available_prior_assessments(
                session, ids, allowed_ids=batch_eval_ids
            )
            # Cross-batch history (assessments on the same photos from OTHER batches, opt-in only)
            cross_scores = {"available": False, "photo_count": 0, "assessment_count": 0, "models": []}
            cross_critiques = {"available": False, "photo_count": 0, "assessment_count": 0}
            if payload.batch_id:
                all_s, all_c, all_sa, all_ca, all_sm = _available_prior_assessments(session, ids, allowed_ids=None)
                extra_s = [aid for aid in all_s if aid not in set(score_ids)]
                extra_c = [aid for aid in all_c if aid not in set(critique_ids)]
                if extra_s:
                    extra_assets = all_sa - score_assets if len(all_sa - score_assets) else all_sa
                    cross_scores = {
                        "available": True,
                        "photo_count": len(extra_assets),
                        "assessment_count": len(extra_s),
                        "models": all_sm,
                    }
                if extra_c:
                    extra_ca = all_ca - critique_assets if len(all_ca - critique_assets) else all_ca
                    cross_critiques = {
                        "available": True,
                        "photo_count": len(extra_ca),
                        "assessment_count": len(extra_c),
                    }
            return {
                "total_images": len(ids),
                "scoped_to_batch": bool(payload.batch_id),
                "scores": {
                    "available": len(score_ids) > 0,
                    "photo_count": len(score_assets),
                    "assessment_count": len(score_ids),
                    "models": score_models,
                },
                "critiques": {
                    "available": len(critique_ids) > 0,
                    "photo_count": len(critique_assets),
                    "assessment_count": len(critique_ids),
                },
                "cross_batch": {
                    "available": cross_scores["available"] or cross_critiques["available"],
                    "scores": cross_scores,
                    "critiques": cross_critiques,
                },
            }

    @app.post("/api/review-requests")
    def create_request(payload: CreateReview):
        with db.session() as session:
            session.connection().exec_driver_sql("BEGIN IMMEDIATE")
            ids = list(dict.fromkeys(payload.image_ids))
            batch_evaluations = set()
            if payload.batch_id:
                _, jobs, scope, batch_evaluations, _ = snapshot(session, payload.batch_id)
                if any(j.status in {"queued", "running", "pausing", "cancelling"} and not is_review(j) for j in jobs):
                    raise ValueError("请先等待本批次本地节点完成，再发起最终复核")
                ids = ids or sorted(scope)
                # Allow any version in batch scope OR direct child/crop version of an in-batch photo
                expanded_scope = set(scope)
                for key in ids:
                    if key not in expanded_scope:
                        a = session.get(Asset, key)
                        if a and a.parent_id and a.parent_id in scope:
                            expanded_scope.add(key)
                if not set(ids) <= expanded_scope:
                    raise ValueError("所选版本不属于这个批次")
            if not ids or len(ids) > 500 or any(session.get(Asset, key) is None for key in ids):
                raise ValueError("请选择1–500个真实图片版本")
            evaluations = set(batch_evaluations)
            cross_batch_ids: list[str] = []
            # Apply explicit user choices for prior local scores & Qwen critiques.
            # Project isolation rule: when batch_id is set, ONLY this project's evaluations are used unless
            # payload.include_cross_batch is explicitly True!
            if payload.include_prior_scores is not None or payload.include_prior_critiques is not None or payload.include_cross_batch:
                want_scores = payload.include_prior_scores is True
                want_critiques = payload.include_prior_critiques is True
                scoped_allowed = set(batch_evaluations) if payload.batch_id else None
                in_score_ids, in_critique_ids, *_ = _available_prior_assessments(session, ids, allowed_ids=scoped_allowed)
                chosen_evals: set[str] = set()
                if want_scores:
                    chosen_evals.update(in_score_ids)
                if want_critiques:
                    chosen_evals.update(in_critique_ids)
                if payload.batch_id and payload.include_cross_batch:
                    all_s, all_c, *_ = _available_prior_assessments(session, ids, allowed_ids=None)
                    if want_scores:
                        for eid in all_s:
                            if eid not in chosen_evals:
                                chosen_evals.add(eid)
                                cross_batch_ids.append(eid)
                    if want_critiques:
                        for eid in all_c:
                            if eid not in chosen_evals:
                                chosen_evals.add(eid)
                                cross_batch_ids.append(eid)
                evaluations = chosen_evals
            for existing in session.scalars(select(Job).where(Job.status.in_(ACTIVE_REVIEW))):
                same_batch = existing.plan.get("batch_id") == payload.batch_id or (payload.batch_id is None and existing.plan["nodes"][0]["params"].get("standalone"))
                if same_batch and set(existing.asset_ids) == set(ids):
                    existing_target = existing.plan["nodes"][0].get("params", {}).get("target_agent")
                    # Allow parallel multi-Agent blind reviews: only block accidental duplicate clicks
                    # when allow_parallel is False AND target_agent is identical (or both unspecified).
                    same_target = (payload.target_agent == existing_target)
                    if not payload.allow_parallel and same_target:
                        raise ValueError(f"相同范围已有等待/进行中的请求：{existing.id}，请打开现有请求或勾选允许并行多模型复核")
            custom_name = (payload.batch_name or "").strip()
            plan_name = custom_name if (custom_name and not payload.batch_id) else "最终视觉复核请求"
            plan = Plan(name=plan_name, batch_id=payload.batch_id,
                scope=Scope(image_ids=ids, input_policy="as_selected"),
                nodes=[NodeSpec(id="review", type="external_review", inputs={"images": "input.images"}, params={"note": payload.note, "standalone": payload.batch_id is None,
                    "preview_mode": payload.preview_mode, "adaptive_details": payload.adaptive_details, "language": payload.language,
                    "target_agent": payload.target_agent})])
            job = Job(id=new_id("job"), name=plan.name, status="awaiting_agent", plan=plan.model_dump(),
                asset_ids=ids, total=len(ids), active_node="review",
                outputs={"_review_scope": {"assessment_ids": sorted(evaluations), "cross_batch_assessment_ids": sorted(cross_batch_ids),
                    "include_cross_batch": bool(cross_batch_ids), "blind_review": payload.blind_review,
                    "image_sha256": {key: session.get(Asset, key).sha256 for key in ids}}, "_progress": {"phase": "awaiting_agent", "updated_at": now(), "viewed_ids": [],
                    "completed_ids": [], "message": "复制指令给Codex或DSH，等待有视觉能力的Agent接单"}})
            session.add(job)
            session.flush()
            batch = attach_job(session, job, payload.batch_id)
            session.add(NodeRun(id=new_id("run"), job_id=job.id, node_id="review", status="awaiting_agent"))
            return {"id": job.id, "batch_id": batch.id, "status": job.status, "language": req_lang(job), "instructions": prompt(job), "short_instructions": short_prompt(job), "preview_policy": preview_policy(job), "blind_review": blind_enabled(job)}

    @app.get("/api/review-requests")
    def list_requests(batch_id: str | None = None, image_id: str | None = None):
        with db.session() as session:
            jobs = session.scalars(select(Job).order_by(Job.created_at.desc()))
            rows = []
            for job in jobs:
                if (is_review(job) and visible_job(session, job.id)
                        and (not batch_id or job.plan.get("batch_id") == batch_id)
                        and (not image_id or image_id in job.asset_ids)):
                    rows.append({"id": job.id, "status": job.status, "batch_id": job.plan.get("batch_id"),
                        "target_agent": job.plan["nodes"][0].get("params", {}).get("target_agent"),
                        "image_ids": job.asset_ids,
                        "created_at": job.created_at, "progress": job_progress(session, job)})
                if len(rows) >= 30:
                    break
            return rows

    def read_dispatch_error(request_id: str, status: str) -> dict | None:
        if status != "awaiting_agent":
            return None
        status_file = settings.runtime / "runs" / f"dispatch_status_{request_id}.json"
        if not status_file.is_file():
            return None
        try:
            data = json.loads(status_file.read_text(encoding="utf-8-sig"))
            if isinstance(data, dict) and data.get("exit_code", 0) != 0:
                return data
        except Exception:
            return None
        return None

    @app.get("/api/review-requests/{request_id}")
    def request_detail(request_id: str, include_reviews: bool = True):
        with db.session() as session:
            job = get(session, request_id)
            assets = [row_dict(session.get(Asset, key)) for key in job.asset_ids]
            reviews = [normalize_review(row_dict(row), assets) for row in session.scalars(select(AgentReview).where(
                AgentReview.job_id == job.id).order_by(AgentReview.created_at))] if include_reviews else []
            return {"id": job.id, "status": job.status, "batch_id": job.plan.get("batch_id"),
                "language": req_lang(job),
                "target_agent": job.plan["nodes"][0].get("params", {}).get("target_agent"),
                "created_at": job.created_at, "image_ids": job.asset_ids,
                "remaining_image_ids": [key for key in job.asset_ids if key not in job.outputs.get("_progress", {}).get("completed_ids", [])],
                "images": [{k: a[k] for k in ("id", "name", "parent_id", "width", "height")} for a in assets],
                "instructions": prompt(job), "short_instructions": short_prompt(job), "preview_policy": preview_policy(job),
                "progress": job_progress(session, job), "reviews": reviews, "blind_review": blind_enabled(job),
                "dispatch_error": read_dispatch_error(job.id, job.status),
                "independence": job.outputs.get("_review_claim", {}).get("prior_exposure", "unknown"),
                "first_look_count": len(list(session.scalars(select(ReviewObservation).where(
                    ReviewObservation.request_id == job.id, ReviewObservation.claim_id == job.outputs.get("_review_claim", {}).get("claim_id", "")))))}

    @app.get("/api/review-requests/{request_id}/observations")
    def observations(request_id: str):
        with db.session() as session:
            job = get(session, request_id)
            return {"items": [row_dict(row) for row in session.scalars(select(ReviewObservation).where(
                ReviewObservation.request_id == job.id, ReviewObservation.claim_id == job.outputs.get("_review_claim", {}).get("claim_id", "")))]}

    @app.get("/api/observations/{observation_id}")
    def observation_detail(observation_id: str):
        with db.session() as session:
            row = session.scalar(select(ReviewObservation).where(ReviewObservation.id == observation_id))
            if not row or not visible_job(session, row.request_id):
                raise HTTPException(404, "首轮观察不存在")
            return row_dict(row)

    @app.get("/api/review-requests/{request_id}/brief")
    def brief(request_id: str):
        with db.session() as session:
            job = get(session, request_id)
            return {"id": job.id, "status": job.status, "batch_id": job.plan.get("batch_id"),
                "language": req_lang(job),
                "blind_review": blind_enabled(job), "preview_policy": preview_policy(job), "instructions": prompt(job),
                "note": job.plan["nodes"][0]["params"].get("note", ""),
                "images": [{"id": key, "name": "图片 "+key, "parent_id": session.get(Asset, key).parent_id,
                    "width": session.get(Asset, key).width, "height": session.get(Asset, key).height,
                    "sha256": session.get(Asset, key).sha256} for key in job.asset_ids],
                "isolation_scope": "standard_review_workflow_only; local files and other APIs are not access-controlled"}

    @app.post("/api/review-requests/{request_id}/claim")
    def claim(request_id: str, payload: ClaimReview):
        with db.session() as session:
            session.connection().exec_driver_sql("BEGIN IMMEDIATE")
            job = get(session, request_id)
            if job.status != "awaiting_agent":
                raise ValueError("请求已接单或结束；如需重新交接，请由用户重置请求")
            token = secrets.token_urlsafe(32)
            job.status, job.updated_at = "reviewing", now()
            job.outputs = {**job.outputs, "_review_claim": {"hash": hashlib.sha256(token.encode()).hexdigest(), "agent": payload.agent,
                "claim_id": new_id("claim"), "reviewer_id": payload.reviewer_id, "prior_exposure": payload.prior_exposure},
                "_progress": {**job.outputs.get("_progress", {}), "phase": "viewing", "agent": payload.agent,
                    "message": "Agent已接单，等待第一组看图回报", "updated_at": now()}}
            run = session.scalar(select(NodeRun).where(NodeRun.job_id == job.id))
            run.status, run.started_at = "running", now()
            return {"id": job.id, "claim_token": token, "batch_id": job.plan.get("batch_id"), "image_ids": job.asset_ids}

    @app.post("/api/review-requests/{request_id}/observations")
    def save_observations(request_id: str, payload: SaveObservations):
        if len(payload.model_dump_json()) > 12000:
            raise ValueError("首轮观察每包最多12000字符，请拆分提交")
        with db.session() as session:
            session.connection().exec_driver_sql("BEGIN IMMEDIATE")
            job = get(session, request_id)
            owned(job, payload.claim_token)
            ids = [item.image_id for item in payload.items]
            if len(set(ids)) != len(ids) or not set(ids) <= set(job.asset_ids):
                raise ValueError("独立观察需唯一且属于本请求的图片版本")
            if not blind_enabled(job):
                raise ValueError("旧请求未启用阶段隔离，请新建请求")
            saved = []
            for item in payload.items:
                if current_observation(session, job, item.image_id):
                    raise ValueError("首轮观察已经封存，不能覆盖；后续变化写进最终复核及修改理由")
                if not item.observation.strip() or not item.evidence_scope.strip() or any(
                        not e.region.strip() or not e.observation.strip() for e in item.evidence):
                    raise ValueError("独立观察需有非空的可见内容、区域和证据范围")
                asset = session.get(Asset, item.image_id)
                if asset.sha256 != job.outputs["_review_scope"]["image_sha256"].get(item.image_id):
                    raise ValueError("图片版本与请求冻结的内容不符，请新建请求")
                safe_asset_path(asset, db)
                row = ReviewObservation(id=new_id("observation"), request_id=job.id,
                    claim_id=job.outputs["_review_claim"]["claim_id"], image_id=item.image_id,
                    content=item.model_dump(), source_sha256=asset.sha256)
                session.add(row)
                saved.append({"image_id": item.image_id, "observation_id": row.id})
            job.outputs = {**job.outputs, "_progress": {**job.outputs.get("_progress", {}), "phase": "independent_observation",
                "updated_at": now(), "message": "已封存首轮观察，尚未读取已有模型意见；观察不能覆盖"}}
            return {"items": saved, "immutable": True, "context_revealed": False}

    @app.post("/api/review-requests/{request_id}/context")
    def reveal_context(request_id: str, payload: RevealContext):
        with db.session() as session:
            session.connection().exec_driver_sql("BEGIN IMMEDIATE")
            job = get(session, request_id)
            owned(job, payload.claim_token)
            if len(set(payload.image_ids)) != len(payload.image_ids) or not set(payload.image_ids) <= set(job.asset_ids):
                raise ValueError("核对范围必须为本请求内唯一图片版本")
            from .db import BatchAssessment
            scope_meta = job.outputs.get("_review_scope", {})
            cross_ids = set(scope_meta.get("cross_batch_assessment_ids", []))
            cur_batch_id = job.plan.get("batch_id")

            def _decorate_assessment(a: Assessment) -> dict:
                d = row_dict(a)
                is_cross = a.id in cross_ids
                src_batch_id = None
                src_batch_name = None
                if is_cross:
                    # Prefer explicit BatchAssessment record from another batch, else generation_job_id -> BatchJob
                    ba = session.scalar(
                        select(BatchAssessment).where(
                            BatchAssessment.assessment_id == a.id,
                            BatchAssessment.batch_id != cur_batch_id,
                        ).order_by(BatchAssessment.used_at.desc())
                    )
                    if ba:
                        src_batch_id = ba.batch_id
                    else:
                        gen_jid = (a.provenance or {}).get("generation_job_id")
                        if gen_jid:
                            bj = session.get(BatchJob, gen_jid)
                            if bj:
                                src_batch_id = bj.batch_id
                    if src_batch_id:
                        rb = session.get(ReviewBatch, src_batch_id)
                        src_batch_name = rb.name if rb else None
                else:
                    src_batch_id = cur_batch_id
                    if cur_batch_id:
                        rb = session.get(ReviewBatch, cur_batch_id)
                        src_batch_name = rb.name if rb else None
                d["cross_batch"] = is_cross
                d["source_batch_id"] = src_batch_id
                d["source_batch_name"] = src_batch_name
                return d

            output = []
            for key in payload.image_ids:
                first = current_observation(session, job, key)
                if blind_enabled(job) and first is None:
                    raise ValueError("先实际看图并封存该图独立观察，才能读取前置结果")
                if first:
                    first.context_revealed_at = first.context_revealed_at or now()
                output.append({"image_id": key, "independent_observation": row_dict(first) if first else None,
                    "assessments": [_decorate_assessment(a) for a in frozen_assessments(session, job, key)]})
            job.outputs = {**job.outputs, "_progress": {**job.outputs.get("_progress", {}), "phase": "cross_check",
                "updated_at": now(), "message": "已解锁所选图片的冻结结果，正在逐条核对"}}
            return {"request_id": job.id, "items": output, "phase": "cross_check"}

    @app.post("/api/review-requests/{request_id}/progress")
    def update(request_id: str, payload: UpdateReview):
        with db.session() as session:
            session.connection().exec_driver_sql("BEGIN IMMEDIATE")
            job = get(session, request_id)
            owned(job, payload.claim_token)
            if not set(payload.viewed_image_ids) <= set(job.asset_ids) or payload.image_id and payload.image_id not in job.asset_ids:
                raise ValueError("进度图片超出请求范围")
            previous = job.outputs.get("_progress", {})
            asset = session.get(Asset, payload.image_id) if payload.image_id else None
            job.outputs = {**job.outputs, "_progress": {**previous, "phase": payload.phase,
                "image_id": payload.image_id, "image_name": asset.name if asset else None,
                "viewed_ids": sorted(set(previous.get("viewed_ids", [])) | set(payload.viewed_image_ids)),
                "message": payload.message, "updated_at": now()}}
            job.updated_at = now()
            return job_progress(session, job)

    @app.post("/api/review-requests/{request_id}/results")
    def save_results(request_id: str, payload: ReviewResult):
        review = validate_review(payload.review)
        if review.get("schema_version") != "visual-review-v2" or len(json.dumps(review, ensure_ascii=False)) > 12000:
            raise ValueError("请求结果须为visual-review-v2，每包最多12000字符")
        for item in review["items"]:
            if item["saw_images"] and (not item["observation"].strip() or not (item["evidence_scope"] or review["evidence_scope"]).strip()):
                raise ValueError("逐图声明已看图时，需要可核对的观察及看图范围")
            if not item["saw_images"] and not item["needs_review"]:
                raise ValueError("未看图条目必须保留待复核标记")
        with db.session() as session:
            session.connection().exec_driver_sql("BEGIN IMMEDIATE")
            job = get(session, request_id)
            owned(job, payload.claim_token)
            if review["job_id"] != job.id or not set(review["image_ids"]) <= set(job.asset_ids):
                raise ValueError("结论的任务或图片超出请求范围")
            claim = job.outputs["_review_claim"]
            review = agent_identity(review, name=claim["agent"], reviewer_id=claim.get("reviewer_id"),
                                    prior_exposure=claim.get("prior_exposure", "unknown"))
            if not blind_enabled(job):
                review["independence"] = "unknown"
            if blind_enabled(job):
                for item in review["items"]:
                    if not item["saw_images"]:
                        continue
                    first = current_observation(session, job, item["image_id"])
                    if not first or item.get("independent_observation_id") != first.id:
                        raise ValueError("最终复核须引用本次接单已封存的独立观察ID")
                    safe_asset_path(session.get(Asset, item["image_id"]), db)
                    if not item["conflicts"].strip():
                        raise ValueError("分歧字段必须明确填写，可写未发现分歧或无法核对，不要求制造冲突")
                    if item["observation"] != first.content["observation"] and not item.get("revision_reason", "").strip():
                        raise ValueError("改变首轮观察时必须保留修改理由，不能静默覆盖")
                    previous = {a.id: a for a in frozen_assessments(session, job, item["image_id"])}
                    if previous and (not first.context_revealed_at or not item["claim_checks"]):
                        raise ValueError("存在前置结果时先解锁核对，并提交逐条证据；不以空分歧冒充核对")
                    for check in item["claim_checks"]:
                        if check["assessment_id"] not in previous:
                            raise ValueError("核对引用不属于该图片的冻结评测记录")
                        if any(not check[k].strip() for k in ("claim", "region", "evidence")):
                            raise ValueError("逐条核对需有具体主张、区域和证据")
            row = AgentReview(id=new_id("review"), job_id=job.id, content=review)
            session.add(row)
            previous = job.outputs.get("_progress", {})
            done = set(previous.get("completed_ids", [])) | {item["image_id"] for item in review["items"] if item["saw_images"]}
            job.completed = len(done)
            job.outputs = {**job.outputs, "review.reviews": [*job.outputs.get("review.reviews", []), row.id],
                "_progress": {**previous, "phase": "saving", "completed_ids": sorted(done),
                    "viewed_ids": sorted(set(previous.get("viewed_ids", [])) | done),
                    "message": f"已保存{len(done)}/{len(job.asset_ids)}个版本的逐图视觉结论", "updated_at": now()}}
            job.updated_at = now()
            return {"review_id": row.id, "completed": job.completed, "total": job.total}

    @app.post("/api/review-requests/{request_id}/finish")
    def finish(request_id: str, payload: FinishReview):
        with db.session() as session:
            session.connection().exec_driver_sql("BEGIN IMMEDIATE")
            job = get(session, request_id)
            owned(job, payload.claim_token)
            job.status = "completed" if job.completed == job.total else "partial_failed"
            job.active_node, job.updated_at = None, now()
            job.outputs = {**job.outputs, "_progress": {**job.outputs["_progress"], "phase": job.status, "updated_at": now()}}
            run = session.scalar(select(NodeRun).where(NodeRun.job_id == job.id))
            run.status, run.finished_at = job.status, now()
            run.output = {"reviews": job.outputs.get("review.reviews", [])}
            return {"id": job.id, "status": job.status, "completed": job.completed, "total": job.total}

    @app.post("/api/review-requests/{request_id}/reset")
    def reset(request_id: str):
        with db.session() as session:
            session.connection().exec_driver_sql("BEGIN IMMEDIATE")
            job = get(session, request_id)
            if job.status not in ACTIVE_REVIEW:
                raise ValueError("已结束的请求请新建；不重置历史结论")
            job.outputs = {k: v for k, v in job.outputs.items() if k != "_review_claim"}
            job.outputs["_progress"] = {**job.outputs.get("_progress", {}), "phase": "awaiting_agent",
                "agent": None, "message": "已重新交接，原接单凭据失效；已保存结论保留", "updated_at": now()}
            job.status, job.updated_at = "awaiting_agent", now()
            # Reassign to a new dict so SQLAlchemy records the JSON update.
            job.outputs = dict(job.outputs)
            return {"id": job.id, "status": job.status}

    @app.delete("/api/review-requests/{request_id}")
    def delete_request(request_id: str):
        with db.session() as session:
            session.connection().exec_driver_sql("BEGIN IMMEDIATE")
            job = get(session, request_id)
            batch_id = job.plan.get("batch_id")
            for obs in list(session.scalars(select(ReviewObservation).where(ReviewObservation.request_id == job.id))):
                session.delete(obs)
            for rev in list(session.scalars(select(AgentReview).where(AgentReview.job_id == job.id))):
                session.delete(rev)
            for run in list(session.scalars(select(NodeRun).where(NodeRun.job_id == job.id))):
                session.delete(run)
            cleaned_empty_batch = False
            link = session.get(BatchJob, job.id)
            if link:
                linked_batch_id = link.batch_id
                session.delete(link)
                session.flush()
                remaining_jobs = session.scalar(select(BatchJob.job_id).where(BatchJob.batch_id == linked_batch_id))
                if not remaining_jobs:
                    batch = session.get(ReviewBatch, linked_batch_id)
                    if batch and not batch.deleted_at:
                        batch.deleted_at = now()
                        cleaned_empty_batch = True
            session.delete(job)
        # Clean up any temporary dispatch files for this request
        runs_dir = settings.runtime / "runs"
        for pattern in (f"dispatch_{request_id}.*", f"dispatch_status_{request_id}.json"):
            for fp in runs_dir.glob(pattern):
                try:
                    fp.unlink(missing_ok=True)
                except OSError:
                    pass
        return {"deleted": True, "id": request_id, "batch_id": batch_id, "cleaned_empty_batch": cleaned_empty_batch}

    @app.get("/api/agents/detect")
    def list_local_agents():
        return {"agents": detect_local_agents()}

    @app.post("/api/agents/focus")
    def focus_local_agent(payload: FocusAgent):
        agents = detect_local_agents()
        target = next((a for a in agents if a["id"] == payload.agent_id), None)
        if not target or not target["available"] or not target.get("supports_focus"):
            raise ValueError(f"目标桌面端未检测到或不支持切换窗口：{payload.agent_id}")
        spec = next((s for s in LOCAL_AGENT_SPECS if s.get("desktop_id") == payload.agent_id or s["id"] == payload.agent_id), None)
        if not spec:
            raise ValueError(f"未知桌面端：{payload.agent_id}")
        result = _focus_desktop_window(spec, target.get("executable"))
        return {"agent_id": payload.agent_id, "agent_label": target["label"], **result}

    @app.post("/api/review-requests/{request_id}/dispatch")
    def dispatch_to_agent(request_id: str, payload: DispatchReview):
        agents = {item["id"]: item for item in detect_local_agents()}
        target = agents.get(payload.agent_id)
        if not target or not target["available"]:
            raise ValueError(f"本机未检测到 {payload.agent_id}，请先安装或改用复制指令")
        if not target["supports_dispatch"]:
            raise ValueError(f"{target['label']} 暂不支持命令行直接派发，请点击复制指令后粘贴到对话框")
        if payload.launch_mode == "background" and not target["supports_background"]:
            raise ValueError(f"{target['label']} 仅支持终端窗口模式派发")
        with db.session() as session:
            job = get(session, request_id)
            if job.status not in ACTIVE_REVIEW:
                raise ValueError("该复核请求已结束或已取消，请新建请求后再派发")
            text = prompt(job)
        prompt_file = settings.runtime / "runs" / f"dispatch_{request_id}.txt"
        prompt_file.parent.mkdir(parents=True, exist_ok=True)
        prompt_file.write_text(text, encoding="utf-8")
        log_file = settings.runtime / "logs" / f"dispatch_{request_id}_{payload.agent_id}.log"
        log_file.parent.mkdir(parents=True, exist_ok=True)
        status_file = settings.runtime / "runs" / f"dispatch_status_{request_id}.json"
        if status_file.exists():
            try:
                status_file.unlink()
            except OSError:
                pass
        exe = target["executable"]
        pid = None
        if os.name == "nt" and payload.launch_mode == "terminal":
            ps_script = settings.runtime / "runs" / f"dispatch_{request_id}.ps1"
            ps_prompt = str(prompt_file).replace("'", "''")
            ps_exe = exe.replace("'", "''")
            ps_root = str(settings.root).replace("'", "''")
            ps_log = str(log_file).replace("'", "''")
            ps_status = str(status_file).replace("'", "''")
            ps_agent_label = target["label"].replace("'", "''")
            invoke_map = {
                "codex": f"& '{ps_exe}' $prompt",
                "claude": f"& '{ps_exe}' $prompt",
                "gemini": f"& '{ps_exe}' -i $prompt",
                "dsh": f"& '{ps_exe}' $prompt",
                "opencode": f"& '{ps_exe}' $prompt",
                "agy": f"& '{ps_exe}' $prompt",
            }
            cmd_line = invoke_map.get(payload.agent_id, f"& '{ps_exe}' $prompt")
            ps_script.write_text(
                f"[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n"
                f"Set-Location -LiteralPath '{ps_root}'\n"
                f"$prompt = Get-Content -LiteralPath '{ps_prompt}' -Raw -Encoding UTF8\n"
                f"Write-Host '=== Frame 视觉复核派发 -> {ps_agent_label} ({request_id}) ===' -ForegroundColor Yellow\n"
                f"$global:LASTEXITCODE = 0\n"
                f"{cmd_line} 2>&1 | Tee-Object -FilePath '{ps_log}'\n"
                f"$exitCode = if ($null -eq $LASTEXITCODE) {{ 0 }} else {{ [int]$LASTEXITCODE }}\n"
                f"if ($exitCode -ne 0) {{\n"
                f"  $tail = ''\n"
                f"  if (Test-Path -LiteralPath '{ps_log}') {{\n"
                f"    $tail = ((Get-Content -LiteralPath '{ps_log}' -Tail 8 -Encoding UTF8) -join \"`n\").Trim()\n"
                f"  }}\n"
                f"  @{{ agent = '{ps_agent_label}'; exit_code = $exitCode; tail = $tail; log_file = '{ps_log}' }} | ConvertTo-Json -Compress | Set-Content -LiteralPath '{ps_status}' -Encoding UTF8\n"
                f"  Write-Host \"`n[Frame] {ps_agent_label} 启动或运行异常退出（退出码 $exitCode），网页端已同步显示错误，可改用复制指令粘贴给桌面端 Agent。\" -ForegroundColor Red\n"
                f"}}\n",
                encoding="utf-8-sig",
            )
            proc = subprocess.Popen(
                ["powershell", "-NoExit", "-ExecutionPolicy", "Bypass", "-File", str(ps_script)],
                cwd=settings.root,
                creationflags=subprocess.CREATE_NEW_CONSOLE,
            )
            pid = proc.pid
        else:
            bg_args = {
                "codex": [exe, "exec", "--cd", str(settings.root), "-"],
                "claude": [exe, "-p", "-"],
                "gemini": [exe, "-p", text],
                "dsh": [exe, text],
            }.get(payload.agent_id, [exe, text])
            stdin_handle = prompt_file.open("rb") if bg_args[-1] == "-" else subprocess.DEVNULL
            log_handle = log_file.open("wb")
            try:
                proc = subprocess.Popen(
                    bg_args,
                    cwd=settings.root,
                    stdin=stdin_handle,
                    stdout=log_handle,
                    stderr=subprocess.STDOUT,
                    creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
                )
                pid = proc.pid
            finally:
                if stdin_handle is not subprocess.DEVNULL:
                    stdin_handle.close()
                log_handle.close()
            def _watch_bg(p=proc, lf=log_file, sf=status_file, lbl=target["label"]):
                code = p.wait()
                if code != 0:
                    tail = ""
                    try:
                        lines = lf.read_text(encoding="utf-8", errors="ignore").splitlines()
                        tail = "\n".join(lines[-8:]).strip()
                    except OSError:
                        pass
                    try:
                        sf.write_text(json.dumps({"agent": lbl, "exit_code": code, "tail": tail, "log_file": str(lf)}, ensure_ascii=False), encoding="utf-8")
                    except OSError:
                        pass
            threading.Thread(target=_watch_bg, daemon=True).start()
        with db.session() as session:
            job = get(session, request_id)
            prev = job.outputs.get("_progress", {})
            job.outputs = {
                **job.outputs,
                "_progress": {
                    **prev,
                    "dispatched_agent": target["label"],
                    "dispatched_mode": payload.launch_mode,
                    "dispatched_pid": pid,
                    "dispatched_at": now(),
                    "message": f"已派发给 {target['label']}（{'新终端窗口' if payload.launch_mode == 'terminal' else '后台运行'}），等待 Agent 接单看图…",
                    "updated_at": now(),
                },
            }
            job.updated_at = now()
        return {
            "dispatched": True,
            "agent_id": payload.agent_id,
            "agent_label": target["label"],
            "launch_mode": payload.launch_mode,
            "pid": pid,
            "prompt_file": str(prompt_file),
            "log_file": str(log_file) if payload.launch_mode == "background" else None,
        }
