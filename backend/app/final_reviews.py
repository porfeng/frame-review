"""Final review contract and lossless presentation of legacy Agent records."""
from __future__ import annotations

import json
import re
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


_MODEL_PATTERN = re.compile(
    r"(gemini[\w.\-\s]{0,20}|gpt[\w.\-\s]{0,16}|claude[\w.\-\s]{0,20}|deepseek[\w.\-\s]{0,20}|qwen[\w.\-\s]{0,16}|o[134][\-\w]{0,10}|codex[\w.\-\s]{0,14}|llama[\w.\-\s]{0,16})",
    re.IGNORECASE,
)


def short_model_name(source: str | None, reviewer_name: str | None = None) -> str:
    raw = (reviewer_name or source or "").strip()
    if not raw:
        return "LLM"
    # Prefer parenthesized model name like "Antigravity (Gemini 4 Neon)" -> "Gemini 4 Neon"
    paren = re.search(r"[（(]([^）)]{2,36})[）)]", raw)
    if paren:
        inner = paren.group(1).strip()
        if _MODEL_PATTERN.search(inner) and "skill" not in inner.lower() and "读图" not in inner:
            return inner[:24]
    # Next prefer explicit known model token anywhere in the string
    m = _MODEL_PATTERN.search(raw)
    if m:
        cleaned = re.split(r"[（(\[,，;；/]", m.group(1))[0].strip()
        if cleaned:
            return cleaned[:24]
    # Fallback: take first concise segment before punctuation
    base = re.split(r"[（(\[,，;；]", raw)[0].strip()
    return (base or raw)[:22]


class ClaimCheck(BaseModel):
    model_config = ConfigDict(extra="forbid")
    assessment_id: str
    claim: str = Field(min_length=1, max_length=1000)
    status: Literal["supported", "unsupported", "contradicted", "uncertain", "subjective"]
    region: str = Field(min_length=1, max_length=300)
    evidence: str = Field(min_length=1, max_length=1500)


class ImageReview(BaseModel):
    model_config = ConfigDict(extra="forbid")
    image_id: str
    saw_images: bool
    evidence_scope: str = ""
    observation: str = ""
    origin: Literal["image_confirmed", "model_reported", "inference"]
    score_review: str = ""
    conflicts: str = ""
    recommendation: str = ""
    verdict: Literal["keep", "compare", "pending", "skip"] = "pending"
    confidence: Literal["high", "medium", "low", "unknown"] = "unknown"
    needs_review: bool = True
    independent_observation_id: str | None = None
    revision_reason: str = ""
    claim_checks: list[ClaimCheck] = Field(default_factory=list, max_length=20)


class FinalReview(BaseModel):
    model_config = ConfigDict(extra="forbid")
    schema_version: Literal["visual-review-v2"]
    job_id: str
    source: str = Field(min_length=1)
    image_ids: list[str] = Field(min_length=1)
    saw_images: bool
    evidence_scope: str
    summary: str
    recommendation: str = ""
    items: list[ImageReview]
    reviewer_type: Literal["human", "agent", "unknown"] = "unknown"
    reviewer_id: str | None = None
    reviewer_name: str = ""
    identity_verification: Literal["unverified", "local_self_reported", "host_self_reported"] = "unverified"
    review_purpose: Literal["review", "spot_check"] = "review"
    independence: Literal["unknown", "declared_clean", "prior_exposure"] = "unknown"


def validate_review(payload):
    """Validate the new contract, while allowing unmodified historical submissions."""
    if payload.get("schema_version") != "visual-review-v2":
        return payload
    review = FinalReview.model_validate(payload)
    ids = set(review.image_ids)
    if len(ids) != len(review.image_ids):
        raise ValueError("复核图片ID不能重复")
    seen = set()
    for item in review.items:
        if item.image_id not in ids or item.image_id in seen:
            raise ValueError("逐图复核ID必须唯一且在本批图片范围内")
        seen.add(item.image_id)
        if item.saw_images and not review.saw_images:
            raise ValueError("逐图看图标记与批次标记不一致")
        if not item.saw_images and (item.origin == "image_confirmed" or item.verdict != "pending"):
            raise ValueError("未看图条目只能作文字转述或推断，取舍必须为待复核")
    return review.model_dump()


