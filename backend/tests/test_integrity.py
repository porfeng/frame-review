import copy
import shutil
import sqlite3

import httpx
import pytest
from PIL import Image
from fastapi.testclient import TestClient
from sqlalchemy import select

from backend.app.api import create_app
from backend.app.core import Settings, digest_file
from backend.app.db import AgentReview, Assessment, Asset, Database, ReviewObservation, new_id
from backend.app.engine import Engine
from backend.app.images import import_image
from backend.tests.test_workflow import FakeManager
from tools.agent_review_bundle import make_bundle


@pytest.fixture
def env(tmp_path):
    settings = Settings(tmp_path / 'project')
    db = Database(settings)
    paths, ids = [], []
    for index, color in enumerate(['green', 'blue']):
        path = tmp_path / f'photo-score99-{index}.png'
        Image.new('RGB', (200, 160), color).save(path)
        paths.append(path)
        ids.append(import_image(path, db, settings)['id'])
    with TestClient(create_app(settings)) as client:
        yield settings, db, paths, ids, client, {'X-Review-Token': settings.token}
    db.engine.dispose()


def run(env, nodes=None, ids=None, batch=None, manager=None):
    settings, db, _, keys, client, headers = env
    response = client.post('/api/jobs', headers=headers, json={'name': 'integrity test', 'batch_id': batch,
        'scope': {'image_ids': keys[:1] if ids is None else ids, 'input_policy': 'as_selected'},
        'nodes': nodes or [{'id': 'quality', 'type': 'technical_quality', 'inputs': {'images': 'input.images'}}]})
    response.raise_for_status()
    manager = manager or FakeManager()
    Engine(db, settings, manager).execute(response.json()['id'])
    return client.get('/api/jobs/'+response.json()['id']).json(), manager


def create_review(env, batch=None, ids=None, exposure='none'):
    _, _, _, keys, client, headers = env
    response = client.post('/api/review-requests', headers=headers,
        json={'image_ids': keys if ids is None else ids, 'batch_id': batch})
    response.raise_for_status()
    job = response.json()
    claimed = client.post('/api/review-requests/'+job['id']+'/claim', headers=headers,
        json={'agent': 'Test host', 'prior_exposure': exposure})
    claimed.raise_for_status()
    return job, claimed.json()['claim_token']


def first_look(env, job, token, key):
    client, headers = env[4:]
    item = {'image_id': key, 'saw_images': True, 'evidence_scope': '200x160 whole-frame fixture',
        'observation': 'Synthetic image with uniform color.',
        'evidence': [{'region': 'entire image', 'observation': 'Uniform area in the test image.'}], 'uncertainty': 'Not an accuracy test.'}
    response = client.post(f'/api/review-requests/{job}/observations', headers=headers,
        json={'claim_token': token, 'items': [item]})
    response.raise_for_status()
    return item, response.json()['items'][0]['observation_id']


def final(job, key, first=None):
    return {'schema_version': 'visual-review-v2', 'job_id': job, 'source': 'test only', 'image_ids': [key],
        'saw_images': True, 'evidence_scope': 'fixture only', 'summary': 'Test conclusion.',
        'items': [{'image_id': key, 'saw_images': True, 'origin': 'image_confirmed', 'observation': 'Synthetic image with uniform color.',
            'evidence_scope': '200x160 whole-frame fixture', 'conflicts': 'No discrepancy established in this fixture.',
            'verdict': 'compare', 'needs_review': True, 'independent_observation_id': first}]}


def test_content_links_preserve_distinct_ids_and_lineage_and_resolve_missing_paths(env):
    settings, db, paths, ids, client, _ = env
    copied = paths[0].with_name('renamed.png')
    shutil.copyfile(paths[0], copied)
    other = import_image(copied, db, settings)['id']
    child = import_image(copied, db, settings, parent_id=ids[1])['id']
    assert len({ids[0], other, child}) == 3
    info = client.get(f'/api/assets/{ids[0]}/content').json()
    assert info['content_id'] == 'sha256:'+digest_file(copied)
    assert {a['id'] for a in info['assets']} == {ids[0], other, child}
    with db.session() as session:
        session.get(Asset, ids[0]).selected = True
        assert session.get(Asset, child).parent_id == ids[1]
        assert not session.get(Asset, other).selected
    original_path = str(paths[0])
    paths[0].unlink()
    assert client.get(f'/api/assets/{ids[0]}/view?max_edge=224').status_code == 200
    assert client.get('/api/assets/'+ids[0]).json()['path'] == original_path
    # Existing-but-changed originals must fail, even with an intact copy.
    Image.new('RGB', (200, 160), 'red').save(paths[0])
    assert client.get(f'/api/assets/{ids[0]}/view').status_code == 422
    newer = import_image(paths[0], db, settings)['id']
    assert newer != ids[0] and import_image(paths[0], db, settings)['id'] == newer


