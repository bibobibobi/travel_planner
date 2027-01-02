"""Durable deployment transaction state machine; no privileged CLI is exposed.

The caller must hold the lifecycle lock, validate releases, and implement the
fixed-service switch, restart, and health-check operations. This module does
not itself establish the trustworthiness of paths or service callbacks.
"""
import hashlib
import json
import os
import re
import stat
import tempfile
import uuid
from itertools import pairwise
from pathlib import Path

MAX_RECORD_BYTES = 16 * 1024**2
LIFECYCLE_PENDING = 'lifecycle-pending.json'
HISTORY_PENDING = 'history-pending.json'
IDENTIFIER = re.compile(r'[0-9a-f]{32}\Z')
SHA = re.compile(r'[0-9a-f]{40}\Z')


class TransactionError(RuntimeError):
    pass


def valid_id(value):
    return isinstance(value, str) and IDENTIFIER.fullmatch(value) is not None


def valid_revision(value):
    return isinstance(value, str) and SHA.fullmatch(value) is not None


def validate_state(state):
    if not isinstance(state, dict) or set(state) != {'current', 'previous', 'transaction'}:
        raise TransactionError('invalid transaction state')
    if not valid_revision(state['current']):
        raise TransactionError('invalid current revision')
    if state['previous'] is not None and not valid_revision(state['previous']):
        raise TransactionError('invalid previous revision')
    tx = state['transaction']
    if tx is not None and (not isinstance(tx, dict) or
                           set(tx) not in ({'old', 'new'}, {'old', 'new', 'restart_uncertain'},
                                           {'old', 'new', 'forward'}, {'old', 'new', 'forward', 'restart_uncertain'}) or
                           not valid_revision(tx['old']) or not valid_revision(tx['new']) or
                           ('restart_uncertain' in tx and not isinstance(tx['restart_uncertain'], bool)) or
                           ('forward' in tx and not valid_revision(tx['forward'])) or
                           tx['old'] != state['current'] or tx['new'] == tx['old']):
        raise TransactionError('invalid pending transaction')
    return state


def unique_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise TransactionError('duplicate record key')
        result[key] = value
    return result


def read_record(path):
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > MAX_RECORD_BYTES
            or (os.name == 'posix' and (info.st_uid != os.geteuid() or info.st_mode & 0o077))):
        raise TransactionError(f'unsafe record: {path.name}')
    with path.open('rb') as stream:
        return json.load(stream, object_pairs_hook=unique_keys)


