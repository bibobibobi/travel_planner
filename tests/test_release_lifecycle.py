"""Root-only lifecycle tests use disposable Linux paths and the public command interface."""
import hashlib
import json
import os
import sys
from pathlib import Path
from unittest.mock import Mock

import pytest

pytest.importorskip('fcntl')
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'deploy/server'))
import deployment_controller as controller
import deployment_transaction as tx
import receive_artifact as receiver
import release_capacity as capacity
import release_lifecycle as lifecycle
import release_policy as policy

scan_systemd_and_processes = lifecycle.scan_live_references
pytestmark = pytest.mark.skipif(os.geteuid() != 0, reason='run in isolated Linux as root')
CURRENT, PREVIOUS, SECOND, OLD, PIN, UNAPPROVED = (c * 40 for c in 'abcdef')


@pytest.fixture
def site(tmp_path, monkeypatch):
    root = tmp_path / 'app'
    archive = tmp_path / 'archive'
    for name in ('releases', 'build-work', 'artifact-snapshots', 'shared', 'deployment-state', 'config'):
        (root / name).mkdir(parents=True, mode=0o700)
    archive.mkdir(mode=0o700)
    (root / '.lifecycle.lock').touch(mode=0o600)
    (root / 'current').symlink_to('releases/' + CURRENT)
    for module in (controller, receiver, policy):
        monkeypatch.setattr(module, 'ROOT', root)
    monkeypatch.setattr(controller, 'STATE', root / 'deployment-state')
    monkeypatch.setattr(controller, 'RELEASES', root / 'releases')
    monkeypatch.setattr(controller, 'CURRENT', root / 'current')
    monkeypatch.setattr(receiver, 'LOCK', root / '.lifecycle.lock')
    monkeypatch.setattr(receiver, 'SNAPSHOTS', root / 'artifact-snapshots')
    monkeypatch.setattr(policy, 'POLICY_PATH', root / 'config/policy.json')
    monkeypatch.setattr(policy, 'PERMIT_PATH', root / 'permit')
    monkeypatch.setattr(capacity, 'ARCHIVE', archive)
    monkeypatch.setattr(lifecycle, 'CONFIG_ROOTS', ())
    monkeypatch.setattr(lifecycle, 'scan_live_references', lambda scan, archive: None)
    monkeypatch.setattr(controller, 'no_service_jobs', lambda: True)
    monkeypatch.setattr(controller, 'service_matches_current', lambda rev: rev == CURRENT)
    monkeypatch.setattr(controller, 'require_loaded_guard', lambda: None)
    monkeypatch.setattr(controller.health, 'healthy', lambda: True)
    approved = {}
    for revision in (CURRENT, PREVIOUS, SECOND, OLD, PIN, UNAPPROVED):
        payload = revision.encode()
        digest = hashlib.sha256(payload).hexdigest()
        (receiver.SNAPSHOTS / f'{revision}-{digest}.tar.gz').write_bytes(payload)
        release = controller.RELEASES / revision
        (release / 'dist').mkdir(parents=True)
        (release / 'venv/bin').mkdir(parents=True)
        for name in ('app.py', 'websocket_worker.py', 'requirements.txt', 'requirements-prod.txt',
                     'dist/index.html', 'venv/bin/pip', 'venv/bin/gunicorn'):
            (release / name).write_bytes(payload)
            (release / name).chmod(0o555 if name.startswith('venv/bin/') else 0o444)
        (release / 'REVISION').write_text(revision + '\n')
        (release / '.release-ready').write_text(f'REVISION={revision}\nSHA256={digest}\n')
        (release / 'venv/bin/python').symlink_to('/usr/bin/python3')
        (release / '.env').symlink_to(root / 'shared/.env')
        (release / 'uploads').symlink_to(root / 'shared/uploads')
        if revision != UNAPPROVED:
            approved[revision] = digest
    policy.POLICY_PATH.write_text(json.dumps({'version': 1, 'approved': approved}))
    policy.POLICY_PATH.chmod(0o600)
    store = controller.open_store()
    store.save({'current': CURRENT, 'previous': PREVIOUS, 'transaction': None})
    evidence = {'deployments': [SECOND, PREVIOUS, CURRENT], 'pins': [PIN],
                'unapproved': [UNAPPROVED], 'source': 'verified deployment backup'}
    path = controller.STATE / 'history-evidence.json'
    path.write_bytes(tx.encode(evidence))
    path.chmod(0o600)
    lifecycle.execute('init-history', hashlib.sha256(path.read_bytes()).hexdigest())
    return root


def test_plan_is_read_only_and_protects_three_releases_and_pins(site, monkeypatch):
    monkeypatch.setattr(capacity, 'RELEASE_BYTES', capacity.BUILD_RESERVE)
    before = {p: p.lstat().st_mtime_ns for p in site.parent.rglob('*')}
    plan = lifecycle.execute('plan')
    assert plan['candidates'] == [UNAPPROVED, OLD]
    assert plan['remaining_shortfall'] > 0
    assert {p: p.lstat().st_mtime_ns for p in site.parent.rglob('*')} == before
    status = lifecycle.execute('status')
    for rev in (CURRENT, PREVIOUS, SECOND, PIN):
        assert status['versions'][rev]['protected']
    assert status['versions'][PREVIOUS]['database_compatibility'] == 'unknown'
    assert not status['versions'][PREVIOUS]['direct_rollback']


