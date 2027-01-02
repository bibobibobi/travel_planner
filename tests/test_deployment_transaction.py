import pytest

from deploy.server import deployment_transaction as tx

OLD = 'a' * 40
NEW = 'b' * 40


def deploy(store, revision, switch, restart):
    return tx.deploy(store, revision, switch, restart, authorize=lambda _revision: None, stop=lambda: None)


def recover(store, switch, restart):
    return tx.recover(store, switch, restart, authorize=lambda _revision: None, stop=lambda: None)


@pytest.fixture
def store(tmp_path):
    result = tx.StateStore(tmp_path)
    result.save({'current': OLD, 'previous': None, 'transaction': None})
    return result


def test_success_records_new_and_previous(store):
    switched = []
    deploy(store, NEW, switched.append, lambda: True)
    assert switched == [NEW]
    assert store.load() == {'current': NEW, 'previous': OLD, 'transaction': None}


def test_health_failure_restores_previous_and_fails(store):
    switched = []
    checks = iter([False, True])
    with pytest.raises(tx.TransactionError, match='rollback succeeded'):
        deploy(store, NEW, switched.append, lambda: next(checks))
    assert switched == [NEW, OLD]
    assert store.load()['transaction'] is None
    assert store.load()['current'] == OLD


def test_failed_rollback_retains_pending_for_recovery(store):
    switched = []
    with pytest.raises(tx.TransactionError, match='rollback health check failed'):
        deploy(store, NEW, switched.append, lambda: False)
    assert switched == [NEW, OLD]
    assert store.load()['transaction'] == {'old': OLD, 'new': NEW}
    assert recover(store, switched.append, lambda: True)
    assert store.load()['transaction'] is None


def test_rollback_switch_failure_is_explicit_and_preserves_transaction(store):
    def switch(revision):
        if revision == OLD:
            raise OSError('simulated')
    with pytest.raises(tx.TransactionError, match='rollback switch failed'):
        deploy(store, NEW, switch, lambda: False)
    assert store.load()['transaction'] == {'old': OLD, 'new': NEW}


def test_uncertain_restart_prevents_recovery_switch(store):
    state = store.load()
    state['transaction'] = {'old': OLD, 'new': NEW, 'restart_uncertain': True}
    store.save(state)
    switched = []
    with pytest.raises(tx.TransactionError, match='restart job status uncertain'):
        recover(store, switched.append, lambda: True)
    assert not switched
    assert store.load()['transaction']['restart_uncertain'] is True


def test_invalid_uncertainty_marker_is_rejected(store):
    state = store.load()
    state['transaction'] = {'old': OLD, 'new': NEW, 'restart_uncertain': 'false'}
    with pytest.raises(tx.TransactionError, match='invalid pending'):
        store.save(state)


def test_interruption_before_switch_requires_recovery(store):
    def interrupted(revision):
        raise KeyboardInterrupt
    with pytest.raises(KeyboardInterrupt):
        deploy(store, NEW, interrupted, lambda: True)
    assert store.load()['transaction'] == {'old': OLD, 'new': NEW}
    switched = []
    assert recover(store, switched.append, lambda: True)
    assert switched == [OLD]


def test_interruption_after_switch_recovers_old(store):
    switched = []
    def interrupted(revision):
        switched.append(revision)
        raise KeyboardInterrupt
    with pytest.raises(KeyboardInterrupt):
        deploy(store, NEW, interrupted, lambda: True)
    assert store.load()['transaction'] == {'old': OLD, 'new': NEW}
    assert recover(store, switched.append, lambda: True)
    assert switched == [NEW, OLD]


def test_malformed_state_is_rejected(store):
    store.path.write_text('{"current":"../bad"}', encoding='ascii')
    with pytest.raises(tx.TransactionError):
        store.load()


