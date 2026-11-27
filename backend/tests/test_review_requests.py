from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import select

from backend.app.api import create_app
from backend.app.core import Settings, digest_file
from backend.app.db import AgentReview, Assessment, Asset, Database
from backend.app.engine import Engine
from backend.app.images import import_image
from backend.tests.test_workflow import FakeManager


@pytest.fixture
def env(tmp_path):
    settings = Settings(tmp_path / "project")
    db = Database(settings)
    ids = []
    for index in range(2):
        path = tmp_path / f"photo{index}.png"
        Image.new("RGB", (100, 80), "green" if index == 0 else "blue").save(path)
        ids.append(import_image(path, db, settings)["id"])
    with TestClient(create_app(settings)) as client:
        yield settings, db, ids, client, {"X-Review-Token": settings.token}
    db.engine.dispose()


def request(env, ids=None, **kwargs):
    # These lifecycle tests exercise the explicit legacy/non-isolated contract.
    # Default-on isolation is covered independently in test_integrity.py.
    _, _, keys, client, headers = env
    r = client.post("/api/review-requests", headers=headers, json={"image_ids": keys if ids is None else ids, "blind_review": False, **kwargs})
    r.raise_for_status()
    return r.json()


def claim(env, job):
    r = env[3].post(f"/api/review-requests/{job}/claim", headers=env[4], json={"agent": "test Agent"})
    r.raise_for_status()
    return r.json()["claim_token"]


def review(job, key, saw=True):
    return {"schema_version": "visual-review-v2", "job_id": job, "source": "test only",
        "image_ids": [key], "saw_images": saw, "evidence_scope": "test preview", "summary": "test summary",
        "items": [{"image_id": key, "saw_images": saw, "origin": "image_confirmed" if saw else "model_reported",
                   "observation": "test observation", "verdict": "keep" if saw else "pending", "needs_review": not saw}]}


def test_handoff_claim_progress_and_results_survive_refresh_without_running_models(env):
    settings, db, ids, client, headers = env
    before = []
    with db.session() as s:
        before = [(a.path, digest_file(Path(a.path))) for a in s.scalars(select(Asset))]
    created = request(env)
    job = created["id"]
    assert created["status"] == "awaiting_agent" and job in created["instructions"]
    assert created['preview_policy']['max_edge'] == 1536
    assert created['preview_policy']['adaptive_details']
    assert '1536' in created['instructions'] and '1:1' in created['instructions']
    assert client.post('/api/review-requests', headers=headers, json={"image_ids": ids}).status_code == 422
    token = claim(env, job)
    assert client.post(f'/api/review-requests/{job}/claim', headers=headers, json={"agent": "second"}).status_code == 422
    assert token not in client.get('/api/jobs/'+job).text
    r = client.post(f'/api/review-requests/{job}/progress', headers=headers, json={
        "claim_token": token, "phase": "viewing", "image_id": ids[0], "viewed_image_ids": [ids[0]]})
    assert r.json()["viewed"] == 1 and r.json()["completed"] == 0
    for key in ids:
        saved = client.post(f'/api/review-requests/{job}/results', headers=headers, json={"claim_token": token, "review": review(job, key)})
        saved.raise_for_status()
    detail = client.get('/api/review-requests/'+job).json()
    assert len(detail["reviews"]) == 2 and not detail["remaining_image_ids"]
    assert detail["progress"]["completed"] == 2
    done = client.post(f'/api/review-requests/{job}/finish', headers=headers, json={"claim_token": token})
    assert done.json()["status"] == "completed"
    assert client.get('/api/jobs/'+job+'/progress').json()["overall_percent"] == 100
    assert len(client.get('/api/batches/'+created['batch_id']).json()['final_reviews']) == 2
    with db.session() as s:
        assert not s.scalar(select(Assessment.id))
        assert not any(a.selected for a in s.scalars(select(Asset)))
    assert all(digest_file(Path(path)) == sha for path, sha in before)
    # The final conclusions remain exportable by the existing report-only node.
    plan = {"name": "report", "batch_id": created['batch_id'], "scope": {"image_ids": ids},
        "nodes": [{"id": "report", "type": "export_report", "inputs": {"images": "input.images"}}]}
    export = client.post('/api/jobs', headers=headers, json=plan).json()
    Engine(db, settings, FakeManager()).execute(export['id'])
    export_detail = client.get('/api/jobs/'+export['id']).json()
    assert export_detail['progress']['completed'] == export_detail['progress']['total'] == 2
    artifact = export_detail['outputs']['report.report']
    assert len(client.get(f'/api/artifacts/{artifact}/final-reviews.json').json()) == 2