def archive_plan(monkeypatch):
    size = capacity.disk_bytes(controller.RELEASES / UNAPPROVED)
    used = capacity.disk_bytes(controller.RELEASES)
    monkeypatch.setattr(capacity, 'RELEASE_BYTES', capacity.BUILD_RESERVE + used - size)
    return lifecycle.execute('plan')


def test_archive_restore_and_replay(site, monkeypatch):
    plan = archive_plan(monkeypatch)
    assert plan['candidates'] == [UNAPPROVED]
    source = controller.RELEASES / UNAPPROVED
    before = source.stat().st_ino
    result = lifecycle.execute('archive', plan['plan_sha256'])
    assert result['archived'] == [UNAPPROVED]
    assert not source.exists()
    assert lifecycle.execute('archive', plan['plan_sha256']) == result
    assert lifecycle.execute('verify', UNAPPROVED)['verified']
    assert lifecycle.execute('restore', UNAPPROVED)['restored'] == UNAPPROVED
    assert source.stat().st_ino == before
    assert lifecycle.execute('restore', UNAPPROVED)['restored'] == UNAPPROVED
    assert not lifecycle.execute('status')['versions'][UNAPPROVED]['approved']


def test_stale_plan_and_unknown_reference_block_moves(site, monkeypatch):
    plan = archive_plan(monkeypatch)
    config = site / 'config' / 'test.conf'
    config.write_text(f'root {controller.RELEASES / UNAPPROVED}/dist;')
    monkeypatch.setattr(lifecycle, 'CONFIG_ROOTS', (config.parent,))
    with pytest.raises(lifecycle.LifecycleError, match='plan'):
        lifecycle.execute('archive', plan['plan_sha256'])
    assert (controller.RELEASES / UNAPPROVED).is_dir()
    assert lifecycle.execute('status')['versions'][UNAPPROVED]['protected']
    monkeypatch.setattr(lifecycle, 'CONFIG_ROOTS', (site / 'missing',))
    with pytest.raises(lifecycle.LifecycleError, match='configuration'):
        lifecycle.execute('plan')


def test_failed_rename_and_interrupt_after_rename_are_recoverable(site, monkeypatch):
    plan = archive_plan(monkeypatch)
    rename = lifecycle.builder.rename_noreplace
    source = controller.RELEASES / UNAPPROVED
    monkeypatch.setattr(lifecycle.builder, 'rename_noreplace', Mock(side_effect=OSError('disk full')))
    with pytest.raises(OSError, match='disk full'):
        lifecycle.execute('archive', plan['plan_sha256'])
    assert source.exists()
    assert lifecycle.execute('recover')['result'] == 'cancelled'
    plan = archive_plan(monkeypatch)

    def interrupt(src, dst):
        rename(src, dst)
        raise KeyboardInterrupt

    monkeypatch.setattr(lifecycle.builder, 'rename_noreplace', interrupt)
    with pytest.raises(KeyboardInterrupt):
        lifecycle.execute('archive', plan['plan_sha256'])
    assert not source.exists()
    assert lifecycle.execute('recover')['result'] == 'completed'
    assert lifecycle.execute('verify', UNAPPROVED)['verified']
    assert lifecycle.execute('recover')['result'] == 'idle'


def test_restore_conflict_and_corruption_fail_closed(site, monkeypatch):
    plan = archive_plan(monkeypatch)
    lifecycle.execute('archive', plan['plan_sha256'])
    source = controller.RELEASES / UNAPPROVED
    source.mkdir()
    with pytest.raises(lifecycle.LifecycleError, match='conflict'):
        lifecycle.execute('restore', UNAPPROVED)
    source.rmdir()
    archived = next(capacity.ARCHIVE.glob('*/' + UNAPPROVED))
    (archived / 'app.py').write_text('changed')
    with pytest.raises(lifecycle.LifecycleError, match='manifest'):
        lifecycle.execute('restore', UNAPPROVED)
    assert not source.exists()


def test_pending_transaction_and_bad_paths_never_move(site, monkeypatch):
    plan = archive_plan(monkeypatch)
    store = controller.open_store()
    state = store.load()
    state['transaction'] = {'old': CURRENT, 'new': OLD}
    store.save(state)
    with pytest.raises(lifecycle.LifecycleError, match='pending'):
        lifecycle.execute('archive', plan['plan_sha256'])
    assert lifecycle.execute('plan')['candidates'] == []
    with pytest.raises(lifecycle.LifecycleError, match='revision'):
        lifecycle.execute('restore', '../evil')


def test_corrupt_history_cannot_authorize_archive(site, monkeypatch):
    plan = archive_plan(monkeypatch)
    controller.open_store().history_path.write_text('{}')
    with pytest.raises(tx.TransactionError):
        lifecycle.execute('archive', plan['plan_sha256'])
    assert (controller.RELEASES / UNAPPROVED).exists()


