from datetime import datetime, timezone

from sqlalchemy import select

from .db import NodeRun
from .plans import REGISTRY

PHASES = {"preparing": "准备输入", "checking_model": "检查模型文件", "reading_image": "读取图片",
    "queued": "排队等待", "paused": "已暂停", "cancelled": "已取消", "failed": "失败",
    "partial_failed": "部分完成，仍有待复核项",
    "cached": "复用已保存结果",
    "independent_observation": "已封存独立看图观察",
    "cross_check": "核对已有模型结果",
    "loading_model": "加载模型", "inference": "模型推理", "processing": "处理中", "rendering": "生成裁剪候选",
    "calibrating": "本机配置短测", "awaiting_agent": "等待Agent接单", "viewing": "Agent正在看图",
    "writing": "Agent整理点评", "saving": "保存结论", "completed": "已完成"}


def seconds_since(value):
    if not value:
        return 0
    try:
        return max(0, int((datetime.now(timezone.utc) - datetime.fromisoformat(value)).total_seconds()))
    except (ValueError, TypeError):
        return 0


def job_progress(session, job):
    runs = list(session.scalars(select(NodeRun).where(NodeRun.job_id == job.id)))
    nodes = job.plan.get("nodes", [])
    current = next((n for n in nodes if n["id"] == job.active_node), None)
    live = job.outputs.get("_progress", {})
    finished = sum(r.status in {"completed", "partial_failed", "failed"} for r in runs)
    active = next((r for r in runs if r.node_id == job.active_node and r.status == "running"), None)
    fraction = min(1, job.completed / job.total) if active and job.total else 0
    external = any(n["type"] == "external_review" for n in nodes)
    if external:
        fraction = min(1, job.completed / job.total) if job.total else 0
        percent = fraction * 100
    else:
        percent = min(100, (finished + fraction) / max(1, len(nodes)) * 100)
    phase = live.get("phase", "preparing")
    if job.status in {"completed", "partial_failed", "failed", "cancelled", "paused", "queued", "awaiting_agent"}:
        phase = job.status
    return {"job_id": job.id, "status": job.status, "batch_id": job.plan.get("batch_id"),
        "node_id": job.active_node, "node_label": REGISTRY.get((current or {}).get("type"), {}).get("label", job.active_node or ""),
        "nodes_finished": finished, "nodes_total": len(nodes), "completed": job.completed, "total": job.total,
        "phase": phase, "phase_label": PHASES.get(phase, phase), "overall_percent": round(percent, 1),
        "image_id": live.get("image_id"), "image_name": live.get("image_name"), "message": live.get("message", ""),
        "elapsed_seconds": seconds_since(min((r.started_at for r in runs if r.started_at), default=job.created_at))
            if job.status in {"running", "reviewing", "pausing", "cancelling", "awaiting_agent"} else
            max(0, seconds_since(min((r.started_at for r in runs if r.started_at), default=job.created_at)) - seconds_since(job.updated_at)),
        "node_elapsed_seconds": seconds_since(active.started_at) if active else 0,
        "last_update": live.get("updated_at", job.updated_at),
        "seconds_since_update": seconds_since(live.get("updated_at", job.updated_at)),
        "unit": "复核版本" if external else "模型" if any(n["type"] == "configure_runtime" for n in nodes) else "图片",
        "agent": live.get("agent"), "viewed": len(live.get("viewed_ids", [])), "external": external}