def test_refresh_is_local_and_immutable_and_becomes_default_cache(env):
    first, _ = run(env)
    again, manager = run(env)
    assert not manager.calls
    old_id = first['outputs']['quality.assessments'][0]
    refreshed, manager = run(env, [{'id': 'quality', 'type': 'technical_quality', 'inputs': {'images': 'input.images'}, 'cache_policy': 'refresh'}])
    new_id_ = refreshed['outputs']['quality.assessments'][0]
    assert manager.calls == [('topiq_nr', 'technical_quality')] and new_id_ != old_id
    after, manager = run(env)
    assert not manager.calls and after['outputs']['quality.assessments'] == [new_id_]
    with env[1].session() as session:
        assert session.get(Assessment, old_id) and session.get(Assessment, new_id_)
        assert session.get(Assessment, new_id_).provenance['cache_policy'] == 'refresh'
    # Resume must not recompute an already completed refresh pass.
    resumed = FakeManager()
    Engine(env[1], env[0], resumed).execute(refreshed['id'])
    assert not resumed.calls
    assert env[4].get('/api/jobs/'+first['id']).json()['outputs']['quality.assessments'] == [old_id]
    assert again['outputs']['quality.assessments'] == [old_id]


def test_refresh_can_target_one_node_without_invalidating_another(env):
    nodes = [{'id': 'quality', 'type': 'technical_quality', 'inputs': {'images': 'input.images'}},
             {'id': 'aesthetic', 'type': 'aesthetic_score', 'inputs': {'images': 'input.images'}}]
    first, _ = run(env, nodes)
    nodes[0]['cache_policy'] = 'refresh'
    second, manager = run(env, nodes)
    assert manager.calls == [('topiq_nr', 'technical_quality')]
    assert first['outputs']['aesthetic.assessments'] == second['outputs']['aesthetic.assessments']
    assert first['outputs']['quality.assessments'] != second['outputs']['quality.assessments']


def test_refresh_framelite_does_not_return_old_proposal(env):
    class BoxManager(FakeManager):
        def run(self, model_id, image, task, params, original=None):
            return {'bbox_normalized': [.2, .2, .8, .8], 'valid': True}
    node = {'id': 'box', 'type': 'crop_proposal', 'inputs': {'images': 'input.images'}}
    first, _ = run(env, [node])
    node['cache_policy'] = 'refresh'
    second, _ = run(env, [node], manager=BoxManager())
    assert first['outputs']['box.boxes'] != second['outputs']['box.boxes']
    data = env[4].get('/api/assets/'+env[3][0]).json()
    assert {tuple(c['box']) for c in data['crops']} == {(.1, .1, .9, .9), (.2, .2, .8, .8)}


def test_default_visual_bundle_has_no_scores_text_or_original_filenames(env):
    settings, _, paths, ids, client, _ = env
    scored, _ = run(env, ids=ids)
    request, _ = create_review(env, scored['batch_id'])
    assert request['blind_review']
    packet = client.get('/api/agent/results', params={'job_id': request['id']}).json()
    assert all(not row['assessments'] and row['assessments_locked'] for row in packet['items'])
    assert client.get('/api/assets/'+ids[0], params={'job_id': request['id']}).status_code == 409
    def handle(request_):
        assert request_.method == 'GET'
        response = client.get(request_.url.raw_path.decode())
        return httpx.Response(response.status_code, content=response.content, headers=response.headers)
    with httpx.Client(base_url='http://127.0.0.1:8765', transport=httpx.MockTransport(handle)) as http:
        out = settings.root/'outputs'/'visual'
        manifest = make_bundle(http, settings.root, request['id'], ids, out)
    assert manifest['phase'] == 'independent_viewing'
    assert not list(out.glob('*.assessments.json'))
    assert all(not item['assessments'] and item['path'] is None for item in manifest['items'])
    assert all(path.name not in (out/'manifest.json').read_text(encoding='utf-8') for path in paths)