def test_legacy_batches_and_republication_gate(site, monkeypatch):
    import deploy_pipeline as pipeline

    for name, revision in [('0b16c4e-place-redirect', OLD), ('d441736', UNAPPROVED)]:
        batch = capacity.ARCHIVE / name
        batch.mkdir(mode=0o700)
        source = controller.RELEASES / revision
        target = batch / revision
        entries = lifecycle.manifest(source)
        data = json.dumps(entries, sort_keys=True, indent=2).encode()
        record = {'revision': revision, 'original': str(source), 'archived': str(target),
                  'sha256': hashlib.sha256(data).hexdigest(), 'entries': len(entries),
                  'bytes': capacity.disk_bytes(source), 'owner': 0, 'group': 0, 'mode': entries['.']['mode']}
        if revision == OLD:
            record['package_sha256'] = controller.validate_release(revision)
        tx.atomic_write(target.with_suffix('.json'), data)
        tx.atomic_write(batch / 'archive.json', tx.encode({'records': [record], 'time': '2026-12-31T12:52:57Z',
                                                           'free_bytes': 1, 'policy_sha256': '0' * 64}))
        source.rename(target)
        assert lifecycle.execute('verify', revision)['restorable']
    digest = lifecycle.execute('verify', OLD)['package_sha256']
    def receive(fd, *, lifecycle_fd, allow_existing, preflight):
        preflight(OLD)
        return OLD, digest

    monkeypatch.setattr(receiver, 'accept', receive)
    monkeypatch.setattr(pipeline.builder, 'build', Mock())
    with pytest.raises(pipeline.PipelineError, match='restore'):
        pipeline.prepare(0)
    pipeline.builder.build.assert_not_called()
    lifecycle.execute('restore', OLD)
    assert pipeline.prepare(0) == (OLD, digest)
    assert lifecycle.execute('status')['versions'][OLD]['protected']


def test_lock_excludes_archive_and_pending_journal_blocks_deploy(site, monkeypatch):
    import deploy_pipeline as pipeline

    plan = archive_plan(monkeypatch)
    lock = receiver.take_lock()
    take_lock = receiver.take_lock
    monkeypatch.setattr(receiver, 'take_lock', lambda: take_lock(timeout=0.01))
    try:
        with pytest.raises(receiver.Rejected, match='lock timeout'):
            lifecycle.execute('archive', plan['plan_sha256'])
    finally:
        os.close(lock)
    monkeypatch.setattr(lifecycle.builder, 'rename_noreplace', Mock(side_effect=OSError('interrupted')))
    with pytest.raises(OSError, match='interrupted'):
        lifecycle.execute('archive', plan['plan_sha256'])
    with pytest.raises(tx.TransactionError, match='pending archive'):
        pipeline.prepare(0)


def test_history_source_digest_and_db_evidence_must_match(site):
    with pytest.raises(lifecycle.LifecycleError, match='digest'):
        lifecycle.execute('init-history', '0' * 64)
    evidence = controller.STATE / 'database-compatibility.json'
    tx.atomic_write(evidence, tx.encode({'current': CURRENT, 'compatible': [PREVIOUS],
                                         'activation_id': lifecycle.execute('status')['activation_id'],
                                         'database_generation': lifecycle.execute('status')['database_generation'],
                                         'evidence': 'isolated migration rehearsal'}))
    status = lifecycle.execute('status')
    assert status['versions'][PREVIOUS]['direct_rollback']
    assert not status['versions'][SECOND]['direct_rollback']
    tx.atomic_write(evidence, tx.encode({'current': OLD, 'compatible': [PREVIOUS],
                                         'evidence': 'outdated rehearsal'}))
    assert not lifecycle.execute('status')['versions'][PREVIOUS]['direct_rollback']


def test_missing_evidence_reports_blockers_without_modifying_state(site, monkeypatch):
    (controller.STATE / 'history-evidence.json').unlink()
    plan = archive_plan(monkeypatch)
    assert not plan['candidates']
    assert 'unconfirmed deployment history' in plan['blockers']
    assert all(item['protected'] for item in plan['versions'].values())


def test_modified_tree_during_batch_is_not_archived(site, monkeypatch):
    used = capacity.disk_bytes(controller.RELEASES)
    needed = capacity.disk_bytes(controller.RELEASES / UNAPPROVED) + 1
    monkeypatch.setattr(capacity, 'RELEASE_BYTES', capacity.BUILD_RESERVE + used - needed)
    plan = lifecycle.execute('plan')
    assert plan['candidates'] == [UNAPPROVED, OLD]
    original = lifecycle.builder.rename_noreplace

    def change_second(src, dst):
        original(src, dst)
        (controller.RELEASES / OLD / 'app.py').write_bytes(b'x' * 40)

    monkeypatch.setattr(lifecycle.builder, 'rename_noreplace', change_second)
    with pytest.raises(lifecycle.LifecycleError, match='changed'):
        lifecycle.execute('archive', plan['plan_sha256'])
    assert (controller.RELEASES / OLD).is_dir()
    assert lifecycle.execute('verify', UNAPPROVED)['verified']


def test_restore_refuses_low_space_and_interrupted_restore_recovers(site, monkeypatch):
    plan = archive_plan(monkeypatch)
    lifecycle.execute('archive', plan['plan_sha256'])
    monkeypatch.setattr(capacity, 'RELEASE_BYTES', capacity.MARGIN)
    with pytest.raises(capacity.BuildError, match='restore'):
        lifecycle.execute('restore', UNAPPROVED)
    monkeypatch.setattr(capacity, 'RELEASE_BYTES', 3 * 1024**3)
    rename = lifecycle.builder.rename_noreplace

    def interrupt(src, dst):
        rename(src, dst)
        raise KeyboardInterrupt

    monkeypatch.setattr(lifecycle.builder, 'rename_noreplace', interrupt)
    with pytest.raises(KeyboardInterrupt):
        lifecycle.execute('restore', UNAPPROVED)
    assert lifecycle.execute('recover')['result'] == 'completed'
    assert lifecycle.execute('restore', UNAPPROVED)['restored'] == UNAPPROVED


