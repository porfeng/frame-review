"""Workflow isolation and source identities; not an authentication/security boundary."""
from __future__ import annotations

from sqlalchemy import select

from .core import stable_hash
from .db import Assessment, ReviewObservation


def blind_enabled(job):
    return bool(job.outputs.get("_review_scope", {}).get("blind_review", False))


def current_observation(session, job, image_id):
    claim_id = job.outputs.get("_review_claim", {}).get("claim_id")
    return session.get(ReviewObservation, (job.id, claim_id, image_id)) if claim_id else None


def context_allowed(session, job, image_id):
    if not blind_enabled(job):
        return True
    row = current_observation(session, job, image_id)
    return bool(row and row.context_revealed_at)


def frozen_assessments(session, job, image_id):
    from .adapters import RETIRED_MODEL_IDS
    ids = job.outputs.get("_review_scope", {}).get("assessment_ids", [])
    return list(session.scalars(select(Assessment).where(Assessment.id.in_(ids),
        Assessment.asset_id == image_id, Assessment.model_id.not_in(RETIRED_MODEL_IDS)).order_by(Assessment.created_at.desc())))


def agent_identity(payload, *, name, reviewer_id=None, prior_exposure="unknown"):
    if payload.get("reviewer_type") == "human":
        raise ValueError("Agent提交接口不能将结果登记为人工复核")
    actor = reviewer_id or "agent:"+stable_hash(name)[:20]
    if not actor.startswith("agent:"):
        actor = "agent:"+actor
    return {**payload, "reviewer_type": "agent", "reviewer_id": actor,
        "reviewer_name": name, "identity_verification": "host_self_reported",
        "independence": {"none": "declared_clean", "already_seen": "prior_exposure"}.get(prior_exposure, "unknown")}
