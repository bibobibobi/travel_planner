"""Shared, read-only archive index used by the receiver, builder and lifecycle CLI."""
import os
import re
import stat

import deployment_transaction as tx
import receive_artifact as receiver
import release_capacity as capacity

BATCH = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}')


def require(condition, message):
    if not condition:
        raise ValueError(message)


def private_directory(path):
    receiver.trusted(path, directory=True)
    require(stat.S_IMODE(path.stat().st_mode) == 0o700, f'not root-private: {path}')


def index(releases):
    """Validate batch identities, including metadata retained after restore."""
    base = capacity.ARCHIVE
    state = releases.parent / 'deployment-state'
    events = list(state.glob('lifecycle-event-*.json'))
    if not os.path.lexists(base):
        require(not events and not os.path.lexists(state / 'history-source.json'), 'missing archive root')
        return {}
    private_directory(base)
    result = {}
    for batch in sorted(base.iterdir()):
        require(BATCH.fullmatch(batch.name), f'invalid archive batch: {batch.name}')
        private_directory(batch)
        data = tx.read_record(batch / 'archive.json')
        require(isinstance(data, dict) and isinstance(data.get('records'), list)
                and data['records'], f'invalid batch: {batch}')
        expected = {'archive.json'}
        for record in data['records']:
            revision = record['revision']
            require(tx.valid_revision(revision), 'invalid archived revision')
            path = batch / revision
            require(record['original'] == str(releases / revision)
                    and record['archived'] == str(path), 'archive path mismatch')
            expected.add(revision + '.json')
            if os.path.lexists(path):
                receiver.trusted(path, directory=True)
                require(revision not in result, f'duplicate archived revision: {revision}')
                expected.add(revision)
                result[revision] = record
            else:
                restored = batch / (revision + '.restored.json')
                require(tx.checked_record(restored) == record, f'missing archived tree: {revision}')
                expected.add(restored.name)
        require({p.name for p in batch.iterdir()} == expected, f'unknown archive entry: {batch}')
    for event_path in events:
        event = tx.checked_record(event_path)
        if event['operation'] == 'archive' and event['result'] == 'completed':
            record = event['record']
            path = base / ('lifecycle-' + event['id']) / record['revision']
            require(record['archived'] == str(path) and os.path.lexists(path.parent / 'archive.json'),
                    'missing archive batch or invalid event')
    return result