def test_corrupt_pending_or_untrusted_archive_path_refuses_recovery(site, monkeypatch):
    plan = archive_plan(monkeypatch)
    monkeypatch.setattr(lifecycle.builder, 'rename_noreplace', Mock(side_effect=OSError('interrupt')))
    with pytest.raises(OSError):
        lifecycle.execute('archive', plan['plan_sha256'])
    (controller.STATE / lifecycle.PENDING).write_text('{}')
    with pytest.raises(tx.TransactionError):
        lifecycle.execute('recover')
    assert (controller.RELEASES / UNAPPROVED).exists()


def test_invalid_history_cannot_be_used_to_seed_another_state(site):
    evidence = controller.STATE / 'history-evidence.json'
    data = json.loads(evidence.read_bytes())
    data['deployments'] = [SECOND, OLD, CURRENT]
    tx.atomic_write(evidence, tx.encode(data))
    with pytest.raises(lifecycle.LifecycleError, match='deployment state'):
        lifecycle.execute('init-history', hashlib.sha256(evidence.read_bytes()).hexdigest())
    assert controller.open_store().history() == [SECOND, PREVIOUS, CURRENT]


def test_partial_batch_retries_same_approval_without_repeating_completed_moves(site, monkeypatch):
    used = capacity.disk_bytes(controller.RELEASES)
    size = capacity.disk_bytes(controller.RELEASES / UNAPPROVED)
    monkeypatch.setattr(capacity, 'RELEASE_BYTES', capacity.BUILD_RESERVE + used - size - 1)
    plan = lifecycle.execute('plan')
    rename = lifecycle.builder.rename_noreplace

    def interrupt(src, dst):
        if src.name == OLD:
            raise OSError('disk full')
        rename(src, dst)

    monkeypatch.setattr(lifecycle.builder, 'rename_noreplace', interrupt)
    with pytest.raises(OSError, match='disk full'):
        lifecycle.execute('archive', plan['plan_sha256'])
    assert lifecycle.execute('recover')['result'] == 'cancelled'
    monkeypatch.setattr(lifecycle.builder, 'rename_noreplace', rename)
    assert lifecycle.execute('archive', plan['plan_sha256'])['archived'] == [UNAPPROVED, OLD]
    assert len(list(capacity.ARCHIVE.iterdir())) == 2


def test_manifest_limit_checked_before_moving(site, monkeypatch):
    plan = archive_plan(monkeypatch)
    monkeypatch.setattr(tx, 'MAX_RECORD_BYTES', 2500)
    with pytest.raises((tx.TransactionError, lifecycle.LifecycleError), match='large|limit'):
        lifecycle.execute('archive', plan['plan_sha256'])
    assert (controller.RELEASES / UNAPPROVED).exists()
    assert not list(capacity.ARCHIVE.iterdir())


def test_tampering_with_batch_record_is_detected(site, monkeypatch):
    plan = archive_plan(monkeypatch)
    lifecycle.execute('archive', plan['plan_sha256'])
    batch = next(capacity.ARCHIVE.glob('*/archive.json'))
    metadata = json.loads(batch.read_bytes())
    metadata['policy_sha256'] = '0' * 64
    tx.atomic_write(batch, tx.encode(metadata))
    with pytest.raises((tx.TransactionError, lifecycle.LifecycleError, ValueError), match='record|policy'):
        lifecycle.execute('verify', UNAPPROVED)


def test_preapproved_future_release_keeps_archiving_available(site, monkeypatch):
    data = json.loads(policy.POLICY_PATH.read_bytes())
    data['approved']['1' * 40] = '2' * 64
    tx.atomic_write(policy.POLICY_PATH, tx.encode(data))
    plan = archive_plan(monkeypatch)
    assert plan['candidates'] == [UNAPPROVED]


def test_host_resource_shortfall_cannot_be_solved_by_moving(site, monkeypatch):
    measured = capacity.measure(controller.ROOT, capacity.ARCHIVE)
    monkeypatch.setattr(capacity, 'measure', lambda *a: capacity.Capacity(
        measured.releases, measured.work, measured.archive, 0, 0))
    plan = archive_plan(monkeypatch)
    assert plan['capacity']['host_shortfall'] > 0 and plan['capacity']['inode_shortfall'] > 0
    assert not plan['candidates']


def test_history_binding_and_relative_configuration_references(site, monkeypatch):
    config = site / 'config' / 'test.conf'
    config.write_text('WorkingDirectory=releases/' + OLD)
    monkeypatch.setattr(lifecycle, 'CONFIG_ROOTS', (config.parent,))
    assert lifecycle.execute('status')['versions'][OLD]['protected']
    evidence = controller.STATE / 'history-evidence.json'
    document = json.loads(evidence.read_bytes())
    document['pins'] = []
    tx.atomic_write(evidence, tx.encode(document))
    assert 'unconfirmed deployment history' in lifecycle.execute('plan')['blockers']


