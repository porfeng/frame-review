"""Machine-bound runtime calibration; GPU work runs only in the normal worker."""
from __future__ import annotations

import csv
import ctypes
import io
import json
import os
import platform
import shutil
import subprocess
import time
from pathlib import Path

from .core import stable_hash
from .db import now, new_id

_probe_cache = None


def detect_hardware(refresh=False):
    global _probe_cache
    if not refresh and _probe_cache and time.monotonic() - _probe_cache[0] < 30:
        return _probe_cache[1]
    memory = None
    if os.name == "nt":
        class Memory(ctypes.Structure):
            _fields_ = [("length", ctypes.c_ulong), ("load", ctypes.c_ulong)] + [
                (key, ctypes.c_ulonglong) for key in ("total", "available", "page", "free_page", "virtual", "free_virtual", "extended")]
        status = Memory()
        status.length = ctypes.sizeof(status)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            memory = {"total_mb": status.total // 1048576, "available_mb": status.available // 1048576}
    else:
        try:
            memory = {"total_mb": os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE") // 1048576}
        except (ValueError, OSError, AttributeError):
            pass
    gpus, error = [], None
    executable = shutil.which("nvidia-smi")
    if executable:
        try:
            result = subprocess.run([executable, "--query-gpu=index,uuid,name,memory.total,memory.free,driver_version",
                "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=8,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0, check=True)
            for row in csv.reader(io.StringIO(result.stdout)):
                index, uuid, name, total, free, driver = [x.strip() for x in row]
                gpus.append({"index": int(index), "uuid": uuid, "name": name,
                    "total_mb": int(total), "free_mb": int(free), "driver": driver})
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            error = type(exc).__name__
    identity = {"host": platform.node(), "system": platform.system(), "cpu": platform.processor(),
        "ram": (memory or {}).get("total_mb"), "gpus": [{k: g[k] for k in ("uuid", "total_mb", "driver")} for g in gpus]}
    value = {"machine_id": stable_hash(identity), "cpu": platform.processor() or platform.machine(),
        "memory": memory, "gpus": gpus, "detection_error": error,
        "recommendation": "local" if gpus else "cpu_or_external", "checked_at": now()}
    _probe_cache = (time.monotonic(), value)
    return value


def environment_signature(settings, model_id, options):
    from .adapters import MODEL_FILES
    if model_id in {"qwen", "qinsight"}:
        files = [settings.models / p for p in MODEL_FILES[model_id]]
        files.append(Path(options["llama_executable"]))
    else:
        folder = settings.models / {"qrealign": "qrealign_mini", "topiq_nr": "topiq_nr", "framelite": "FrameLite", "aesthetic_predictor": "aesthetic_predictor_v25"}[model_id]
        files = sorted(p for p in folder.rglob("*") if p.is_file())
    versions = []
    for path in files:
        try:
            stat = path.stat()
            versions.append([str(path.resolve()), stat.st_size, stat.st_mtime_ns])
        except OSError:
            versions.append([str(path), "missing"])
    return stable_hash({"machine": detect_hardware()["machine_id"], "files": versions,
        "context": options.get("gguf_context"), "device": options.get("effective_device", options.get("device"))})


def read_profiles(settings):
    try:
        return json.loads((settings.runtime / "hardware-profiles.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"profiles": {}}


def effective_profiles(settings, options):
    if not options.get("hardware_auto_enabled"):
        return {}
    return {model: record["profile"] for model, record in read_profiles(settings).get("profiles", {}).items()
        if model in {"qwen", "qinsight"} and record.get("success") and record.get("signature") == environment_signature(settings, model, options)}


def atomic_json(path, value):
    temp = path.with_name(path.name + "." + new_id("write") + ".tmp")
    try:
        temp.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def memory_failure(error):
    text = str(error).lower()
    return isinstance(error, MemoryError) or any(s in text for s in (
        "out of memory", "cuda_error_out_of_memory", "failed to allocate", "cannot allocate memory", "cuda malloc"))


def calibrate(settings, manager, models, preference, progress):
    from PIL import Image, ImageDraw
    from .adapters import runtime_options
    options = runtime_options(settings)
    if options["usage_mode"] != "local":
        raise ValueError("本机配置测试只允许本地模式；请勿从历史任务绕过使用方式限制")
    hardware = detect_hardware(refresh=True)
    results = {}
    stored = read_profiles(settings)
    # Maximum normal chat image side, not a reduced-resolution speed test.
    image = Image.new("RGB", (1536, 1152), "#b9c8cf")
    draw = ImageDraw.Draw(image)
    draw.rectangle((500, 200, 1000, 1050), fill="#283f37")
    draw.ellipse((620, 100, 870, 350), fill="#c79678")
    try:
        manager.close()
        for index, model in enumerate(models):
            progress(index, len(models), model)
            start = time.monotonic()
            attempts = []
            result = {"model_id": model, "success": False, "tested_at": now(), "sample": "synthetic RGB 1536x1152",
                "max_tokens": 128, "note": "运行兼容性短测，不是照片质量评测；不保证所有长输出或双图峰值都适用"}
            if options["effective_device"].startswith("cuda") and not hardware["gpus"]:
                result["error"] = "未检测到可用NVIDIA设备，请选择CPU精简或外部模式；未擅自更换设备"
                results[model] = result
                continue
            for margin in ([1024, 1536, 2048] if preference == "stable" else [512, 1024, 1536]):
                profile = {"gpu_layers": "auto", "flash_attention": "on", "fit_target_mb": margin}
                try:
                    manager.close()
                    manager.profile_overrides = {model: profile}
                    task = {"qwen": "detailed_aesthetics", "qinsight": "detailed_quality", "qrealign": "aesthetic_score", "aesthetic_predictor": "aesthetic_score",
                            "topiq_nr": "technical_quality", "framelite": "crop_proposal"}[model]
                    response = manager.run(model, image, task, {"max_tokens": 128})
                    if model in {"qwen", "qinsight"} and not response.get("text", "").strip():
                        raise ValueError("模型没有返回文字，不能标记验证成功")
                    result.update(success=True, profile=profile if model in {"qwen", "qinsight"} else {"device": options["effective_device"]},
                        signature=environment_signature(settings, model, options), attempts=[*attempts, {"margin_mb": margin, "success": True}])
                    break
                except Exception as exc:
                    attempts.append({"margin_mb": margin, "error": str(exc)[:800]})
                    result.update(error=str(exc)[:800], attempts=attempts)
                    if model not in {"qwen", "qinsight"} or not memory_failure(exc):
                        break
                finally:
                    manager.close()
                    manager.profile_overrides = {}
            result["seconds"] = round(time.monotonic() - start, 3)
            if result["success"]:
                result.pop("error", None)
                stored.setdefault("profiles", {})[model] = result
            results[model] = result
        progress(len(models), len(models), "saving")
        stored.update(machine_id=hardware["machine_id"], preference=preference, updated_at=now(), last_results=results)
        atomic_json(settings.runtime / "hardware-profiles.json", stored)
        if any(r.get("success") for r in results.values()):
            config_path = settings.runtime / "settings.json"
            config = json.loads(config_path.read_text(encoding="utf-8")) if config_path.exists() else {}
            config["hardware_auto_enabled"] = True
            atomic_json(config_path, config)
        progress(len(models), len(models), "completed")
        return {"hardware": hardware, "results": results, "saved": any(r.get("success") for r in results.values())}
    finally:
        image.close()
        manager.close()
        manager.profile_overrides = {}
