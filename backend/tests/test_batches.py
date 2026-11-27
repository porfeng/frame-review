from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import select

from backend.app.api import create_app
from backend.app.batches import batch_detail, remove_batches, report_deletion_plan
from backend.app.core import Settings, digest_file
from backend.app.db import Artifact, Assessment, Asset, BatchJob, Database, Job, ReviewBatch, new_id
from backend.app.engine import Engine
from backend.app.images import import_image
from backend.tests.test_workflow import FakeManager


@pytest.fixture
def env(tmp_path):
    settings = Settings(tmp_path / "project")
    db = Database(settings)
    photo = tmp_path / "a.jpg"
    Image.new("RGB", (160, 120), "#337755").save(photo)
    key = import_image(photo, db, settings)["id"]
    with TestClient(create_app(settings)) as client:
        yield settings, db, key, photo, client, {"X-Review-Token": settings.token}
    db.engine.dispose()


def run(env, nodes, batch=None):
    settings, db, key, _, client, headers = env
    plan = {"name": "test batch", "batch_id": batch,
        "scope": {"image_ids": [key], "input_policy": "as_selected"}, "nodes": nodes}
    response = client.post("/api/jobs", headers=headers, json=plan)
    response.raise_for_status()
    job = response.json()
    manager = FakeManager()
    Engine(db, settings, manager).execute(job["id"])
    return client.get("/api/jobs/" + job["id"]).json(), manager


QUALITY = {"id": "quality", "type": "technical_quality", "inputs": {"images": "input.images"}}
REPORT = {"id": "report", "type": "export_report", "inputs": {"images": "input.images"},
          "params": {"location": "project", "include_related": True}}


def test_batch_report_excludes_other_batches_candidates_and_reviews_but_tracks_cache(env):
    settings, db, key, _, client, headers = env
    first, _ = run(env, [QUALITY,
        {"id": "box", "type": "crop_proposal", "inputs": {"images": "input.images"}},
        {"id": "crop", "type": "crop_preview", "inputs": {"images": "input.images", "boxes": "box.boxes"}}])
    old_crop = first["outputs"]["crop.renditions"][0]
    payload = {"schema_version": "visual-review-v2", "job_id": first["id"], "source": "batch-a-only",
        "image_ids": [key], "saw_images": False, "evidence_scope": "test only", "summary": "A-only finding", "items": []}
    client.post("/api/agent/reviews", headers=headers, json=payload).raise_for_status()
    second, manager = run(env, [QUALITY])
    assert first["batch_id"] != second["batch_id"] and not manager.calls
    assert first["outputs"]["quality.assessments"] == second["outputs"]["quality.assessments"]
    report_job, _ = run(env, [REPORT], second["batch_id"])
    artifact_id = report_job["outputs"]["report.report"]
    data = client.get(f"/api/artifacts/{artifact_id}/report.json").json()
    assert [r["asset"]["id"] for r in data] == [key]
    assert old_crop not in {r["asset"]["id"] for r in data}
    assert not data[0]["agent_reviews"]
    assert len(data[0]["assessments"]) == 1 and data[0]["assessments"][0]["batch_used_at"]
    metadata = client.get(f"/api/artifacts/{artifact_id}/report-metadata.json").json()
    assert metadata["batch"]["id"] == second["batch_id"] and metadata["scope_mode"] == "batch"
    assert client.get('/api/batches/' + second['batch_id']).json()['images'] == 1
    assert batch_detail(db, first["batch_id"])["images"] == 2


def test_new_report_only_batch_has_no_scores_from_global_library(env):
    _, _, _, _, client, _ = env
    first, _ = run(env, [QUALITY])
    second, _ = run(env, [REPORT])
    response = client.get('/api/artifacts/' + second['outputs']['report.report'] + '/report.json').json()
    assert response[0]['summary']['quality'] is None
    assert first['batch_id'] != second['batch_id']


