from __future__ import annotations

from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


class NodeSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(pattern=r"^[a-zA-Z][a-zA-Z0-9_-]{0,63}$")
    type: str
    inputs: dict[str, str] = Field(default_factory=dict)
    model_ids: list[str] = Field(default_factory=list)
    after: list[str] = Field(default_factory=list)
    params: dict[str, Any] = Field(default_factory=dict)
    cache_policy: Literal["reuse", "refresh"] = "reuse"


class Scope(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["selected_images", "selected_groups"] = "selected_images"
    image_ids: list[str] = Field(default_factory=list)
    group_ids: list[str] = Field(default_factory=list, description="仅兼容历史 JSON；新任务必须为空")
    crop_ids: list[str] = Field(default_factory=list)
    input_policy: Literal["current", "as_selected"] = "current"


class Plan(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(default="自定义评审", max_length=160)
    batch_id: str | None = None
    scope: Scope
    nodes: list[NodeSpec] = Field(min_length=1, max_length=40)
    requested_outputs: list[str] = Field(default_factory=list)


# All node contracts are explicit. Input dependencies never silently enable a scoring model.
REGISTRY = {
    "human_review": {"label": "人工图片核查", "model": None, "inputs": {"images": "images"}, "outputs": {"reviews": "agent_reviews"}, "category": "system", "description": "专用人工核查接口保存本机用户声明，不运行模型"},
    "external_review": {"label": "外部Agent看图复核", "model": None, "inputs": {"images": "images"}, "outputs": {"reviews": "agent_reviews"}, "category": "system", "description": "由Codex/DSH接单看图，页面接收进度和结论"},
    "configure_runtime": {"label": "本机自动配置", "model": None, "inputs": {}, "outputs": {"configuration": "configuration"}, "category": "system", "description": "专用硬件配置接口使用；不评审照片"},
    "auto_prepare_inputs": {"label": "自动整理评测输入", "model": None, "inputs": {"images": "images"}, "outputs": {"images": "images", "manifest": "artifact"}, "category": "prepare", "description": "程序自动判断方向/扫描边框并生成副本；不确定项保留画面并标记，参考图单列"},
    "inspect_inputs": {"label": "检查评测输入", "model": None, "inputs": {"images": "images"}, "outputs": {"preparations": "preparations"}, "category": "prepare", "description": "方向匹配、扫描边框建议及类型检查；不打分"},
    "standardize_inputs": {"label": "生成标准化输入", "model": None, "inputs": {"images": "images"}, "outputs": {"images": "images", "manifest": "artifact"}, "category": "prepare", "description": "按已确认的方向/有效区域生成 sRGB 评测副本，联系表单列"},
    "technical_quality": {"label": "技术画质", "model": "topiq_nr", "inputs": {"images": "images"}, "outputs": {"assessments": "assessments"}, "category": "score", "description": "TOPIQ-NR 整体技术画质总分"},
    "aesthetic_score": {"label": "整体审美", "model": "qrealign", "inputs": {"images": "images"}, "outputs": {"assessments": "assessments"}, "category": "score", "description": "Q-ReAlign，Mini / Lite / Pro 可选"},
    "aesthetic_predictor_score": {"label": "AP V2.5 整体审美", "model": "aesthetic_predictor", "inputs": {"images": "images"}, "outputs": {"assessments": "assessments"}, "category": "score", "description": "SigLIP + Aesthetic Predictor V2.5；原始1–10分，显示乘10；不与Q-ReAlign直接比较或平均"},
    "crop_predictor_recheck": {"label": "AP V2.5 裁剪审美复评", "model": "aesthetic_predictor", "inputs": {"images": "images"}, "outputs": {"assessments": "assessments"}, "category": "score", "description": "使用AP给实际候选补分；比较原图时使用同模型基线"},
    "detailed_quality": {"label": "可选技术诊断", "model": "qinsight", "inputs": {"images": "images"}, "outputs": {"assessments": "assessments"}, "category": "detail", "description": "Q-Insight：可选补充，通常比Qwen慢；按需检查技术问题"},
    "detailed_aesthetics": {"label": "文字点评（推荐）", "model": "qwen", "inputs": {"images": "images"}, "outputs": {"assessments": "assessments"}, "category": "detail", "description": "首推Qwen说明可见事实、优点和取舍，不给数值评分"},
    "crop_proposal": {"label": "裁剪建议", "model": "framelite", "inputs": {"images": "images"}, "outputs": {"boxes": "boxes"}, "category": "crop", "description": "FrameLite 只出框，独立运行不打分"},
    "crop_preview": {"label": "裁剪预览", "model": None, "inputs": {"images": "images", "boxes": "boxes"}, "outputs": {"renditions": "images"}, "category": "crop", "description": "按真实框生成候选图；不调用模型"},
    "crop_aesthetic_recheck": {"label": "裁剪审美复评", "model": "qrealign", "inputs": {"images": "images"}, "outputs": {"assessments": "assessments"}, "category": "score", "description": "只给候选补分，前后比较可复用原图基线"},
    "crop_quality_recheck": {"label": "裁剪画质复检", "model": "topiq_nr", "inputs": {"images": "images"}, "outputs": {"assessments": "assessments"}, "category": "score", "description": "实际候选画质，与原图分开保存"},
    "crop_explanation": {"label": "裁剪取舍解释", "model": "qwen", "inputs": {"images": "images"}, "outputs": {"assessments": "assessments"}, "category": "detail", "description": "Qwen 看实际原图与裁剪图，说明构图取舍，不打分"},
    "export_crops": {"label": "复制导出图片", "model": None, "inputs": {"images": "images"}, "outputs": {"manifest": "artifact"}, "category": "export", "description": "复制指定候选到新目录，保留源图"},
    "export_report": {"label": "报告与图表", "model": None, "inputs": {"images": "images"}, "outputs": {"report": "artifact"}, "category": "export", "description": "可排序离线选片表、评分总表、完整评语与JSON；不重跑模型"},
}


def validate_plan(plan: Plan) -> dict:
    if plan.scope.type != "selected_images" or plan.scope.group_ids:
        raise ValueError("分类功能已移除，请直接选择图片创建任务")
    known: dict[str, str] = {"input.images": "images", "input.boxes": "boxes"}
    nodes = {node.id: node for node in plan.nodes}
    if len(nodes) != len(plan.nodes) or "input" in nodes:
        raise ValueError("节点 ID 必须唯一，不能使用保留名称 input")
    for node in plan.nodes:
        if node.type == "external_review" and len(plan.nodes) != 1:
            raise ValueError("外部复核须由专用接口独立创建，不混入本地worker流程")
        if node.type == "configure_runtime":
            if len(plan.nodes) != 1 or plan.scope.image_ids or set(node.params) != {"models", "preference"}:
                raise ValueError("本机配置需通过专用接口单独运行")
            if (node.params["preference"] not in {"stable", "speed"} or not isinstance(node.params["models"], list)
                    or not node.params["models"] or any(m not in {"qwen", "qinsight", "topiq_nr", "qrealign", "framelite", "aesthetic_predictor"} for m in node.params["models"])):
                raise ValueError("本机配置参数无效")
        if node.type not in REGISTRY:
            if node.type in {"scene_grouping", "composition_grouping", "deduplicate", "initial_screening", "candidate_selection", "export_groups", "semantic_tagging"}:
                raise ValueError("分类与组内推荐功能已移除，请重新选择评分、点评或裁剪节点")
            raise ValueError(f"未知节点：{node.type}")
        for port, kind in REGISTRY[node.type]["outputs"].items():
            known[f"{node.id}.{port}"] = kind
    dependencies = {}
    for node in plan.nodes:
        definition = REGISTRY[node.type]
        if set(node.inputs) != set(definition["inputs"]):
            raise ValueError(f"{node.id} 需要输入 {list(definition['inputs'])}")
        if any(ref not in nodes for ref in node.after):
            raise ValueError(f"{node.id} 的执行先后引用了未知节点")
        parents = set(node.after)
        for port, ref in node.inputs.items():
            if ref not in known or known[ref] != definition["inputs"][port]:
                raise ValueError(f"{node.id}.{port} 引用了不存在或类型不匹配的 {ref}")
            prefix = ref.split(".")[0]
            if prefix != "input":
                parents.add(prefix)
        if node.model_ids and node.model_ids != [definition["model"]]:
            raise ValueError(f"{node.id} 的模型路由无效，所需模型为 {definition['model']}")
        if definition["model"] == "qrealign" and node.params.get("size", "mini") not in {"mini", "lite", "pro"}:
            raise ValueError("Q-ReAlign 尺寸必须为 mini、lite 或 pro")
        if definition["model"] == "aesthetic_predictor" and "size" in node.params:
            raise ValueError("Aesthetic Predictor V2.5 不接受 Q-ReAlign 的尺寸参数")
        if node.type == "export_report":
            location = node.params.get("location", "project")
            if not isinstance(location, str) or location not in {"project", "source", "custom"}:
                raise ValueError("报告位置必须为 project、source 或 custom")
            if node.params.get("location") == "custom":
                dest_raw = node.params.get("destination")
                if not dest_raw:
                    raise ValueError("请指定报告目录")
                dest_path = Path(str(dest_raw)).expanduser()
                if dest_path.exists() and not dest_path.is_dir():
                    raise ValueError(f"报告目标路径是已存在的文件，请选择文件夹：{dest_raw}")
            for flag in ("include_original", "include_related"):
                if flag in node.params and not isinstance(node.params[flag], bool):
                    raise ValueError("报告版本开关必须为布尔值")
        if node.type == "auto_prepare_inputs":
            if set(node.params) - {"correct_orientation", "trim_scan_borders"} or any(
                    not isinstance(value, bool) for value in node.params.values()):
                raise ValueError("自动整理仅接受方向校正/扫描去框的布尔开关")
        dependencies[node.id] = parents
        if node.type.startswith("export_") and node.type != "export_report":
            dest_raw = node.params.get("destination")
            if not dest_raw:
                raise ValueError(f"{node.id} 必须明确导出目录")
            dest_path = Path(str(dest_raw)).expanduser()
            if dest_path.exists() and not dest_path.is_dir():
                raise ValueError(f"导出目标路径是已存在的文件，请选择文件夹：{dest_raw}")
    order, pending = [], dict(dependencies)
    while pending:
        available = [node_id for node_id, parents in pending.items() if parents <= set(order)]
        if not available:
            raise ValueError("节点计划存在循环依赖")
        # Prefer the last model when dependency order permits it.
        last_model = next((REGISTRY[nodes[k].type]["model"] for k in reversed(order)
                           if REGISTRY[nodes[k].type]["model"]), None)
        # Delay an independent scoring pass when its crop pass still waits on another model.
        # Once both inputs exist, original and crop scoring share one resident model.
        available_set = frozenset(available)
        def priority(key):
            model = REGISTRY[nodes[key].type]["model"]
            blocked_same_model = model and any(
                REGISTRY[nodes[other].type]["model"] == model and other not in available_set
                for other in pending)
            return (bool(blocked_same_model), model != last_model)
        available.sort(key=priority)
        chosen = available[0]
        order.append(chosen)
        pending.pop(chosen)
    for output in plan.requested_outputs:
        if output not in known:
            raise ValueError(f"未知请求输出 {output}")
    return {"valid": True, "order": order, "models": list(dict.fromkeys(
        REGISTRY[nodes[node_id].type]["model"] for node_id in order if REGISTRY[nodes[node_id].type]["model"])),
        "nodes": [{"id": node.id, "label": REGISTRY[node.type]["label"], "model": REGISTRY[node.type]["model"]} for node in plan.nodes],
        "warnings": ["模型评分与文字意见仅供参考；不自动淘汰照片或确认裁剪。"]}


def make_preset(name: str, image_ids: list[str], *, size: str = "mini", group_ids: list[str] | None = None,
                destination: str | None = None, aesthetic_model: str = "qrealign",
                aesthetic_models: list[str] | None = None) -> Plan:
    if group_ids:
        raise ValueError("分类功能已移除，请直接选择图片")
    chosen_aesthetic = list(dict.fromkeys(aesthetic_models)) if aesthetic_models else [aesthetic_model]
    if not chosen_aesthetic or any(m not in {"qrealign", "aesthetic_predictor"} for m in chosen_aesthetic):
        raise ValueError("审美模型必须为 qrealign 或 aesthetic_predictor")
    def node(identifier, kind, inputs=None, params=None):
        return NodeSpec(id=identifier, type=kind, inputs=inputs or {"images": "input.images"}, params=params or {})
    aesthetic_nodes = []
    recheck_nodes = []
    for idx, model in enumerate(chosen_aesthetic):
        if model == "aesthetic_predictor":
            nid = "aesthetic_ap" if len(chosen_aesthetic) > 1 else "aesthetic"
            rid = "recheck_ap" if len(chosen_aesthetic) > 1 else "recheck"
            aesthetic_nodes.append(node(nid, "aesthetic_predictor_score"))
            recheck_nodes.append(node(rid, "crop_predictor_recheck", {"images": "preview.renditions"}, {"compare_original": True}))
        else:
            nid = "aesthetic_qr" if len(chosen_aesthetic) > 1 else "aesthetic"
            rid = "recheck_qr" if len(chosen_aesthetic) > 1 else "recheck"
            aesthetic_nodes.append(node(nid, "aesthetic_score", params={"size": size}))
            recheck_nodes.append(node(rid, "crop_aesthetic_recheck", {"images": "preview.renditions"}, {"size": size, "compare_original": True}))
    presets = {
        "quality": [node("quality", "technical_quality")],
        "aesthetic": aesthetic_nodes,
        "both": [node("quality", "technical_quality"), *aesthetic_nodes],
        "crop": [node("box", "crop_proposal"), node("preview", "crop_preview", {"images": "input.images", "boxes": "box.boxes"})],
        "crop_score": [node("box", "crop_proposal"), node("preview", "crop_preview", {"images": "input.images", "boxes": "box.boxes"}), *recheck_nodes],
        "diagnose": [node("diagnose", "detailed_quality")],
        "detail": [node("detail", "detailed_aesthetics")],
        "report": [node("report", "export_report")],
        "export_images": [node("copy", "export_crops", params={"destination": destination})],
    }
    if name not in presets:
        raise ValueError("未知预设")
    return Plan(name=name, scope=Scope(image_ids=image_ids), nodes=presets[name])

