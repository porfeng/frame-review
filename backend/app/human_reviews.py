"""Explicit local human statements. Identity remains self-reported, never authenticated."""
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select

from .batches import attach_job, snapshot
from .core import stable_hash
from .db import AgentReview, Asset, Job, NodeRun, new_id
from .plans import NodeSpec, Plan, Scope
from .images import safe_asset_path


class HumanReview(BaseModel):
    model_config = ConfigDict(extra="forbid")
    batch_id: str | None = None
    image_id: str
    saw_images: Literal[True]
    reviewer_name: str = Field(default="本机用户", min_length=1, max_length=100)
    reviewer_id: str | None = Field(default=None, max_length=128)
    review_purpose: Literal["review", "spot_check"] = "review"
    observation: str = Field(min_length=1, max_length=3000)
    evidence_scope: str = Field(min_length=1, max_length=1000)
    verdict: Literal["keep", "compare", "pending", "skip"] = "compare"
    confidence: Literal["high", "medium", "low", "unknown"] = "unknown"
    needs_review: bool = True


def install_human_routes(app, db):
    @app.get("/api/reviewers")
    def reviewers():
        actors = {"human:local-user": {"id": "human:local-user", "type": "human", "name": "本机用户",
                                     "identity_verification": "local_self_reported"}}
        with db.session() as session:
            for row in session.scalars(select(AgentReview)):
                body = row.content
                if body.get("reviewer_id") and body.get("reviewer_type") in {"human", "agent"}:
                    actors[body["reviewer_id"]] = {"id": body["reviewer_id"], "type": body["reviewer_type"],
                        "name": body.get("reviewer_name", ""), "identity_verification": body.get("identity_verification", "unverified")}
        return list(actors.values())

    @app.post("/api/human-reviews")
    def save_human(payload: HumanReview):
        if payload.reviewer_id and not payload.reviewer_id.startswith("human:"):
            raise ValueError("人工署名标识必须使用human:前缀，不能占用Agent标识")
        if any(not value.strip() for value in (payload.observation, payload.evidence_scope, payload.reviewer_name)):
            raise ValueError("请填写实际查看范围、人工意见和署名")
        with db.session() as session:
            session.connection().exec_driver_sql("BEGIN IMMEDIATE")
            asset = session.get(Asset, payload.image_id)
            if not asset:
                raise HTTPException(404, "图片不存在")
            safe_asset_path(asset, db)
            if payload.batch_id and payload.image_id not in snapshot(session, payload.batch_id)[2]:
                raise ValueError("人工核查图片不属于所选批次")
            plan = Plan(name="人工图片核查", batch_id=payload.batch_id,
                scope=Scope(image_ids=[asset.id], input_policy="as_selected"),
                nodes=[NodeSpec(id="human", type="human_review", inputs={"images": "input.images"})])
            job = Job(id=new_id("job"), name=plan.name, plan=plan.model_dump(), asset_ids=[asset.id],
                      status="completed", completed=1, total=1, outputs={})
            session.add(job)
            session.flush()
            batch = attach_job(session, job, payload.batch_id)
            actor = payload.reviewer_id or ("human:local-user" if payload.reviewer_name == "本机用户"
                else "human:"+stable_hash(payload.reviewer_name)[:20])
            content = {"schema_version": "visual-review-v2", "job_id": job.id, "source": payload.reviewer_name+" · 人工核查",
                "image_ids": [asset.id], "saw_images": True, "evidence_scope": payload.evidence_scope,
                "summary": payload.observation, "recommendation": "", "reviewer_type": "human", "reviewer_id": actor,
                "reviewer_name": payload.reviewer_name, "identity_verification": "local_self_reported",
                "review_purpose": payload.review_purpose, "independence": "unknown", "items": [{
                    "image_id": asset.id, "saw_images": True, "evidence_scope": payload.evidence_scope,
                    "origin": "image_confirmed", "observation": payload.observation, "score_review": "",
                    "conflicts": "未逐条对照模型意见", "recommendation": "人工建议，不自动修改保留标记",
                    "verdict": payload.verdict, "confidence": payload.confidence, "needs_review": payload.needs_review}]}
            review = AgentReview(id=new_id("review"), job_id=job.id, content=content)
            session.add(review)
            session.flush()
            job.outputs = {"human.reviews": [review.id]}
            session.add(NodeRun(id=new_id("run"), job_id=job.id, node_id="human", status="completed", output={"reviews": [review.id]}))
            return {"review_id": review.id, "job_id": job.id, "batch_id": batch.id,
                    "reviewer_type": "human", "identity_verification": "local_self_reported"}


def review_coverage(reviews, image_ids):
    scope = set(image_ids)
    kinds = {"human": set(), "agent": set(), "unknown": set()}
    spot = set()
    for review in reviews:
        kind = review.get("reviewer_type", "unknown")
        kind = kind if kind in kinds else "unknown"
        for item in review["items"]:
            if item["image_id"] in scope and item["saw_images"]:
                kinds[kind].add(item["image_id"])
                if kind == "human" and review.get("review_purpose") == "spot_check":
                    spot.add(item["image_id"])
    total = len(scope)
    return {"unit": "unique_actual_image_version_id", "total": total,
        "human": len(kinds["human"]), "agent": len(kinds["agent"]), "unknown": len(kinds["unknown"]),
        "human_spot_check": len(spot), "human_percent": round(100*len(kinds["human"])/total, 2) if total else 0,
        "identity_note": "身份及已看图均为自报；按图片版本ID去重，各来源覆盖可重叠，不是统计质量保证或认证签名"}