def test_observations_gate_context_per_image_and_cannot_be_rewritten(env):
    _, db, _, ids, client, headers = env
    scored, _ = run(env, ids=ids)
    request, token = create_review(env, scored['batch_id'])
    job = request['id']
    assert client.post(f'/api/review-requests/{job}/context', headers=headers,
        json={'claim_token': token, 'image_ids': [ids[0]]}).status_code == 422
    assert client.post(f'/api/review-requests/{job}/results', headers=headers,
        json={'claim_token': token, 'review': final(job, ids[0])}).status_code == 422
    item, first = first_look(env, job, token, ids[0])
    assert client.post(f'/api/review-requests/{job}/observations', headers=headers,
        json={'claim_token': token, 'items': [item]}).status_code == 422
    context = client.post(f'/api/review-requests/{job}/context', headers=headers,
        json={'claim_token': token, 'image_ids': [ids[0]]})
    context.raise_for_status()
    assessment = context.json()['items'][0]['assessments'][0]['id']
    assert client.get('/api/assets/'+ids[0], params={'job_id': job}).status_code == 200
    assert client.get('/api/assets/'+ids[1], params={'job_id': job}).status_code == 409
    result = final(job, ids[0], first)
    result['items'][0]['claim_checks'] = [{'assessment_id': assessment, 'claim': 'Prior technical score is appropriate.',
        'status': 'uncertain', 'region': 'whole image', 'evidence': 'No technical ground truth in this fixture.'}]
    foreign = copy.deepcopy(result)
    foreign['items'][0]['claim_checks'][0]['assessment_id'] = 'eval_foreign'
    assert client.post(f'/api/review-requests/{job}/results', headers=headers,
        json={'claim_token': token, 'review': foreign}).status_code == 422
    bad = copy.deepcopy(result)
    bad['items'][0]['conflicts'] = ' '
    assert client.post(f'/api/review-requests/{job}/results', headers=headers,
        json={'claim_token': token, 'review': bad}).status_code == 422
    bad = copy.deepcopy(result)
    bad['items'][0]['observation'] = 'Changed after context.'
    assert client.post(f'/api/review-requests/{job}/results', headers=headers,
        json={'claim_token': token, 'review': bad}).status_code == 422
    bad['items'][0]['revision_reason'] = 'A subsequent region view added evidence.'
    assert client.post(f'/api/review-requests/{job}/results', headers=headers,
        json={'claim_token': token, 'review': bad}).status_code == 200
    stored = client.get('/api/observations/'+first).json()
    assert stored['content']['observation'] == item['observation'] and stored['context_revealed_at']
    detail = client.get('/api/review-requests/'+job).json()
    assert detail['reviews'][0]['reviewer_type'] == 'agent'
    assert detail['reviews'][0]['independence'] == 'declared_clean'
    # Reset invalidates the old claim's observations for the new claimant.
    client.post(f'/api/review-requests/{job}/reset', headers=headers).raise_for_status()
    new = client.post(f'/api/review-requests/{job}/claim', headers=headers,
        json={'agent': 'Second host', 'prior_exposure': 'already_seen'}).json()['claim_token']
    assert client.post(f'/api/review-requests/{job}/context', headers=headers,
        json={'claim_token': new, 'image_ids': [ids[0]]}).status_code == 422
    with db.session() as session:
        assert session.scalar(select(ReviewObservation).where(ReviewObservation.id == first))


def test_context_bundle_is_data_only_and_does_not_expose_claim_credentials(env):
    settings, _, _, ids, client, _ = env
    scored, _ = run(env, ids=ids)
    request, token = create_review(env, scored['batch_id'])
    first_look(env, request['id'], token, ids[0])
    paths = []
    def handle(request_):
        paths.append(request_.url.path)
        response = client.request(request_.method, request_.url.raw_path.decode(), content=request_.content,
            headers={'Content-Type': 'application/json', **({'X-Review-Token': request_.headers['X-Review-Token']}
                if 'X-Review-Token' in request_.headers else {})})
        return httpx.Response(response.status_code, content=response.content, headers=response.headers)
    with httpx.Client(base_url='http://127.0.0.1:8765', transport=httpx.MockTransport(handle)) as http:
        out = settings.root/'outputs'/'context'
        bundle = make_bundle(http, settings.root, request['id'], ids[:1], out, stage='context', claim_token=token)
    assert bundle['phase'] == 'cross_check' and bundle['items'][0]['assessments']
    assert not any(path.endswith('/view') for path in paths)
    assert not list(out.glob('*.png'))
    assert token not in (out/'manifest.json').read_text(encoding='utf-8')