def prose(value):
    if isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False, indent=2) if value else ""


def normalize_review(row, assets):
    payload = row["content"]
    body = payload.get("content") if isinstance(payload.get("content"), dict) else payload
    scope = payload.get("image_ids", [])
    src = str(payload.get("source", "外部评审"))
    rname = payload.get("reviewer_name", "")
    result = {"id": row["id"], "source": src, "model_label": short_model_name(src, rname),
        "created_at": row["created_at"], "image_ids": scope,
        "saw_images": payload.get("saw_images") is True,
        "evidence_scope": prose(payload.get("evidence_scope") or body.get("scope")),
        "summary": prose(body.get("summary") or body.get("text") or body.get("conclusion")),
        "recommendation": prose(body.get("recommendation")), "items": [], "unassigned": [],
        "legacy": payload.get("schema_version") != "visual-review-v2", "raw": payload,
        "reviewer_type": payload.get("reviewer_type", "unknown"), "reviewer_id": payload.get("reviewer_id"),
        "reviewer_name": rname, "identity_verification": payload.get("identity_verification", "unverified"),
        "review_purpose": payload.get("review_purpose", "review"), "independence": payload.get("independence", "unknown")}
    if not result["legacy"]:
        result["items"] = body.get("items", [])
    else:
        if len(scope) == 1 and result["summary"] and any(a["id"] == scope[0] for a in assets):
            result["items"].append({"image_id": scope[0], "saw_images": False,
                "evidence_scope": "历史单图文字记录，未提供逐图证据结构", "origin": "model_reported",
                "observation": result["summary"], "score_review": "", "conflicts": "",
                "recommendation": "", "verdict": "pending", "confidence": "unknown", "needs_review": True})
        # Filename-only legacy findings map ONLY to an unambiguous actual file,
        # never to every descendant sharing a source filename.
        for finding in body.get("findings", []):
            if not isinstance(finding, dict):
                result["unassigned"].append(prose(finding))
                continue
            explicit = finding.get("image_id")
            matches = [asset for asset in assets if asset["id"] in scope and
                (asset["id"] == explicit if explicit else asset["name"] == finding.get("file"))]
            evidence = prose(finding.get("evidence") or finding.get("statement"))
            if len(matches) != 1:
                result["unassigned"].append(prose(finding))
                continue
            result["items"].append({"image_id": matches[0]["id"], "saw_images": False,
                "evidence_scope": "旧批次记录未逐图声明看图；按明确文件名关联",
                "origin": "model_reported", "observation": evidence,
                "score_review": "", "conflicts": "", "recommendation": "",
                "verdict": "pending", "confidence": "unknown", "needs_review": True})
        # Keep ancillary legacy findings in the batch section, without losing fields.
        extras = {k: v for k, v in body.items() if k not in {
            "job_id", "reviewer", "scope", "summary", "text", "conclusion", "recommendation", "findings",
            "image_ids", "saw_images", "source", "evidence_scope"}}
        if extras:
            result["unassigned"].append(prose(extras))
        if not result["summary"]:
            result["summary"] = "历史批次复核，逐项发现见下方；未覆盖的图片不代表已通过复核。"
    return result


def review_text(item):
    return "\n".join(f"{label}：{item[key]}" for key, label in [
        ("observation", "复核发现"), ("score_review", "评分依据复核"),
        ("conflicts", "模型分歧"), ("recommendation", "取舍建议")] if item.get(key))


def reviews_for_image(reviews, image_id):
    return [{"id": review["id"], "source": review["source"], "created_at": review["created_at"],
             **item, "text": review_text(item), "scope_count": len(review["image_ids"])}
            for review in reviews for item in review["items"] if item["image_id"] == image_id]
