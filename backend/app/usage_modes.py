"""User-selected execution boundaries; these modes never choose a cloud provider."""
from __future__ import annotations

MODES = {
    "local": {"id": "local", "label": "本地模型", "default_preset": "both",
        "description": "按需选择本地评分、文字点评和裁剪节点，沿用已保存的推理设备。",
        "allowed_models": ["topiq_nr", "qrealign", "aesthetic_predictor", "framelite", "qwen", "qinsight"]},
    "cpu": {"id": "cpu", "label": "CPU精简", "default_preset": "quality",
        "description": "使用CPU，默认只评画质；可选Mini／AP审美和FrameLite，禁用本地详细点评。速度需实测。",
        "allowed_models": ["topiq_nr", "qrealign", "aesthetic_predictor", "framelite"]},
    "external": {"id": "external", "label": "外部视觉Agent", "default_preset": "report",
        "description": "不启动本地模型。导入照片后由有视觉能力的Agent看图，通过本地接口保存结论并导出。",
        "allowed_models": []},
}


def validate_mode_model(options, model_id, params=None):
    mode = options.get("usage_mode", "local")
    if mode not in MODES:
        raise ValueError("使用方式只支持 local、cpu、external")
    if model_id is None:
        return
    if model_id not in MODES[mode]["allowed_models"]:
        raise ValueError(f"{MODES[mode]['label']}模式不允许启动本地模型 {model_id}；请切换使用方式后重试")
    if mode == "cpu" and model_id == "qrealign" and (params or {}).get("size", "mini") != "mini":
        raise ValueError("CPU精简模式只提供Q-ReAlign Mini；Lite/Pro请切换本地模型模式")


def validate_mode_plan(options, plan):
    from .plans import REGISTRY
    for node in plan.nodes:
        validate_mode_model(options, REGISTRY[node.type]["model"], node.params)


def setup_advice(hardware, models, current_mode):
    """Read-only guidance. Inventory is not a runtime compatibility test."""
    from .core import stable_hash
    from .plans import REGISTRY
    ready = [row["id"] for row in models if row["state"] == "ready_to_validate"]
    gpus = hardware.get("gpus", [])
    small = [key for key in MODES["cpu"]["allowed_models"] if key in ready]
    if not gpus:
        recommended, reason = "external", "no_supported_gpu"
        message = "未检测到当前支持的 NVIDIA GPU，建议切到 external 外部Agent模式。也可选择 CPU精简，先用少量图片测试已准备的小模型。"
        if not ready:
            message += "当前本地模型尚未准备好；导入、手动画框和报告仍可使用。"
    elif not ready:
        recommended, reason = "external", "models_unavailable"
        message = "本地模型文件或运行依赖尚未准备好，建议先用 external 外部Agent模式；导入、手动画框和报告不需要模型权重。"
    elif max(gpu["total_mb"] for gpu in gpus) < 6144:
        recommended, reason = ("cpu" if small else "external"), "limited_vram"
        message = "检测到的最大显存不足6GB，建议先用CPU精简或外部Agent；这是保守建议，不代表本地模型一定无法运行。"
    else:
        recommended, reason = "local", "local_candidate"
        message = "检测到 NVIDIA GPU 且有本地模型已准备，可按需选择本地节点；需要时先短测并保存本机配置。"
    capabilities = [{"type": key, "label": spec["label"], "model": spec["model"],
        "available_in_current_mode": spec["model"] in MODES[current_mode]["allowed_models"] and spec["model"] in ready,
        "ready_to_test": spec["model"] in ready}
        for key, spec in REGISTRY.items() if spec["model"]]
    return {"id": stable_hash({"machine": hardware["machine_id"], "reason": reason, "ready": sorted(ready)}),
        "machine_id": hardware["machine_id"], "current_mode": current_mode,
        "recommended_mode": recommended, "reason": reason, "message": message,
        "ready_models": ready, "cpu_candidates": small, "model_capabilities": capabilities,
        "model_blockers": [{"id": row["id"], "label": row["label"],
            "reasons": [*row["missing"], *row["missing_packages"], *row["runtime_notes"]]}
            for row in models if row["id"] not in ready],
        "hardware": hardware, "automatic_changes": False,
        "configuration_scope": "本项目服务共享使用方式；不同电脑应各自选择并重新短测，不提供按用户隔离的运行模式。",
        "limitations": ["目前GPU探测只覆盖NVIDIA，未检出不等于电脑没有其他品牌GPU；检测失败时也可手动选择。",
            "文件和依赖就绪不代表加载或速度已验证；可用显存随其他程序变化。",
            "external连接有看图工具的外部Agent；程序内直连云模型API尚未接入，不会自动启动Agent或付费调用。"]}
