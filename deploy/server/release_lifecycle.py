#!/usr/bin/python3
"""Root-only release inventory and supervised, reversible archive operations."""
import argparse
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import uuid
from datetime import datetime, timezone
from itertools import pairwise
from pathlib import Path

import deployment_controller as controller
import deployment_transaction as tx
import receive_artifact as receiver
import release_archive
import release_builder as builder
import release_capacity as capacity
import release_policy as policy

CONFIG_ROOTS = tuple(Path(p) for p in (
    '/etc/systemd/system', '/run/systemd/system', '/etc/nginx', '/etc/cron.d',
    '/home/ubuntu/scripts', '/usr/local/sbin', '/usr/local/bin', '/usr/lib/systemd/system',
    '/etc/crontab', '/var/spool/cron/crontabs',
))
PROC = Path('/proc')
BATCH = release_archive.BATCH
PENDING = tx.LIFECYCLE_PENDING


class LifecycleError(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise LifecycleError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def hash_file(path):
    with path.open('rb') as stream:
        digest = hashlib.sha256()
        for block in iter(lambda: stream.read(1024**2), b''):
            digest.update(block)
        return digest.hexdigest()


def read_evidence(store):
    path = store.directory / 'history-evidence.json'
    evidence = tx.read_record(path)
    require(isinstance(evidence, dict) and set(evidence) == {
        'source', 'deployments', 'pins', 'unapproved'}, 'invalid history evidence')
    require(isinstance(evidence['source'], str) and evidence['source'].strip(), 'missing evidence source')
    for key in ('deployments', 'pins', 'unapproved'):
        values = evidence[key]
        require(isinstance(values, list) and all(tx.valid_revision(v) for v in values),
                f'invalid evidence: {key}')
    history = evidence['deployments']
    require(len(history) >= 3 and len(set(history)) >= 3 and
            all(a != b for a, b in pairwise(history)), 'insufficient deployment history')
    return evidence, hash_file(path)


def initialize_history(store, digest):
    evidence, actual = read_evidence(store)
    require(actual == digest, 'history evidence digest mismatch')
    state = store.load()
    history = evidence['deployments']
    require(state['transaction'] is None and history[-2:] == [state['previous'], state['current']],
            'evidence does not match deployment state')
    require(controller.current_revision() == state['current'] and controller.no_service_jobs()
            and controller.service_matches_current(state['current']) and controller.health.healthy(),
            'current service not confirmed')
    for revision in list(dict.fromkeys(reversed(history)))[:3]:
        controller.validate_release(revision)
        policy.check_revision(revision)
    existing = store.history()
    require(not existing or history[-len(existing):] == existing, 'conflicting deployment history')
    store.initialize_history(history)
    tx.write_record(store.directory / 'history-source.json', {'sha256': actual, 'source': evidence['source']})
    return {'history': history, 'evidence_sha256': actual}


def archived_target(target, archive):
    # Resolve the existing prefix only. No traversal or links within the archived tree.
    parts = target.parts
    require('releases' in parts, f'unverified configuration link: {target}')
    root_index = parts.index('releases')
    prefix = Path(*parts[:root_index + 1]).resolve(strict=True)
    relative = parts[root_index + 1:]
    require(prefix == controller.RELEASES and relative and '..' not in relative,
            f'unverified configuration link: {target}')
    revision, *children = relative
    require(revision in archive and not os.path.lexists(prefix / revision),
            f'unverified configuration link: {target}')
    actual = Path(archive[revision]['archived'])
    for part in children:
        actual = actual / part
        require(not actual.is_symlink() and actual.exists(), f'unverified configuration link: {target}')
    return prefix.joinpath(*relative)


def open_directory(path):
    """Pin each parent without following a substituted symlink."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    require(path.is_absolute() and '..' not in path.parts, f'unsafe directory: {path}')
    fd = os.open('/', flags)
    try:
        for part in path.parts[1:]:
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def scan_file(path, limit, scan, *, parent_fd=None):
    flags = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_CLOEXEC
    owned = parent_fd is None
    if owned:
        parent_fd = open_directory(path.parent)
    try:
        fd = os.open(path.name, flags, dir_fd=parent_fd)
    finally:
        if owned:
            os.close(parent_fd)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_size <= limit, f'unsafe configuration file: {path}')
        data = stream.read(limit + 1)
        require(len(data) <= limit, f'oversized configuration: {path}')
        scan(data)


def scan_link(path, archive, scan, *, parent_fd=None):
    if parent_fd is None:
        fd = open_directory(path.parent)
        try:
            return scan_link(path, archive, scan, parent_fd=fd)
        finally:
            os.close(fd)
    target = path.parent / os.readlink(path.name, dir_fd=parent_fd)
    try:
        resolved = target.resolve(strict=True)
    except FileNotFoundError:
        resolved = archived_target(target, archive)
    scan(os.fsencode(resolved))
    return resolved


def references(archive):
    """Read configured paths and live process references without following release links."""
    found = set()
    prefix = re.escape(os.fsencode(controller.RELEASES))
    pattern = re.compile(rb'(?:' + prefix + rb'|(?<![a-zA-Z0-9_./-])(?:[.]{1,2}/)*releases)/'
                         rb'([0-9a-f]{40})(?![0-9a-f])')

    def scan(data):
        found.update(match.decode('ascii') for match in pattern.findall(data))

    for directory in CONFIG_ROOTS:
        require(not directory.is_symlink(), f'unsafe configuration root: {directory}')
        if directory.is_file():
            scan_file(directory, 16 * 1024**2, scan)
            continue
        require(directory.is_dir(), f'cannot inspect configuration: {directory}')
        root_fd = open_directory(directory)
        try:
            for parent, dirs, files, fd in os.fwalk('.', dir_fd=root_fd, onerror=raise_error):
                for name in dirs + files:
                    path = directory / parent / name
                    mode = os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode
                    if stat.S_ISLNK(mode):
                        target = scan_link(path, archive, scan, parent_fd=fd)
                        if target.is_relative_to(controller.RELEASES) or target == Path('/dev/null'):
                            continue
                        require(any(target.is_relative_to(root) for root in CONFIG_ROOTS),
                                f'unverified configuration link: {path}')
                        if target.is_file():
                            scan_file(target, 16 * 1024**2, scan)
                    elif stat.S_ISREG(mode):
                        if path != policy.POLICY_PATH:
                            scan_file(path, 16 * 1024**2, scan, parent_fd=fd)
                    elif not stat.S_ISDIR(mode):
                        raise LifecycleError(f'unsafe configuration entry: {path}')
        finally:
            os.close(root_fd)
    scan_live_references(scan, archive)
    return found


def scan_live_references(scan, archive):
    units = subprocess.run(['/usr/bin/systemctl', 'show', '--all', '--no-pager',
                            '-p', 'WorkingDirectory', '-p', 'RootDirectory', '-p', 'ExecStart',
                            '-p', 'ExecStartPre', '-p', 'ExecStop', '-p', 'EnvironmentFiles',
                            '-p', 'FragmentPath', '-p', 'DropInPaths', '*.service'],
                           capture_output=True, check=True, timeout=30)
    scan(units.stdout)
    for line in units.stdout.splitlines():
        if line.startswith(b'EnvironmentFiles='):
            value = line.partition(b'=')[2]
            matches = re.findall(rb'(/[^ ]+) \(ignore_errors=(yes|no)\)', value)
            require(not value or matches, 'unrecognized systemd environment file configuration')
            for entry in matches:
                path = Path(os.fsdecode(entry[0]))
                if path.is_symlink():
                    path = scan_link(path, archive, scan)
                if not path.exists():
                    if path.is_relative_to(controller.RELEASES):
                        scan(os.fsencode(archived_target(path, archive)))
                        continue
                    if entry[1] == b'yes':
                        continue
                resolved = path.resolve(strict=True)
                scan(os.fsencode(resolved))
                if not resolved.is_relative_to(controller.RELEASES):
                    receiver.trusted(resolved)
                scan_file(resolved, 1024**2, scan)
    for proc in PROC.iterdir():
        if not proc.name.isdecimal():
            continue
        try:
            for item in ('cmdline', 'maps'):
                scan((proc / item).read_bytes())
            for link in [proc / 'cwd', proc / 'root', proc / 'exe', *(proc / 'fd').iterdir()]:
                try:
                    scan(os.fsencode(os.readlink(link)))
                except FileNotFoundError:
                    if link.name not in ('exe', 'cwd', 'root') or not proc.exists():
                        continue
                    if (proc / 'cmdline').read_bytes():
                        raise
        except FileNotFoundError:
            if proc.exists():
                raise


def raise_error(error):
    raise error


def snapshot(revision, digest):
    path = receiver.SNAPSHOTS / f'{revision}-{digest}.tar.gz'
    receiver.trusted(path)
    require(not path.stat().st_mode & 0o022 and hash_file(path) == digest,
            f'invalid artifact: {revision}')


def manifest(path):
    """Match the historical per-entry format. Never follow shared data links."""
    entries = {}
    todo = [path]
    device = path.stat().st_dev
    while todo:
        item = todo.pop()
        info = item.lstat()
        require(info.st_uid == 0 and info.st_dev == device, f'unsafe tree entry: {item}')
        entry = {'uid': info.st_uid, 'gid': info.st_gid, 'mode': oct(info.st_mode),
                 'mtime_ns': info.st_mtime_ns, 'size': info.st_size, 'inode': info.st_ino}
        if stat.S_ISLNK(info.st_mode):
            entry['link'] = os.readlink(item)
        elif stat.S_ISDIR(info.st_mode):
            todo.extend(item.iterdir())
        else:
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, f'unsafe file: {item}')
            entry['sha256'] = hash_file(item)
        entries[str(item.relative_to(path))] = entry
        require(len(entries) <= 100_001, 'release has too many entries')
    return entries


def archive_index():
    return release_archive.index(controller.RELEASES)


def mark_prepared(revision, digest):
    path = controller.STATE / ('prepared-' + revision + '.json')
    record = {'revision': revision, 'digest': digest}
    if os.path.lexists(path):
        require(tx.checked_record(path) == record, 'conflicting preparation record')
    else:
        tx.write_record(path, record)


def clear_prepared(revision):
    tx.clear_prepared(controller.STATE, revision)


def compatibility(store, state, activation_id, generation):
    path = store.directory / 'database-compatibility.json'
    if not os.path.lexists(path) or not activation_id or not generation:
        return set()
    data = tx.read_record(path)
    if not isinstance(data, dict) or set(data) != {
        'current', 'activation_id', 'database_generation', 'compatible', 'evidence'
    }:
        return set()
    if (state['transaction'] is not None or data['current'] != state['current']
            or data['activation_id'] != activation_id or data['database_generation'] != generation):
        return set()
    require(isinstance(data['evidence'], str) and data['evidence'].strip() and
            isinstance(data['compatible'], list) and all(map(tx.valid_revision, data['compatible'])),
            'invalid database compatibility evidence')
    return set(data['compatible'])


def invalidate_database(store, reason):
    require(reason in ('migration', 'restore', 'schema-change', 'other'), 'invalid database change reason')
    state = store.load()
    require(state['transaction'] is None and state['current'] == controller.current_revision()
            and controller.no_service_jobs(), 'uncertain deployment state')
    store.check_history(state['current'])
    return {'reason': reason, 'database_generation': store.invalidate_database()}


def recover_history(store, *, stopped=False):
    if not os.path.lexists(store.pending_path):
        store.require_idle()
        return {'result': 'idle'}
    pending, state = store.history_transition()
    after = pending['after']
    current = after['current']
    require(controller.current_revision() == current and controller.no_service_jobs()
            and not os.path.lexists(policy.PERMIT_PATH), 'history recovery requires confirmed current service')
    for revision in (current, after['previous']):
        controller.validate_release(revision)
        policy.check_revision(revision)
    if stopped:
        require(controller.service_fully_stopped(controller.service_cgroup()),
                'history recovery requires fully stopped service')
    else:
        require(controller.service_matches_current(current) and controller.health.healthy(),
                'history recovery requires confirmed current service')
    require(controller.current_revision() == current and controller.no_service_jobs()
            and (stopped or controller.service_matches_current(current)), 'history recovery service changed')
    if state != after:
        tx.atomic_write(store.path, tx.encode(after))
    store.reconcile_history()
    return {'result': 'completed', 'current': current, 'service': 'stopped' if stopped else 'healthy',
            'activation_id': pending['updated']['activations'][-1]}


def inspect_site(store):
    state = store.load()
    record = store.history_record()
    history = record['revisions']
    activation_id = record['activations'][-1] if history else None
    generation = record['database_generation']
    if os.path.lexists(store.directory / 'history-evidence.json'):
        evidence, source = read_evidence(store)
    else:
        evidence, source = {'pins': [], 'deployments': [], 'unapproved': []}, None
    approved_data = policy.read_root_file(policy.POLICY_PATH, policy.MAX_POLICY_BYTES, private=True)
    approved = policy.parse_policy(approved_data)
    compatible = compatibility(store, state, activation_id, generation)
    archive = archive_index()
    usage = capacity.measure(controller.ROOT, capacity.ARCHIVE)
    refs = references(archive)
    current = state['current']
    blockers = []
    if state['transaction'] or os.path.lexists(policy.PERMIT_PATH):
        blockers.append('pending deployment or restart')
    if (controller.current_revision() != current or not controller.no_service_jobs()
            or not controller.service_matches_current(current) or not controller.health.healthy()):
        blockers.append('current service or systemd state uncertain')
    if not os.path.lexists(capacity.ARCHIVE):
        blockers.append('archive directory is missing')
    if any((controller.ROOT / 'build-work').iterdir()):
        blockers.append('build work in progress or retained after interruption')
    baseline = evidence['deployments']
    binding = store.directory / 'history-source.json'
    if (not os.path.lexists(binding) or tx.checked_record(binding).get('sha256') != source or
            not baseline or history[:len(baseline)] != baseline or history[-2:] != [state['previous'], current]):
        blockers.append('unconfirmed deployment history')
    recent = list(dict.fromkeys(revision for revision in reversed(history)
                                if revision != current and revision in approved))[:2]
    if len(recent) != 2:
        blockers.append('two approved historical releases required')
    versions = {}
    for path in sorted(controller.RELEASES.iterdir()):
        revision = path.name
        require(tx.valid_revision(revision), f'unknown release path: {path}')
        require(revision not in archive, f'active and archived copies: {revision}')
        reasons = []
        if revision == current:
            reasons.append('current')
        if revision == state['previous']:
            reasons.append('previous')
        if revision in recent:
            reasons.append('recent approved history')
        if revision in refs:
            reasons.append('configuration or process reference')
        if revision in evidence['pins']:
            reasons.append('administrator pin')
        if revision in (state['transaction'] or {}).values():
            reasons.append('deployment transaction')
        prepared = store.directory / ('prepared-' + revision + '.json')
        if os.path.lexists(prepared):
            pin = tx.checked_record(prepared)
            require(pin.get('revision') == revision and policy.DIGEST.fullmatch(pin.get('digest', '')),
                    'invalid preparation record')
            reasons.append('prepared for deployment')
        digest = None
        try:
            digest = controller.validate_release(revision)
            snapshot(revision, digest)
            if os.path.lexists(prepared):
                require(pin['digest'] == digest, 'preparation digest mismatch')
            if revision in approved:
                policy.check_revision(revision)
            elif revision not in evidence['unapproved'] or revision in history:
                reasons.append('unconfirmed approval history')
        except (ValueError, OSError, controller.DeploymentError, receiver.Rejected) as error:
            reasons.append(f'unverified release: {error}')
            digest = None
        if not digest and revision in [current, *recent]:
            blockers.append(f'unverified protected release: {revision}')
        versions[revision] = {
            'location': 'releases', 'bytes': capacity.disk_bytes(path),
            'approved': revision in approved, 'package_sha256': digest,
            'protected': reasons, 'database_compatibility': 'confirmed' if revision in compatible else 'unknown',
            'direct_rollback': bool(digest and revision in approved and revision in compatible
                                    and revision != current and revision in history),
            'restore': 'not archived',
        }
    for revision, record in archive.items():
        versions[revision] = {
            'location': 'archive', 'bytes': record['bytes'], 'approved': revision in approved,
            'package_sha256': record.get('package_sha256'), 'protected': ['archived'],
            'database_compatibility': 'confirmed' if revision in compatible else 'unknown',
            'direct_rollback': False, 'restore': 'verify required',
        }
    for revision in {current, *recent, *refs}:
        if revision not in versions or (revision in {current, *recent, *refs} and revision in archive):
            blockers.append(f'missing required release: {revision}')
    if current not in approved:
        blockers.append('current release is not approved')
    host_shortfall = max(0, capacity.FREE_BYTES + capacity.HOST_RESERVE - usage.free)
    inode_shortfall = max(0, capacity.INODE_RESERVE - usage.inodes)
    if blockers:
        for entry in versions.values():
            entry['direct_rollback'] = False
            entry['protected'].append('site state uncertain')
    return {
        'versions': versions, 'blockers': sorted(blockers), 'history': history,
        'activation_id': activation_id, 'database_generation': generation,
        'policy_sha256': sha(approved_data), 'evidence_sha256': source,
        'capacity': {**vars(usage), 'limit': capacity.RELEASE_BYTES, 'build_reserve': capacity.BUILD_RESERVE,
                     'shortfall': usage.shortfall, 'host_reserve': capacity.HOST_RESERVE + capacity.FREE_BYTES,
                     'inode_reserve': capacity.INODE_RESERVE, 'host_shortfall': host_shortfall,
                     'inode_shortfall': inode_shortfall},
        'archive_advice': 'Review archive growth and backup coverage; no automatic removal' if usage.archive else '',
    }


def manifest_bytes(revision):
    data = tx.encode(manifest(controller.RELEASES / revision))
    require(len(data) <= tx.MAX_RECORD_BYTES, f'manifest exceeds record size limit: {revision}')
    return data


def plan(status):
    usage = status['capacity']
    versions = status['versions']
    candidates = []
    status = {**status, 'blockers': list(status['blockers'])}
    if usage['host_shortfall'] or usage['inode_shortfall']:
        status['blockers'].append('insufficient host bytes or inodes; archiving cannot free either')
    remaining = usage['shortfall']
    eligible = [rev for rev, item in versions.items() if not item['protected']]
    eligible.sort(key=lambda rev: (versions[rev]['approved'],
                                   (controller.RELEASES / rev / '.release-ready').stat().st_mtime_ns, rev))
    for revision in eligible:
        if remaining <= 0 or status['blockers']:
            break
        candidates.append(revision)
        remaining -= versions[revision]['bytes']
    freed = sum(versions[rev]['bytes'] for rev in candidates)
    result = {**status, 'candidates': candidates, 'eligible': eligible,
              'remaining_shortfall': max(0, remaining),
              'projected_available': usage['limit'] - usage['releases'] + freed}
    # Free disk fluctuates with other services. Recheck it under lock, independently of approval.
    identity = {k: v for k, v in result.items() if k != 'capacity'}
    identity['releases'] = usage['releases']
    identity['limit'] = usage['limit']
    identity['build_reserve'] = usage['build_reserve']
    identity['manifests'] = {rev: sha(manifest_bytes(rev)) for rev in candidates}
    result['manifests'] = identity['manifests']
    result['plan_sha256'] = sha(tx.encode(identity))
    return result


def execute(action, argument=None):
    require(os.geteuid() == 0, 'root required')
    lock = receiver.take_lock()
    try:
        store = controller.open_store()
        if action == 'recover-history':
            require(argument in (None, '--stopped'), 'invalid history recovery option')
            return recover_history(store, stopped=argument == '--stopped')
        if action == 'recover':
            require(not os.path.lexists(store.pending_path), 'pending history transaction; run recover-history')
            return recover(store)
        store.require_idle()
        if action == 'invalidate-db':
            return invalidate_database(store, argument)
        if action in ('verify', 'restore'):
            require(tx.valid_revision(argument), 'invalid revision')
            index = archive_index()
            if action == 'restore':
                return restore(store, argument, index)
            require(argument in index, 'revision is not archived')
            return verify(index[argument])
        if action == 'archive':
            return archive(store, argument)
        if action == 'init-history':
            return initialize_history(store, argument)
        if action in ('status', 'plan'):
            status = inspect_site(store)
            return plan(status) if action == 'plan' else status
        raise LifecycleError('unknown operation')
    finally:
        os.close(lock)


def verify(record, *, pending=None):
    path = Path(record['archived'])
    if path.parent.name.startswith('lifecycle-'):
        identifier = path.parent.name.removeprefix('lifecycle-')
        event = pending or tx.checked_record(event_path(controller.open_store(), identifier))
        require(event['operation'] == 'archive' and event['record'] == record and
                event['id'] == identifier and (pending or event['result'] == 'completed'),
                'archive event record mismatch')
        batch = tx.read_record(path.parent / 'archive.json')
        require(batch == {'time': event['started'], 'records': [record],
                          'policy_sha256': event['policy_sha256']}, 'archive policy record mismatch')
        require(event['tree_sha256'] == record['sha256'], 'archive record digest mismatch')

    revision = record['revision']
    listing = path.with_suffix('.json')
    expected = tx.read_record(listing)
    require(record['owner'] == expected['.']['uid'] and record['group'] == expected['.']['gid']
            and record['mode'] == expected['.']['mode'], 'archive ownership or mode mismatch')
    require(hash_file(listing) == record['sha256'] and len(expected) == record['entries']
            and manifest(path) == expected, f'manifest mismatch: {revision}')
    require(capacity.disk_bytes(path) == record['bytes'], f'archive size mismatch: {revision}')
    digest = record.get('package_sha256')
    marker = path / '.release-ready'
    if os.path.lexists(marker):
        actual = controller.validate_tree(path, revision)
        require(digest in (None, actual), 'archive package digest mismatch')
        snapshot(revision, actual)
        digest = actual
    else:
        require(not digest, 'missing release marker')
    return {'revision': revision, 'verified': True, 'package_sha256': digest,
            'restorable': bool(digest), 'entries': len(expected)}


def timestamp():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')  # noqa: UP017 - Python 3.10


def event_path(store, identifier):
    require(re.fullmatch('[0-9a-f]{32}', identifier), 'invalid event identifier')
    return store.directory / ('lifecycle-event-' + identifier + '.json')


def finish(store, pending, result):
    event = {**pending, 'result': result, 'finished': timestamp()}
    path = event_path(store, pending['id'])
    if os.path.lexists(path):
        earlier = tx.checked_record(path)
        require({**event, 'finished': earlier['finished']} == earlier, 'conflicting event record')
    else:
        tx.write_record(path, event)
    (store.directory / PENDING).unlink()
    tx.sync_directory(store.directory)
    return {'result': result, 'revision': pending['record']['revision']}


def recover(store):
    journal = store.directory / PENDING
    if not os.path.lexists(journal):
        return {'result': 'idle'}
    pending = tx.checked_record(journal)
    record = pending['record']
    revision = record['revision']
    require(tx.valid_revision(revision), 'invalid pending revision')
    original = controller.RELEASES / revision
    archived = Path(record['archived'])
    require(record['original'] == str(original) and archived.parent.parent == capacity.ARCHIVE
            and BATCH.fullmatch(archived.parent.name) and archived.name == revision,
            'invalid pending paths')
    require(pending['operation'] in ('archive', 'restore'), 'invalid pending operation')
    require(not os.path.lexists(store.pending_path), 'conflicting deployment history transaction')
    require(tx.read_record(store.path)['transaction'] is None, 'pending deployment transaction')
    require(os.path.lexists(original) != os.path.lexists(archived), 'ambiguous locations; manual review required')
    present = original if os.path.lexists(original) else archived
    receiver.trusted(present, directory=True)
    require(sha(tx.encode(manifest(present))) == pending['tree_sha256'], 'pending tree mismatch')
    moved = (present == archived) == (pending['operation'] == 'archive')
    if pending['operation'] == 'archive' and not moved:
        # Only an unused batch, created by this transaction, may have partial metadata.
        batch = archived.parent
        require(batch.name == 'lifecycle-' + pending['id'], 'invalid pending batch')
        if os.path.lexists(batch):
            release_archive.private_directory(batch)
            allowed = {revision + '.json', 'archive.json'}
            require(all(p.name in allowed or re.fullmatch(r'\.deployment-[a-z0-9_]{8}', p.name)
                        for p in batch.iterdir()), 'unexpected pending batch contents')
            for item in batch.iterdir():
                receiver.trusted(item)
                item.unlink()
            batch.rmdir()
            tx.sync_directory(capacity.ARCHIVE)
    else:
        release_archive.private_directory(archived.parent)
        tx.sync_directory(original.parent)
        tx.sync_directory(archived.parent)
        if present == archived:
            verify(record, pending=pending if pending['operation'] == 'archive' else None)
        else:
            controller.validate_release(revision)
            tx.write_record(archived.with_suffix('.restored.json'), record)
    return finish(store, pending, 'completed' if moved else 'cancelled')


def move(store, operation, record, tree, approval, identifier, plan_digest=None):
    revision = record['revision']
    original = controller.RELEASES / revision
    archived = Path(record['archived'])
    source, destination = (original, archived) if operation == 'archive' else (archived, original)
    require(not os.path.lexists(destination), f'destination conflict: {destination}')
    if operation == 'archive':
        require(not os.path.lexists(archived.parent), 'archive batch path conflict')
    require(len(tx.encode(tree)) <= tx.MAX_RECORD_BYTES, 'manifest exceeds record size limit')
    pending = {'operation': operation, 'id': identifier, 'record': record,
               'tree_sha256': sha(tx.encode(tree)), 'started': timestamp(),
               'approved': approval, 'operator': os.getuid(), 'plan_sha256': plan_digest,
               'policy_sha256': hash_file(policy.POLICY_PATH),
               'reason': 'release capacity' if operation == 'archive' else 'administrator restore',
               'restore': 'restore REVISION; verify original path, capacity and current policy before deployment'}
    tx.write_record(store.directory / PENDING, pending)
    if operation == 'archive':
        batch = archived.parent
        batch.mkdir(mode=0o700)
        tx.sync_directory(batch.parent)
        tx.atomic_write(archived.with_suffix('.json'), tx.encode(tree))
        tx.atomic_write(batch / 'archive.json', tx.encode({
            'time': pending['started'], 'records': [record],
            'policy_sha256': pending['policy_sha256'],
        }))
    builder.rename_noreplace(source, destination)
    return recover(store)


def preflight_batch(store, proposal, digest):
    status = inspect_site(store)
    usage = status['capacity']
    require(not status['blockers'], ' / '.join(status['blockers']))
    require(not usage['host_shortfall'] and not usage['inode_shortfall'], 'insufficient host resources')
    keys = ('history', 'policy_sha256', 'evidence_sha256', 'activation_id', 'database_generation')
    require(all(status[k] == proposal[k] for k in keys)
            and usage['limit'] == proposal['capacity']['limit'], 'changed history or policy; run plan again')
    index = archive_index()
    remaining = usage['shortfall']
    destinations = {}
    metadata_bytes = 0
    for revision in proposal['candidates']:
        entry = status['versions'][revision]
        if entry['location'] == 'archive':
            record = index[revision]
            batch = Path(record['archived']).parent
            event = tx.checked_record(event_path(store, batch.name.removeprefix('lifecycle-')))
            require(event['plan_sha256'] == digest and record['sha256'] == proposal['manifests'][revision],
                    'archive belongs to another plan')
            verify(record)
            continue
        require(not entry['protected'] and entry == proposal['versions'][revision],
                'changed protection or release; run plan again')
        require(remaining > 0, 'no remaining capacity gap; run plan again')
        remaining -= entry['bytes']
        data = manifest_bytes(revision)
        require(sha(data) == proposal['manifests'][revision], 'changed tree; run plan again')
        identifier = uuid.uuid4().hex
        batch = capacity.ARCHIVE / ('lifecycle-' + identifier)
        require(not os.path.lexists(batch) and not os.path.lexists(event_path(store, identifier))
                and identifier not in destinations.values(), 'archive batch path conflict')
        destinations[revision] = identifier
        metadata_bytes += len(data) + 64 * 1024
    require(remaining <= 0, 'insufficient eligible releases; preserve rollback protection')
    capacity.measure(controller.ROOT, capacity.ARCHIVE).require_space(
        reserve=capacity.HOST_RESERVE + metadata_bytes + len(tx.encode(proposal)),
        inodes=capacity.INODE_RESERVE + 5 * len(destinations) + 2)
    return destinations


def archive(store, digest):
    require(isinstance(digest, str) and policy.DIGEST.fullmatch(digest), 'invalid plan digest')
    receipt = store.directory / ('archive-plan-' + digest + '.json')
    if os.path.lexists(receipt):
        result = tx.checked_record(receipt)
        index = archive_index()
        for rev in result['archived']:
            require(rev in index, 'archived version has since been restored; run plan again')
            batch = Path(index[rev]['archived']).parent
            event = tx.checked_record(event_path(store, batch.name.removeprefix('lifecycle-')))
            require(event['plan_sha256'] == digest, 'archive belongs to another plan')
            verify(index[rev])
        return result
    progress = store.directory / ('archive-approval-' + digest + '.json')
    if os.path.lexists(progress):
        proposal = tx.checked_record(progress)
    else:
        proposal = plan(inspect_site(store))
    require(not proposal['blockers'], ' / '.join(proposal['blockers']))
    require(proposal['plan_sha256'] == digest, 'stale plan; run plan again')
    require(not proposal['remaining_shortfall'], 'insufficient eligible releases; preserve rollback protection')
    require(proposal['candidates'], 'no archive needed')
    release_archive.private_directory(capacity.ARCHIVE)
    destinations = preflight_batch(store, proposal, digest)
    if not os.path.lexists(progress):
        tx.write_record(progress, proposal)
    for revision, identifier in destinations.items():
        status = inspect_site(store)
        entry = status['versions'][revision]
        require(not status['blockers'] and not entry['protected'] and
                entry == proposal['versions'][revision] and
                status['policy_sha256'] == proposal['policy_sha256'] and
                status['history'] == proposal['history'] and
                status['activation_id'] == proposal['activation_id'] and
                status['database_generation'] == proposal['database_generation'] and
                status['evidence_sha256'] == proposal['evidence_sha256'] and
                status['capacity']['limit'] == proposal['capacity']['limit'] and
                not status['capacity']['host_shortfall'] and not status['capacity']['inode_shortfall'],
                'changed protection or policy; run plan again')
        require(status['capacity']['shortfall'] > 0, 'no remaining capacity gap; run plan again')
        original = controller.RELEASES / revision
        tree = manifest(original)
        require(sha(tx.encode(tree)) == proposal['manifests'][revision], 'changed tree; run plan again')
        archived = capacity.ARCHIVE / ('lifecycle-' + identifier) / revision
        record = {'revision': revision, 'original': str(original), 'archived': str(archived),
                  'package_sha256': entry['package_sha256'], 'bytes': entry['bytes'],
                  'owner': 0, 'group': original.stat().st_gid, 'mode': tree['.']['mode'],
                  'entries': len(tree), 'sha256': sha(tx.encode(tree))}
        move(store, 'archive', record, tree, entry['approved'], identifier, digest)
    result = {'archived': proposal['candidates'], 'plan_sha256': digest}
    tx.write_record(receipt, result)
    progress.unlink()
    tx.sync_directory(store.directory)
    return result


def restore(store, revision, index):
    original = controller.RELEASES / revision
    if revision not in index:
        for path in store.directory.glob('lifecycle-event-*.json'):
            event = tx.checked_record(path)
            if (event['operation'] == 'restore' and event['result'] == 'completed'
                    and event['record']['revision'] == revision and original.is_dir()
                    and sha(tx.encode(manifest(original))) == event['tree_sha256']):
                return {'restored': revision}
        raise LifecycleError('revision is not archived')
    require(not os.path.lexists(original), 'restore destination conflict')
    status = inspect_site(store)
    # Other verified archived references can be restored individually in either order.
    restorable = {f'missing required release: {rev}' for rev in index}
    blockers = [reason for reason in status['blockers'] if reason not in restorable]
    require(not blockers, ' / '.join(blockers))
    record = index[revision]
    result = verify(record)
    require(result['restorable'], 'missing trusted release marker or package')
    approved = status['versions'][revision]['approved']
    if approved:
        policy.require_approved(policy.read_root_file(policy.POLICY_PATH, policy.MAX_POLICY_BYTES,
                                                       private=True), revision, result['package_sha256'])
    capacity.measure(controller.ROOT, capacity.ARCHIVE).require_restore(record['bytes'])
    tree = manifest(Path(record['archived']))
    move(store, 'restore', record, tree, approved, uuid.uuid4().hex)
    return {'restored': revision}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subcommands = parser.add_subparsers(dest='operation', required=True)
    for operation in ('status', 'plan', 'recover'):
        subcommands.add_parser(operation)
    subcommands.add_parser('recover-history').add_argument('--stopped', action='store_const',
                                                          dest='argument', const='--stopped')
    for operation in ('init-history', 'archive', 'verify', 'restore', 'invalidate-db'):
        subcommands.add_parser(operation).add_argument('argument')
    args = parser.parse_args()
    try:
        result = execute(args.operation, getattr(args, 'argument', None))
        print(json.dumps(result, indent=2, sort_keys=True))
    except (ValueError, KeyError, TypeError, OSError, RuntimeError, receiver.Rejected,
            subprocess.SubprocessError, IndexError) as error:
        print(f'ERROR: {error}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