def test_wrong_batch_report_is_rejected_before_queueing(env):
    settings, db, _, photo, client, headers = env
    first, _ = run(env, [QUALITY])
    other_photo = photo.with_name("other.png")
    Image.new("RGB", (80, 60), "#ff6633").save(other_photo)
    other_id = import_image(other_photo, db, settings)["id"]
    plan = {"name": "wrong batch", "batch_id": first["batch_id"],
            "scope": {"image_ids": [other_id]}, "nodes": [REPORT]}
    for endpoint in ("/api/plans/validate", "/api/jobs"):
        response = client.post(endpoint, headers=headers, json=plan)
        assert response.status_code == 422
        assert "不属于该批次" in response.json()["detail"]
    assert client.get("/api/batches/" + first["batch_id"]).json()["jobs"] == 1


def test_report_preflight_matches_related_version_scope(env):
    _, _, key, _, client, headers = env
    crop, _ = run(env, [
        {"id": "box", "type": "crop_proposal", "inputs": {"images": "input.images"}},
        {"id": "crop", "type": "crop_preview", "inputs": {"images": "input.images", "boxes": "box.boxes"}},
    ])
    crop_id = crop["outputs"]["crop.renditions"][0]
    plan = {"name": "crop only", "scope": {"image_ids": [crop_id]},
            "nodes": [{**REPORT, "params": {"include_related": False, "include_original": False}}]}
    crop_report = client.post("/api/jobs", headers=headers, json=plan)
    crop_report.raise_for_status()
    plan["batch_id"] = crop_report.json()["batch_id"]
    plan["scope"]["image_ids"] = [key]
    assert client.post("/api/plans/validate", headers=headers, json=plan).status_code == 422
    plan["nodes"] = [REPORT]
    client.post("/api/plans/validate", headers=headers, json=plan).raise_for_status()
    client.post("/api/jobs", headers=headers, json=plan).raise_for_status()


def test_batch_distinguishes_cancelled_and_partially_cancelled(env):
    _, _, key, _, client, headers = env
    plan = {"name": "cancelled batch", "scope": {"image_ids": [key]}, "nodes": [QUALITY]}
    queued = client.post("/api/jobs", headers=headers, json=plan).json()
    client.post(f"/api/jobs/{queued['id']}/cancel", headers=headers).raise_for_status()
    assert client.get("/api/batches").json()["items"][0]["status"] == "cancelled"
    run(env, [QUALITY], queued["batch_id"])
    assert client.get("/api/batches").json()["items"][0]["status"] == "partial_cancelled"


@pytest.mark.parametrize('delete_reports', [False, True])
def test_single_and_multiple_removal_preserves_images_and_shared_scores(env, delete_reports):
    settings, db, key, photo, client, headers = env
    first, _ = run(env, [QUALITY])
    report_a, _ = run(env, [REPORT], first['batch_id'])
    second, _ = run(env, [QUALITY])
    report_b, _ = run(env, [REPORT], second['batch_id'])
    third, _ = run(env, [QUALITY])
    before = digest_file(photo)
    with db.session() as session:
        files = [Path(session.get(Artifact, j['outputs']['report.report']).path) for j in [report_a, report_b]]
        cached_id = first['outputs']['quality.assessments'][0]
    ids = [first['batch_id'], second['batch_id']]
    preview = client.post('/api/batches/delete-preview', headers=headers, json={'batch_ids': ids}).json()
    assert preview['report_count'] == 2 and not preview['blocked']
    removed = client.post('/api/batches/remove', headers=headers,
        json={'batch_ids': ids, 'delete_reports': delete_reports}).json()
    assert set(removed['removed_batch_ids']) == set(ids)
    assert all(p.exists() is (not delete_reports) for p in files)
    assert not set(ids).intersection(b['id'] for b in client.get('/api/batches').json()['items'])
    assert all(client.get('/api/jobs/'+j['id']).status_code == 404 for j in [first, second])
    assert client.get('/api/artifacts/'+report_a['outputs']['report.report']).status_code == 404
    assert client.get('/api/jobs/'+third['id']).status_code == 200
    assert digest_file(photo) == before
    with db.session() as session:
        assert session.get(Assessment, cached_id) and session.get(Asset, key)