def test_no_automatic_rebuild_when_archive_is_present(site, monkeypatch):
    plan = archive_plan(monkeypatch)
    lifecycle.execute('archive', plan['plan_sha256'])
    result = lifecycle.execute('status')
    assert result['archive_advice'] and result['capacity']['archive'] > 0
    assert not result['versions'][UNAPPROVED]['direct_rollback']
    assert lifecycle.execute('verify', UNAPPROVED)['restorable']


def test_unknown_or_symlinked_release_paths_fail_closed(site, monkeypatch):
    plan = archive_plan(monkeypatch)
    (controller.RELEASES / 'unexpected').symlink_to(site / 'shared')
    with pytest.raises(lifecycle.LifecycleError, match='unknown release path'):
        lifecycle.execute('archive', plan['plan_sha256'])
    assert (controller.RELEASES / UNAPPROVED).exists()


def test_ambiguous_pending_locations_require_manual_review(site, monkeypatch):
    plan = archive_plan(monkeypatch)
    monkeypatch.setattr(lifecycle.builder, 'rename_noreplace', Mock(side_effect=OSError('injected')))
    with pytest.raises(OSError):
        lifecycle.execute('archive', plan['plan_sha256'])
    archived = Path(tx.checked_record(controller.STATE / lifecycle.PENDING)['record']['archived'])
    archived.mkdir()
    with pytest.raises(lifecycle.LifecycleError, match='ambiguous'):
        lifecycle.execute('recover')
    assert (controller.RELEASES / UNAPPROVED).exists() and archived.exists()


def test_cli_status_and_plan_show_capacity_and_full_identity(site, capsys, monkeypatch):
    for action in ('status', 'plan'):
        monkeypatch.setattr(sys, 'argv', ['release_lifecycle.py', action])
        assert lifecycle.main() == 0
        output = json.loads(capsys.readouterr().out)
        assert output['versions'][CURRENT]['protected']
        assert output['capacity']['build_reserve'] == 1264 * 1024**2
        assert output['capacity']['limit'] == 3 * 1024**3


def test_missing_archive_batch_prevents_rebuild(site, monkeypatch):
    plan = archive_plan(monkeypatch)
    lifecycle.execute('archive', plan['plan_sha256'])
    batch = next(capacity.ARCHIVE.iterdir())
    batch.rename(site / 'missing-batch')
    with pytest.raises(ValueError, match='missing archive'):
        lifecycle.archive_index()


def test_referenced_archive_can_be_restored_to_resolve_blocker(site, monkeypatch):
    plan = archive_plan(monkeypatch)
    lifecycle.execute('archive', plan['plan_sha256'])
    config = site / 'config' / 'test.conf'
    config.write_text(f'root {controller.RELEASES / UNAPPROVED}/dist;')
    monkeypatch.setattr(lifecycle, 'CONFIG_ROOTS', (config.parent,))
    assert lifecycle.execute('plan')['blockers']
    assert lifecycle.execute('restore', UNAPPROVED)['restored'] == UNAPPROVED
    assert not lifecycle.execute('plan')['blockers']


def test_manifest_and_event_cannot_be_bypassed_by_missing_root(site, monkeypatch):
    plan = archive_plan(monkeypatch)
    lifecycle.execute('archive', plan['plan_sha256'])
    capacity.ARCHIVE.rename(site / 'missing-root')
    with pytest.raises(ValueError, match='missing archive'):
        lifecycle.archive_index()


def test_reviewed_baseline_and_capacity_plan_match_inventory(site, monkeypatch):
    doc = (Path(__file__).resolve().parents[1] / 'deploy/server/LIFECYCLE.md').read_text(encoding='utf-8')
    evidence = json.loads(doc.split('```json\n')[1].split('```')[0])
    protected = evidence['pins']
    assert [rev[:7] for rev in protected] == ['1591b9d', '0b16c4e', 'd441736', 'fe7b74c', '99247df', '4ee049b']
    candidates = ['9430ee6ffddf362b21b95707145bc9d38ffd18de',
                  '794f7b668bb424e1a74a619084a201f56f48a0ae',
                  '79ab2853e5cacaa1eab681d59f8404c4c9eb74cb']
    sizes = [296808448, 296808448, 296804352, 281620480, 281542656, 281538560,
             296648704, 296747008, 296767488]
    versions = {}
    for i, (revision, size) in enumerate(zip(protected + candidates, sizes, strict=True)):
        versions[revision] = {'bytes': size, 'approved': i not in (4, 5),
                              'protected': ['pinned'] if revision in protected else []}
        if revision in candidates:
            directory = controller.RELEASES / revision
            directory.mkdir()
            marker = directory / '.release-ready'
            marker.touch()
            os.utime(marker, (i, i))
    measured = capacity.Capacity(2625290240, 4096, 1166639104, 35045343344, 5670205)
    plan = lifecycle.plan({'versions': versions, 'blockers': [], 'capacity': {
        'releases': 2625290240, 'limit': 3 * 1024**3, 'build_reserve': 1264 * 1024**2,
        'shortfall': measured.shortfall, 'host_shortfall': 0, 'inode_shortfall': 0}})
    assert plan['candidates'] == candidates
    assert plan['remaining_shortfall'] == 0
    assert round(plan['projected_available'] / 1024**2, 2) == 1417.25