def sync_directory(path):
    if os.name != 'posix':
        return
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic_write(path, data):
    if len(data) > MAX_RECORD_BYTES:
        raise TransactionError(f'record too large: {path.name}')
    descriptor, name = tempfile.mkstemp(prefix='.deployment-', dir=path.parent)
    try:
        with os.fdopen(descriptor, 'wb') as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
        sync_directory(path.parent)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def encode(data):
    return (json.dumps(data, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')


def checked_record(path):
    record = read_record(path)
    if not isinstance(record, dict) or set(record) != {'data', 'sha256'}:
        raise TransactionError(f'invalid record: {path.name}')
    if hashlib.sha256(encode(record['data'])).hexdigest() != record['sha256']:
        raise TransactionError(f'record checksum mismatch: {path.name}')
    return record['data']


def write_record(path, data):
    atomic_write(path, encode({'data': data, 'sha256': hashlib.sha256(encode(data)).hexdigest()}))


def clear_prepared(directory, revision):
    prepared = directory / ('prepared-' + revision + '.json')
    if os.path.lexists(prepared):
        checked_record(prepared)
        prepared.unlink()
        sync_directory(directory)


def validate_history(raw):
    if not isinstance(raw, dict) or set(raw) != {'revisions', 'activations', 'database_generation'}:
        raise TransactionError('invalid release history')
    revisions, ids = raw['revisions'], raw['activations']
    if (not isinstance(revisions, list) or not all(valid_revision(rev) for rev in revisions)
            or any(a == b for a, b in pairwise(revisions)) or not isinstance(ids, list)
            or len(ids) != len(revisions) or not all(v is None or valid_id(v) for v in ids)
            or len({v for v in ids if v}) != sum(bool(v) for v in ids)
            or (raw['database_generation'] is not None and not valid_id(raw['database_generation']))
            or (any(ids) and (not ids[-1] or not raw['database_generation']))):
        raise TransactionError('invalid release history')
    return raw


class StateStore:
    """Write one root-protected state file with atomic replacement and fsync."""

    def __init__(self, directory):
        self.directory = Path(directory)
        self.path = self.directory / 'deployment-state.json'
        self.history_path = self.directory / 'release-history.json'
        self.pending_path = self.directory / HISTORY_PENDING

    def require_idle(self):
        if os.path.lexists(self.directory / LIFECYCLE_PENDING):
            raise TransactionError('pending archive transaction; run lifecycle recover')
        if os.path.lexists(self.pending_path):
            raise TransactionError('pending history transaction; run lifecycle recover-history')

    def load(self):
        self.require_idle()
        return validate_state(read_record(self.path))

    def history(self):
        return self.history_record()['revisions']

    def history_record(self):
        self.require_idle()
        return self._history_record()

    def _history_record(self):
        raw = checked_record(self.history_path) if os.path.lexists(self.history_path) else []
        if isinstance(raw, list):
            # Legacy history proves order but contains no activation identity.
            raw = {'revisions': raw, 'activations': [None] * len(raw), 'database_generation': None}
        return validate_history(raw)

    def initialize_history(self, revisions):
        record = self.history_record()
        existing = record['revisions']
        if existing and revisions[-len(existing):] != existing:
            raise TransactionError('conflicting deployment history')
        ids = [None] * (len(revisions) - len(existing)) + record['activations']
        if not ids[-1]:
            ids[-1] = uuid.uuid4().hex
        write_record(self.history_path, {'revisions': revisions, 'activations': ids,
                                         'database_generation': record['database_generation'] or uuid.uuid4().hex})

    def invalidate_database(self):
        record = self.history_record()
        if record['revisions']:
            record['database_generation'] = uuid.uuid4().hex
            write_record(self.history_path, record)
        return record['database_generation']

    def history_transition(self):
        if os.path.lexists(self.directory / LIFECYCLE_PENDING):
            raise TransactionError('conflicting archive transaction')
        pending = checked_record(self.pending_path)
        if not isinstance(pending, dict) or set(pending) != {'before', 'after', 'prior', 'updated'}:
            raise TransactionError('invalid pending history record')
        before = validate_state(pending['before'])
        after = validate_state(pending['after'])
        prior = validate_history(pending['prior'])
        updated = validate_history(pending['updated'])
        old = before['current']
        new = after['current']
        if (not before['transaction'] or before['transaction'].get('restart_uncertain', False)
                or after['transaction'] is not None or after['previous'] != old
                or (len(prior['revisions']) >= 2 and prior['revisions'][-2] != before['previous'])
                or new != before['transaction'].get('forward', before['transaction']['new'])
                or prior['revisions'][-1:] not in ([], [old])
                or updated['revisions'] != (prior['revisions'] or [old]) + [new]
                or updated['activations'][:-1] != (prior['activations'] or [None])
                or not valid_id(updated['activations'][-1])
                or updated['activations'][-1] in prior['activations']
                or not valid_id(updated['database_generation'])
                or updated['database_generation'] == prior['database_generation']):
            raise TransactionError('invalid history transition')
        state = validate_state(read_record(self.path))
        history = self._history_record()
        if state not in (before, after) or history not in (prior, updated) or (state == before and history != prior):
            raise TransactionError('ambiguous history transition')
        return pending, state

    def reconcile_history(self):
        if not os.path.lexists(self.pending_path):
            return
        pending, state = self.history_transition()
        if state != pending['after']:
            raise TransactionError('history state not committed; verify service before recovery')
        if self._history_record() != pending['updated']:
            write_record(self.history_path, pending['updated'])
        clear_prepared(self.directory, state['current'])
        self.pending_path.unlink()
        sync_directory(self.directory)

    def check_history(self, current):
        history = self.history()
        if history and history[-1] != current:
            raise TransactionError('deployment history does not match current state')

    def save(self, state):
        self.require_idle()
        validate_state(state)
        before = None
        if os.path.lexists(self.path):
            before = self.load()
            if before['current'] != state['current']:
                transaction = before['transaction']
                if (not transaction or state['transaction'] is not None or
                        state['current'] != transaction.get('forward', transaction['new'])):
                    raise TransactionError('invalid deployment transition')
                prior = self.history_record()
                history = prior['revisions'] or [before['current']]
                if (history[-1] != before['current'] or state['previous'] != before['current']
                        or (len(history) >= 2 and history[-2] != before['previous'])
                        or transaction.get('restart_uncertain', False)):
                    raise TransactionError('deployment history does not match current state')
                updated = {'revisions': history + [state['current']],
                           'activations': (prior['activations'] or [None]) + [uuid.uuid4().hex],
                           'database_generation': uuid.uuid4().hex}
                write_record(self.pending_path, {'before': before, 'after': state,
                                                 'prior': prior, 'updated': updated})
        atomic_write(self.path, encode(state))
        self.reconcile_history()


def authorize_or_stop(revision, authorize, stop):
    try:
        authorize(revision)
    except (ValueError, OSError) as error:
        stop()
        raise TransactionError('release not approved; service stopped; transaction preserved') from error


def recover(store, switch, restart_and_check, *, authorize, stop):
    state = store.load()
    tx = state['transaction']
    if tx is None:
        return False
    if tx.get('restart_uncertain', False):
        raise TransactionError('restart job status uncertain; pending transaction preserved')
    authorize_or_stop(tx['old'], authorize, stop)
    try:
        switch(tx['old'])
    except OSError as error:
        raise TransactionError('rollback switch failed; pending transaction preserved') from error
    if not restart_and_check():
        raise TransactionError('rollback health check failed; pending transaction preserved')
    store.save({'current': tx['old'], 'previous': state['previous'], 'transaction': None})
    return True


def deploy(store, revision, switch, restart_and_check, *, authorize, stop):
    state = store.load()
    if state['transaction'] is not None:
        raise TransactionError('pending transaction requires recovery')
    if not valid_revision(revision) or revision == state['current']:
        raise TransactionError('invalid target revision')
    store.check_history(state['current'])
    authorize_or_stop(revision, authorize, stop)
    old = state['current']
    state['transaction'] = {'old': old, 'new': revision}
    store.save(state)  # durable before touching current
    try:
        switch(revision)
        if not restart_and_check():
            raise TransactionError('new release failed health checks')
    except (TransactionError, OSError):
        if recover(store, switch, restart_and_check, authorize=authorize, stop=stop):
            raise TransactionError('deployment failed; rollback succeeded') from None
        raise
    store.save({'current': revision, 'previous': old, 'transaction': None})


def forward(store, revision, switch, restart_and_check, *, authorize, stop):
    """Persist a new approved repair target before switching; keep pending on failure."""
    state = store.load()
    pending = state['transaction']
    if pending is None or pending.get('restart_uncertain', False):
        raise TransactionError('pending transaction must be known and certain')
    if not valid_revision(revision) or revision == pending['old']:
        raise TransactionError('invalid forward target')
    store.check_history(state['current'])
    authorize_or_stop(revision, authorize, stop)
    pending['forward'] = revision
    store.save(state)
    try:
        switch(revision)
        if not restart_and_check():
            stop()
            raise TransactionError('forward health check failed; transaction preserved')
    except OSError as error:
        stop()
        raise TransactionError('forward switch failed; transaction preserved') from error
    store.save({'current': revision, 'previous': pending['old'], 'transaction': None})