def test_unapproved_rollback_stops_and_preserves_pending(store):
    switched, stopped = [], []
    def authorize(revision):
        if revision == OLD:
            raise ValueError('not approved')
    with pytest.raises(tx.TransactionError, match='service stopped'):
        tx.deploy(store, NEW, switched.append, lambda: False, authorize=authorize, stop=lambda: stopped.append(True))
    assert switched == [NEW]
    assert stopped == [True]
    assert store.load()['transaction'] == {'old': OLD, 'new': NEW}


def test_safe_rollback_remains_available(store):
    switched = []
    results = iter([False, True])
    with pytest.raises(tx.TransactionError, match='rollback succeeded'):
        tx.deploy(store, NEW, switched.append, lambda: next(results), authorize=lambda _: None, stop=lambda: pytest.fail('must not stop'))
    assert switched == [NEW, OLD]
    assert store.load()['transaction'] is None


def test_forward_repair_records_pending_before_switch_and_clears_only_after_health(store):
    state = store.load()
    state['transaction'] = {'old': OLD, 'new': NEW}
    store.save(state)
    repair = 'c' * 40
    def switch(revision):
        assert revision == repair
        assert store.load()['transaction']['forward'] == repair
    tx.forward(store, repair, switch, lambda: True, authorize=lambda _: None, stop=lambda: None)
    assert store.load() == {'current': repair, 'previous': OLD, 'transaction': None}


def test_failed_forward_retains_pending_and_stops(store):
    state = store.load()
    state['transaction'] = {'old': OLD, 'new': NEW}
    store.save(state)
    stopped = []
    with pytest.raises(tx.TransactionError, match='forward health check failed'):
        tx.forward(store, 'c' * 40, lambda _: None, lambda: False, authorize=lambda _: None, stop=lambda: stopped.append(True))
    assert stopped == [True]
    assert store.load()['transaction']['forward'] == 'c' * 40


def test_interruption_then_denied_recovery_keeps_pending(store):
    def interrupt(_revision):
        raise KeyboardInterrupt
    with pytest.raises(KeyboardInterrupt):
        tx.deploy(store, NEW, interrupt, lambda: True, authorize=lambda _: None, stop=lambda: None)
    stopped = []
    with pytest.raises(tx.TransactionError, match='transaction preserved'):
        tx.recover(store, lambda _: pytest.fail('unsafe switch'), lambda: True,
                   authorize=lambda _: (_ for _ in ()).throw(ValueError('policy unavailable')),
                   stop=lambda: stopped.append(True))
    assert stopped == [True]
    assert store.load()['transaction'] == {'old': OLD, 'new': NEW}

def test_history_tracks_distinct_successful_activations_only(store):
    third = 'c' * 40
    deploy(store, NEW, lambda _: None, lambda: True)
    deploy(store, third, lambda _: None, lambda: True)
    checks = iter([False, True])
    with pytest.raises(tx.TransactionError, match='rollback succeeded'):
        deploy(store, 'd' * 40, lambda _: None, lambda: next(checks))
    assert store.history() == [OLD, NEW, third]
    deploy(store, NEW, lambda _: None, lambda: True)
    assert store.history() == [OLD, NEW, third, NEW]
    with pytest.raises(tx.TransactionError, match='invalid target'):
        deploy(store, NEW, lambda _: None, lambda: True)
    assert store.history() == [OLD, NEW, third, NEW]


def test_history_interrupted_after_state_commit_is_recoverable(store, monkeypatch):
    original = tx.atomic_write

    def interrupt(path, data):
        if path.name == 'release-history.json':
            raise OSError('simulated power loss')
        original(path, data)

    monkeypatch.setattr(tx, 'atomic_write', interrupt)
    with pytest.raises(OSError, match='power loss'):
        deploy(store, NEW, lambda _: None, lambda: True)
    with pytest.raises(tx.TransactionError, match='pending history'):
        store.load()
    assert tx.read_record(store.path)['current'] == NEW
    monkeypatch.setattr(tx, 'atomic_write', original)
    store.reconcile_history()
    assert store.history() == [OLD, NEW]
    store.reconcile_history()
    assert store.history() == [OLD, NEW]