def test_restore_dangling_config_symlink_only_for_exact_archived_tree(site, monkeypatch):
    proposal = archive_plan(monkeypatch)
    lifecycle.execute('archive', proposal['plan_sha256'])
    config = site / 'config'
    link = config / 'test-dist'
    link.symlink_to(controller.RELEASES / UNAPPROVED / 'dist')
    monkeypatch.setattr(lifecycle, 'CONFIG_ROOTS', (config,))
    assert not link.exists()
    assert lifecycle.execute('restore', UNAPPROVED)['restored'] == UNAPPROVED
    assert link.is_dir()
    assert 'configuration or process reference' in lifecycle.execute('status')['versions'][UNAPPROVED]['protected']


def test_batch_rejects_oversized_second_manifest_before_any_rename(site, monkeypatch):
    used = capacity.disk_bytes(controller.RELEASES)
    size = capacity.disk_bytes(controller.RELEASES / UNAPPROVED)
    monkeypatch.setattr(capacity, 'RELEASE_BYTES', capacity.BUILD_RESERVE + used - size - 1)
    # Use long legal names to exceed a reduced record bound without allocating 16 MiB.
    for i in range(100):
        (controller.RELEASES / OLD / (str(i) + 'x' * 160)).touch()
    monkeypatch.setattr(tx, 'MAX_RECORD_BYTES', 16 * 1024)
    with pytest.raises((lifecycle.LifecycleError, tx.TransactionError), match='manifest|large'):
        proposal = lifecycle.execute('plan')
        assert proposal['candidates'] == [UNAPPROVED, OLD]
        lifecycle.execute('archive', proposal['plan_sha256'])
    assert (controller.RELEASES / UNAPPROVED).is_dir()
    assert (controller.RELEASES / OLD).is_dir()
    assert not list(capacity.ARCHIVE.iterdir())


def test_batch_rejects_second_destination_collision_before_any_move(site, monkeypatch):
    used = capacity.disk_bytes(controller.RELEASES)
    size = capacity.disk_bytes(controller.RELEASES / UNAPPROVED)
    monkeypatch.setattr(capacity, 'RELEASE_BYTES', capacity.BUILD_RESERVE + used - size - 1)
    proposal = lifecycle.execute('plan')
    ids = iter([lifecycle.uuid.UUID(int=1), lifecycle.uuid.UUID(int=1)])
    monkeypatch.setattr(lifecycle.uuid, 'uuid4', lambda: next(ids))
    with pytest.raises(lifecycle.LifecycleError, match='conflict'):
        lifecycle.execute('archive', proposal['plan_sha256'])
    assert not list(capacity.ARCHIVE.iterdir())
    assert (controller.RELEASES / UNAPPROVED).is_dir()


@pytest.mark.parametrize('target', ['missing', '../shared', '.env'])
def test_dangling_link_cannot_escape_or_invent_archived_targets(site, monkeypatch, target):
    proposal = archive_plan(monkeypatch)
    lifecycle.execute('archive', proposal['plan_sha256'])
    config = site / 'config'
    (config / 'test-dist').symlink_to(controller.RELEASES / UNAPPROVED / target)
    monkeypatch.setattr(lifecycle, 'CONFIG_ROOTS', (config,))
    with pytest.raises(lifecycle.LifecycleError, match='configuration link'):
        lifecycle.execute('restore', UNAPPROVED)
    assert not (controller.RELEASES / UNAPPROVED).exists()


def test_old_compatibility_evidence_cannot_reactivate_after_a_b_a(site, monkeypatch):
    store = controller.open_store()
    initial = lifecycle.execute('status')['activation_id']
    evidence = controller.STATE / 'database-compatibility.json'
    tx.atomic_write(evidence, tx.encode({'current': CURRENT, 'activation_id': initial,
                                         'database_generation': lifecycle.execute('status')['database_generation'],
                                         'compatible': [PREVIOUS], 'evidence': 'verified schema'}))
    assert lifecycle.execute('status')['versions'][PREVIOUS]['direct_rollback']
    for target in (PREVIOUS, CURRENT):
        tx.deploy(store, target, lambda _: None, lambda: True, authorize=lambda _: None, stop=lambda: None)
    status = lifecycle.execute('status')
    assert status['activation_id'] != initial
    assert not status['versions'][PREVIOUS]['direct_rollback']
    assert status['versions'][PREVIOUS]['database_compatibility'] == 'unknown'


def test_database_restore_invalidates_evidence_even_without_switch(site):
    initial = lifecycle.execute('status')['activation_id']
    evidence = controller.STATE / 'database-compatibility.json'
    tx.atomic_write(evidence, tx.encode({'current': CURRENT, 'activation_id': initial,
                                         'database_generation': lifecycle.execute('status')['database_generation'],
                                         'compatible': [PREVIOUS], 'evidence': 'before restore'}))
    assert lifecycle.execute('status')['versions'][PREVIOUS]['direct_rollback']
    lifecycle.execute('invalidate-db', 'restore')
    status = lifecycle.execute('status')
    assert status['activation_id'] == initial
    assert not status['versions'][PREVIOUS]['direct_rollback']
    assert status['versions'][PREVIOUS]['database_compatibility'] == 'unknown'


def test_legacy_evidence_cannot_confirm_rollback(site):
    path = controller.STATE / 'database-compatibility.json'
    tx.atomic_write(path, tx.encode({'current': CURRENT, 'compatible': [PREVIOUS], 'evidence': 'old format'}))
    assert not lifecycle.execute('status')['versions'][PREVIOUS]['direct_rollback']