def test_human_identity_and_coverage_do_not_guess_legacy_sources(env):
    _, db, _, ids, client, headers = env
    scored, _ = run(env, ids=ids)
    body = {'batch_id': scored['batch_id'], 'image_id': ids[0], 'saw_images': True,
        'observation': 'Human test statement.', 'evidence_scope': 'whole-frame test preview', 'review_purpose': 'spot_check'}
    unseen = {**body, 'saw_images': False}
    assert client.post('/api/human-reviews', headers=headers, json=unseen).status_code == 422
    saved = client.post('/api/human-reviews', headers=headers, json=body)
    saved.raise_for_status()
    with db.session() as session:
        legacy = final(scored['id'], ids[1])
        legacy['source'] = 'DeepSeek Agent name must not establish identity'
        session.add(AgentReview(id=new_id('review'), job_id=scored['id'], content=legacy))
    detail = client.get('/api/batches/'+scored['batch_id']).json()
    assert detail['review_coverage']['human'] == 1
    assert detail['review_coverage']['human_percent'] == 50
    assert detail['review_coverage']['human_spot_check'] == 1
    assert detail['review_coverage']['unknown'] == 1 and detail['review_coverage']['agent'] == 0
    assert any(actor['id'] == 'human:local-user' for actor in client.get('/api/reviewers').json())
    forged = {**final(scored['id'], ids[1]), 'reviewer_type': 'human'}
    assert client.post('/api/agent/reviews', headers=headers, json=forged).status_code == 422
    assert all(not a['selected'] for a in client.get('/api/assets?view=all').json()['items'])


def test_v3_migration_preserves_ids_and_backfills_locations(env):
    settings, db, _, ids, _, _ = env
    path = settings.runtime/'db'/'review.sqlite3'
    with sqlite3.connect(path) as conn:
        conn.execute('DROP TABLE asset_locations')
        conn.execute('DROP TABLE review_observations')
        conn.execute('PRAGMA user_version=3')
    upgraded = Database(settings)
    with upgraded.engine.connect() as conn:
        assert conn.exec_driver_sql('PRAGMA user_version').scalar() == 4
        assert conn.exec_driver_sql('SELECT COUNT(*) FROM asset_locations').scalar() == 2
    with upgraded.session() as session:
        assert all(session.get(Asset, key) for key in ids)
    backup = next((settings.runtime/'db'/'backups').glob('before-v4-*.sqlite3'))
    with sqlite3.connect(backup) as conn:
        assert conn.execute('PRAGMA user_version').fetchone()[0] == 3
    upgraded.engine.dispose()


def test_asset_reviews_separate_agent_models_from_human_reviews(env):
    _, _, _, ids, client, headers = env
    scored, _ = run(env, ids=ids)
    target = ids[0]
    first_agent = {**final(scored['id'], target), 'source': 'Antigravity (Gemini 4 Neon)'}
    second_agent = {**final(scored['id'], target), 'source': 'Codex (GPT-5.4)'}
    assert client.post('/api/agent/reviews', headers=headers, json=first_agent).status_code == 200
    assert client.post('/api/agent/reviews', headers=headers, json=second_agent).status_code == 200
    human_body = {
        'batch_id': scored['batch_id'],
        'image_id': target,
        'saw_images': True,
        'reviewer_name': '测试摄影师',
        'review_purpose': 'review',
        'observation': '人工核查：主体清晰，可留作候选。',
        'evidence_scope': '1536整图预览',
        'verdict': 'keep',
    }
    saved = client.post('/api/human-reviews', headers=headers, json=human_body)
    saved.raise_for_status()

    listed = client.get(f"/api/assets?batch_id={scored['batch_id']}&view=all").json()['items']
    row = next(item for item in listed if item['id'] == target)
    assert len(row['llm_reviews']) == 2
    assert all(r['reviewer_type'] == 'agent' for r in row['llm_reviews'])
    assert len(row['human_reviews']) == 1
    assert row['human_reviews'][0]['reviewer_type'] == 'human'
    assert row['human_reviews'][0]['reviewer_name'] == '测试摄影师'
    assert row['human_reviews'][0]['observation'] == '人工核查：主体清晰，可留作候选。'
    assert row['human_reviews'][0]['evidence_scope'] == '1536整图预览'

    detail = client.get(f'/api/assets/{target}').json()
    assert len(detail['llm_reviews']) == 2
    assert all(r['reviewer_type'] == 'agent' for r in detail['llm_reviews'])
    assert len(detail['human_reviews']) == 1
    assert detail['human_reviews'][0]['reviewer_name'] == '测试摄影师'
    assert detail['human_reviews'][0]['reviewer_id'].startswith('human:')