def test_report_delete_blocks_unknown_or_shared_files_before_removing_anything(env):
    settings, db, _, _, _, _ = env
    job, _ = run(env, [REPORT])
    with db.session() as s:
        artifact = s.get(Artifact, job['outputs']['report.report'])
        path = Path(artifact.path)
    unknown = path.parent/'personal-notes.txt'
    unknown.write_text('do not delete', encoding='utf-8')
    with pytest.raises(ValueError, match='安全删除'):
        remove_batches(db, settings, [job['batch_id']], True)
    assert path.exists() and unknown.exists()
    unknown.unlink()
    other, _ = run(env, [QUALITY])
    with db.session() as s:
        s.add(Artifact(id=new_id('artifact'), job_id=other['id'], kind='report', path=str(path), metadata_json={}))
    with db.session() as s:
        assert report_deletion_plan(s, settings, [job['batch_id']])['blocked']
    with pytest.raises(ValueError, match='引用'):
        remove_batches(db, settings, [job['batch_id']], True)
    assert path.exists()


def test_filesystem_failure_keeps_batch_visible_and_marker_for_retry(env, monkeypatch):
    settings, db, _, _, client, _ = env
    job, _ = run(env, [REPORT])
    with db.session() as s:
        path = Path(s.get(Artifact, job['outputs']['report.report']).path)
    unlink = Path.unlink
    def fail_zip(self, *args, **kwargs):
        if self.name == 'report.zip':
            raise PermissionError('test: locked report')
        return unlink(self, *args, **kwargs)
    monkeypatch.setattr(Path, 'unlink', fail_zip)
    result = remove_batches(db, settings, [job['batch_id']], True)
    assert result['errors'] and not result['removed_batch_ids']
    assert client.get('/api/batches/'+job['batch_id']).status_code == 200
    assert (path.parent/'.photo-review-report').exists()
    monkeypatch.setattr(Path, 'unlink', unlink)
    assert remove_batches(db, settings, [job['batch_id']], True)['removed_batch_ids']


def test_running_batch_cannot_be_removed_and_removed_batch_cannot_be_reused(env):
    _, db, key, _, client, headers = env
    plan = {'name':'waiting','scope':{'image_ids':[key]},'nodes':[REPORT]}
    job = client.post('/api/jobs', headers=headers, json=plan).json()
    assert client.post('/api/batches/remove',headers=headers,json={'batch_ids':[job['batch_id']]}).status_code == 422
    with db.session() as s:
        s.get(Job,job['id']).status='cancelled'
    client.post('/api/batches/remove',headers=headers,json={'batch_ids':[job['batch_id']]}).raise_for_status()
    plan['batch_id']=job['batch_id']
    assert client.post('/api/jobs',headers=headers,json=plan).status_code == 422


def test_registered_report_beside_originals_can_be_deleted_without_touching_original(env):
    settings, db, _, photo, _, _ = env
    report = {**REPORT, 'params': {'location': 'source', 'include_related': True}}
    job, _ = run(env, [report])
    before = digest_file(photo)
    with db.session() as s:
        path = Path(s.get(Artifact, job['outputs']['report.report']).path)
    assert path.parent.parent == photo.parent
    result = remove_batches(db, settings, [job['batch_id']], True)
    assert result['removed_batch_ids'] and not path.parent.exists()
    assert digest_file(photo) == before


def test_registered_artifact_cannot_turn_source_folder_into_deletion_target(env):
    settings, db, _, photo, _, _ = env
    job, _ = run(env, [QUALITY])
    with db.session() as s:
        s.add(Artifact(id=new_id('artifact'), job_id=job['id'], kind='report', path=str(photo), metadata_json={}))
    with pytest.raises(ValueError, match='照片库'):
        remove_batches(db, settings, [job['batch_id']], True)
    assert photo.exists()


def test_migration_links_legacy_outputs_without_changing_evaluation_or_job_times(env):
    settings, db, _, _, _, _ = env
    job, _ = run(env, [QUALITY])
    with db.session() as s:
        original=s.get(Job,job['id']).created_at
        link=s.get(BatchJob,job['id'])
        s.delete(s.get(ReviewBatch,link.batch_id))
        s.delete(link)
        row=s.get(Job,job['id'])
        row.plan={k:v for k,v in row.plan.items() if k!='batch_id'}
    migrated=Database(settings)
    with migrated.session() as s:
        link=s.get(BatchJob,job['id'])
        assert link and s.get(ReviewBatch,link.batch_id).created_at==original
        assert s.get(Job,job['id']).created_at==original
        assert s.scalar(select(Assessment).where(Assessment.id==job['outputs']['quality.assessments'][0]))
    migrated.engine.dispose()