@pytest.mark.parametrize('where', ['deployment-state.json', 'release-history.json'])
def test_interrupted_history_blocks_every_mutation_until_verified_recovery(site, monkeypatch, where):
    import deploy_pipeline as pipeline

    store = controller.open_store()
    save = tx.atomic_write
    proposal = archive_plan(monkeypatch)
    changed = False

    def interrupt(path, data):
        if path.name == where and (store.pending_path.exists() or path == store.history_path):
            raise OSError('simulated interruption')
        save(path, data)

    def switch(revision):
        nonlocal changed
        changed = True
        controller.CURRENT.unlink()
        controller.CURRENT.symlink_to('releases/' + revision)

    monkeypatch.setattr(tx, 'atomic_write', interrupt)
    with pytest.raises(OSError, match='interruption'):
        tx.deploy(store, OLD, switch, lambda: True, authorize=lambda _: None, stop=lambda: None)
    assert changed
    monkeypatch.setattr(tx, 'atomic_write', save)
    original = store.pending_path.read_bytes()
    for operation in (lambda: pipeline.run(0), lambda: pipeline.prepare(0),
                      lambda: pipeline.prepare(0, allow_pending=True),
                      lambda: lifecycle.execute('archive', proposal['plan_sha256']),
                      lambda: lifecycle.execute('restore', UNAPPROVED),
                      lambda: lifecycle.execute('invalidate-db', 'migration'),
                      lambda: controller.maintenance_activate(OLD)):
        with pytest.raises(tx.TransactionError, match='pending history'):
            operation()
        assert store.pending_path.read_bytes() == original
    with pytest.raises(lifecycle.LifecycleError, match='confirmed current'):
        lifecycle.execute('recover-history')
    assert store.pending_path.read_bytes() == original
    monkeypatch.setattr(controller, 'service_matches_current', lambda rev: rev == OLD)
    held = receiver.take_lock()
    take = receiver.take_lock
    monkeypatch.setattr(receiver, 'take_lock', lambda: take(timeout=0.01))
    try:
        with pytest.raises(receiver.Rejected, match='timeout'):
            lifecycle.execute('recover-history')
    finally:
        os.close(held)
    assert lifecycle.execute('recover-history')['result'] == 'completed'
    assert store.load()['current'] == OLD
    assert store.history() == [SECOND, PREVIOUS, CURRENT, OLD]
    assert lifecycle.execute('recover-history')['result'] == 'idle'


def test_history_recovery_refuses_changed_previous(site, monkeypatch):
    store = controller.open_store()
    write = tx.atomic_write

    def interrupt(path, data):
        if path == store.history_path:
            raise OSError('interruption')
        write(path, data)

    monkeypatch.setattr(tx, 'atomic_write', interrupt)
    with pytest.raises(OSError):
        tx.deploy(store, OLD, lambda _: None, lambda: True, authorize=lambda _: None, stop=lambda: None)
    monkeypatch.setattr(tx, 'atomic_write', write)
    state = tx.read_record(store.path)
    state['previous'] = SECOND
    tx.atomic_write(store.path, tx.encode(state))
    with pytest.raises(tx.TransactionError, match='ambiguous'):
        lifecycle.execute('recover-history')
    assert store.pending_path.exists()


def test_failed_switch_and_same_version_do_not_create_activation(site):
    store = controller.open_store()
    previous = lifecycle.execute('status')
    checks = iter([False, True])
    with pytest.raises(tx.TransactionError, match='rollback succeeded'):
        tx.deploy(store, OLD, lambda _: None, lambda: next(checks), authorize=lambda _: None, stop=lambda: None)
    with pytest.raises(tx.TransactionError, match='invalid target'):
        tx.deploy(store, CURRENT, lambda _: None, lambda: True, authorize=lambda _: None, stop=lambda: None)
    status = lifecycle.execute('status')
    assert status['activation_id'] == previous['activation_id']
    assert status['database_generation'] == previous['database_generation']
    assert status['history'] == previous['history']
    lifecycle.execute('invalidate-db', 'migration')
    assert lifecycle.execute('status')['database_generation'] != previous['database_generation']


def test_recovery_refuses_unconfirmed_restart_or_inconsistent_previous(site):
    store = controller.open_store()
    initial = store.load()
    before = {**initial, 'transaction': {'old': CURRENT, 'new': OLD, 'restart_uncertain': True}}
    prior = store.history_record()
    updated = {'revisions': prior['revisions'] + [OLD], 'activations': prior['activations'] + ['1' * 32],
               'database_generation': '2' * 32}
    for state in (before, {**before, 'previous': SECOND, 'transaction': {'old': CURRENT, 'new': OLD}}):
        tx.atomic_write(store.path, tx.encode(state))
        tx.write_record(store.pending_path, {'before': state, 'after': {
            'current': OLD, 'previous': CURRENT, 'transaction': None}, 'prior': prior, 'updated': updated})
        with pytest.raises(tx.TransactionError, match='invalid history transition'):
            lifecycle.execute('recover-history')
        assert store.pending_path.exists()