def test_reset_cancel_and_scope_prevent_late_or_foreign_agent_writes(env):
    _, db, ids, client, headers = env
    job = request(env, ids[:1])['id']
    token = claim(env, job)
    assert client.post(f'/api/review-requests/{job}/progress', headers=headers, json={"claim_token": token, "image_id": ids[1]}).status_code == 422
    assert client.post('/api/agent/reviews', headers=headers, json=review(job, ids[0])).status_code == 422
    assert client.post(f'/api/review-requests/{job}/reset', headers=headers).status_code == 200
    assert client.post(f'/api/review-requests/{job}/results', headers=headers, json={"claim_token": token, "review": review(job, ids[0])}).status_code == 422
    new_token = claim(env, job)
    assert client.post(f'/api/review-requests/{job}/results', headers=headers, json={"claim_token": new_token, "review": review(job, ids[1])}).status_code == 422
    assert client.post(f'/api/jobs/{job}/cancel', headers=headers).json()['status'] == 'cancelled'
    assert client.post(f'/api/review-requests/{job}/finish', headers=headers, json={"claim_token": new_token}).status_code == 422
    with db.session() as s:
        assert not s.scalar(select(AgentReview.id))


def test_unseen_text_is_saved_but_does_not_count_as_finished_visual_review(env):
    _, _, ids, client, headers = env
    job = request(env)['id']
    token = claim(env, job)
    bad = review(job, ids[0])
    bad['items'][0]['observation'] = ''
    assert client.post(f'/api/review-requests/{job}/results', headers=headers, json={"claim_token": token, "review": bad}).status_code == 422
    result = client.post(f'/api/review-requests/{job}/results', headers=headers, json={"claim_token": token, "review": review(job, ids[0], False)})
    assert result.json()['completed'] == 0
    assert client.post(f'/api/review-requests/{job}/finish', headers=headers, json={"claim_token": token}).json()['status'] == 'partial_failed'
    assert client.post(f'/api/jobs/{job}/resume', headers=headers).status_code == 422


def test_agent_packet_does_not_mix_unrelated_batch_history(env):
    settings, db, ids, client, headers = env
    plan = {"scope": {"image_ids": ids}, "nodes": [{"id": "quality", "type": "technical_quality", "inputs": {"images": "input.images"}}]}
    original = client.post('/api/jobs', headers=headers, json=plan).json()
    assert client.post('/api/review-requests', headers=headers, json={"batch_id": original['batch_id']}).status_code == 422
    Engine(db, settings, FakeManager()).execute(original['id'])
    in_batch = request(env, batch_id=original['batch_id'])
    packet = client.get('/api/agent/results', params={'job_id': in_batch['id']}).json()
    assert packet['items'][0]['assessments']
    assert all(a['task'] == 'technical_quality' for row in packet['items'] for a in row['assessments'])
    later = {"batch_id": original['batch_id'], "scope": {"image_ids": ids}, "nodes": [
        {"id": "aesthetic", "type": "aesthetic_score", "inputs": {"images": "input.images"}}]}
    later_job = client.post('/api/jobs', headers=headers, json=later).json()
    Engine(db, settings, FakeManager()).execute(later_job['id'])
    frozen = client.get('/api/agent/results', params={'job_id': in_batch['id']}).json()
    assert all(a['task'] == 'technical_quality' for row in frozen['items'] for a in row['assessments'])
    full = client.get('/api/assets/'+ids[0], params={'job_id': in_batch['id']}).json()
    assert full['assessment_scope'] == 'job' and all(a['task']=='technical_quality' for a in full['assessments'])
    new_batch = request(env, ids[:1])
    packet = client.get('/api/agent/results', params={'job_id': new_batch['id']}).json()
    assert not packet['items'][0]['assessments']


def test_local_progress_reports_actual_inference_phase_and_keeps_counts(env):
    settings, db, ids, client, headers = env
    plan = {"scope": {"image_ids": ids}, "nodes": [{"id": "quality", "type": "technical_quality", "inputs": {"images": "input.images"}}]}
    job = client.post('/api/jobs', headers=headers, json=plan).json()
    observed = []
    class Probe(FakeManager):
        def run(self, *args, **kwargs):
            progress = client.get('/api/jobs/'+job['id']+'/progress').json()
            observed.append(progress)
            return super().run(*args, **kwargs)
    Engine(db, settings, Probe()).execute(job['id'])
    assert [p['completed'] for p in observed] == [0, 1]
    assert all(p['phase'] == 'inference' and p['image_name'] for p in observed)
    assert [p['overall_percent'] for p in observed] == [0, 50]
    final = client.get('/api/jobs/'+job['id']).json()
    assert final['progress']['overall_percent'] == 100 and final['progress']['completed'] == 2
    assert '_progress' not in final['outputs']


@pytest.mark.parametrize('mode,edge', [('quick',1024),('standard',1536),('detail',2048)])
def test_request_persists_preview_policy_without_rewriting_existing_requests(env,mode,edge):
    _, db, ids, client, headers = env
    created = request(env, ids[:1], preview_mode=mode, adaptive_details=False)
    detail = client.get('/api/review-requests/'+created['id']).json()
    assert detail['preview_policy'] == {'mode':mode,'max_edge':edge,'adaptive_details':False}
    assert str(edge) in detail['instructions']
    assert client.post('/api/review-requests',headers=headers,json={'image_ids':ids,'preview_mode':'4k'}).status_code==422
    from backend.app.db import Job
    with db.session() as s:
        job=s.get(Job,created['id'])
        plan=dict(job.plan)
        node={**plan['nodes'][0], 'params':{'note':'legacy'}}
        job.plan={**plan,'nodes':[node]}
    assert client.get('/api/review-requests/'+created['id']).json()['preview_policy']['max_edge']==1024