def test_relative_dangling_link_can_be_restored(site, monkeypatch):
    proposal = archive_plan(monkeypatch)
    lifecycle.execute('archive', proposal['plan_sha256'])
    config = site / 'config'
    link = config / 'test-dist'
    link.symlink_to('../releases/' + UNAPPROVED + '/dist')
    monkeypatch.setattr(lifecycle, 'CONFIG_ROOTS', (config,))
    assert lifecycle.execute('restore', UNAPPROVED)['restored'] == UNAPPROVED
    assert link.is_dir()


def test_preflight_reserves_all_metadata_before_first_move(site, monkeypatch):
    proposal = archive_plan(monkeypatch)
    measured = capacity.measure(controller.ROOT, capacity.ARCHIVE)
    monkeypatch.setattr(capacity, 'measure', lambda *args: capacity.Capacity(
        measured.releases, measured.work, measured.archive, capacity.FREE_BYTES + capacity.HOST_RESERVE,
        capacity.INODE_RESERVE))
    with pytest.raises(capacity.BuildError, match='insufficient'):
        lifecycle.execute('archive', proposal['plan_sha256'])
    assert not list(capacity.ARCHIVE.iterdir())
    assert not list(controller.STATE.glob('archive-approval-*.json'))


def test_startup_policy_rejects_pending_history(site, monkeypatch):
    state = controller.open_store()
    monkeypatch.setattr(policy, 'STATE_PATH', state.path)
    policy.check_current()
    state.pending_path.touch(mode=0o600)
    with pytest.raises(policy.PolicyError, match='pending'):
        policy.check_current()


def test_history_recovery_after_reboot_requires_explicit_verified_stop(site, monkeypatch):
    store = controller.open_store()
    original = tx.atomic_write

    def interrupt(path, data):
        if path == store.history_path:
            raise OSError('interrupted')
        original(path, data)

    monkeypatch.setattr(tx, 'atomic_write', interrupt)
    with pytest.raises(OSError):
        tx.deploy(store, OLD, lambda _: None, lambda: True, authorize=lambda _: None, stop=lambda: None)
    monkeypatch.setattr(tx, 'atomic_write', original)
    controller.CURRENT.unlink()
    controller.CURRENT.symlink_to('releases/' + OLD)
    monkeypatch.setattr(controller, 'health', Mock(healthy=lambda: False))
    monkeypatch.setattr(controller, 'service_cgroup', lambda: site / 'test-cgroup')
    monkeypatch.setattr(controller, 'service_fully_stopped', lambda _: False)
    with pytest.raises(lifecycle.LifecycleError, match='stopped'):
        lifecycle.execute('recover-history', '--stopped')
    assert store.pending_path.exists()
    monkeypatch.setattr(controller, 'service_fully_stopped', lambda _: True)
    assert lifecycle.execute('recover-history', '--stopped')['service'] == 'stopped'
    assert store.load()['current'] == OLD
    assert store.history()[-1] == OLD


def test_multiple_archived_references_can_be_restored_one_at_a_time(site, monkeypatch):
    used = capacity.disk_bytes(controller.RELEASES)
    size = capacity.disk_bytes(controller.RELEASES / UNAPPROVED)
    monkeypatch.setattr(capacity, 'RELEASE_BYTES', capacity.BUILD_RESERVE + used - size - 1)
    proposal = lifecycle.execute('plan')
    lifecycle.execute('archive', proposal['plan_sha256'])
    config = site / 'config'
    for revision in (OLD, UNAPPROVED):
        (config / revision).symlink_to(controller.RELEASES / revision / 'dist')
    monkeypatch.setattr(lifecycle, 'CONFIG_ROOTS', (config,))
    assert lifecycle.execute('plan')['blockers']
    for revision in (OLD, UNAPPROVED):
        assert lifecycle.execute('restore', revision)['restored'] == revision
    assert not lifecycle.execute('plan')['blockers']


def test_systemd_environment_alias_protects_release_and_can_be_restored(site, monkeypatch):
    proposal = archive_plan(monkeypatch)
    alias = site / 'config' / 'external-env'
    alias.symlink_to(controller.RELEASES / UNAPPROVED / 'app.py')
    report = f'EnvironmentFiles={alias} (ignore_errors=no)\n'.encode()
    monkeypatch.setattr(lifecycle, 'subprocess', Mock(run=Mock(return_value=Mock(stdout=report))))
    scan = scan_systemd_and_processes
    # Use only the supplied systemd sample. Never scan the host processes in this test.
    monkeypatch.setattr(lifecycle, 'scan_live_references', lambda visit, index: scan(visit, index))
    monkeypatch.setattr(lifecycle, 'PROC', site / 'empty-proc')
    (site / 'empty-proc').mkdir()
    assert UNAPPROVED in lifecycle.references({})
    alias.unlink()
    monkeypatch.setattr(lifecycle, 'scan_live_references', lambda visit, index: None)
    lifecycle.execute('archive', proposal['plan_sha256'])
    alias.symlink_to(controller.RELEASES / UNAPPROVED / 'app.py')
    monkeypatch.setattr(lifecycle, 'scan_live_references', lambda visit, index: scan(visit, index))
    assert UNAPPROVED in lifecycle.references(lifecycle.archive_index())

    assert lifecycle.execute('restore', UNAPPROVED)['restored'] == UNAPPROVED
    assert alias.is_file()
    assert 'configuration or process reference' in lifecycle.execute('status')['versions'][UNAPPROVED]['protected']
