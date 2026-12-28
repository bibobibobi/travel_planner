import threading

import pytest
from test_auth_sessions import login

from app import User, db, emit_trip_update, socketio


@pytest.fixture
def test_database_uri(tmp_path):
    # In-memory SQLite shares one connection across threads. A worker's teardown
    # can roll back logout's transaction. Give each thread its own connection.
    return f"sqlite:///{tmp_path / 'socket-race.db'}"


def start_thread(fn):
    errors = []
    def run():
        try:
            fn()
        except Exception as error:  # noqa: BLE001 -- propagate worker failures to the test thread
            errors.append(error)
    thread = threading.Thread(target=run)
    thread.start()
    return thread, errors


def finish(thread, errors):
    thread.join(5)
    assert not thread.is_alive()
    assert not errors


def test_handshake_blocked_until_after_logout(app, client, monkeypatch):
    headers, response = login(client)
    access = response.json['access_token']
    entered, release = threading.Event(), threading.Event()
    original = db.session.get
    def blocked(model, *args, **kwargs):
        if model is User and threading.current_thread() is not threading.main_thread():
            entered.set()
            assert release.wait(5)
        return original(model, *args, **kwargs)
    monkeypatch.setattr(db.session, 'get', blocked)
    result = {}
    thread, errors = start_thread(lambda: result.update(sock=socketio.test_client(app, auth={'token': access})))
    assert entered.wait(5)
    assert client.post('/api/auth/logout', headers=headers).status_code == 200
    release.set()
    finish(thread, errors)
    assert not result['sock'].is_connected()
    assert not app.extensions['socket_auth_registry']['sids']


@pytest.mark.parametrize('operation', ['join', 'broadcast'])
def test_room_or_broadcast_finishes_before_logout(app, client, monkeypatch, operation):
    headers, response = login(client)
    access = response.json['access_token']
    trip = client.post('/api/trips', headers={'Authorization': 'Bearer ' + access}, json={
        'title': 'test', 'start_date': '2026-01-01', 'end_date': '2026-01-02'}).json['id']
    sock = socketio.test_client(app, auth={'token': access})
    if operation == 'broadcast':
        assert sock.emit('join_trip', {'trip_id': trip}, callback=True)['ok']
    entered, release = threading.Event(), threading.Event()
    attempting = threading.Event()
    registry = app.extensions['socket_auth_registry']
    original_lock = registry['lock']
    class ObservedLock:
        def __enter__(self):
            if threading.current_thread().name == 'logout-race':
                attempting.set()
            return original_lock.__enter__()
        def __exit__(self, *args):
            return original_lock.__exit__(*args)
    registry['lock'] = ObservedLock()
    import app as app_module
    original = app_module.has_trip_access
    def blocked(*args, **kwargs):
        entered.set()
        assert release.wait(5)
        return original(*args, **kwargs)
    monkeypatch.setattr(app_module, 'has_trip_access', blocked)
    def operate():
        if operation == 'join':
            sock.emit('join_trip', {'trip_id': trip}, callback=True)
        else:
            with app.app_context():
                emit_trip_update('itinerary_updated', {'action': 'test'}, trip)
    worker, worker_errors = start_thread(operate)
    assert entered.wait(5)
    def logout():
        threading.current_thread().name = 'logout-race'
        assert client.post('/api/auth/logout', headers=headers).status_code == 200
    logout_thread, logout_errors = start_thread(logout)
    assert attempting.wait(5)
    release.set()
    finish(worker, worker_errors)
    finish(logout_thread, logout_errors)
    assert not sock.is_connected()
    assert not app.extensions['socket_auth_registry']['sids']
    with app.app_context():
        db.session.expire_all()
        emit_trip_update('itinerary_updated', {'action': 'after logout'}, trip)


def test_replayed_refresh_disconnects_subscribed_socket(app, client):
    headers, response = login(client)
    access = response.json['access_token']
    trip = client.post('/api/trips', headers={'Authorization': 'Bearer ' + access}, json={
        'title': 'test', 'start_date': '2026-01-01', 'end_date': '2026-01-02'}).json['id']
    sock = socketio.test_client(app, auth={'token': access})
    assert sock.emit('join_trip', {'trip_id': trip}, callback=True)['ok']
    old = client.get_cookie('refresh_token', path='/api/auth/').value
    assert client.post('/api/auth/refresh', headers=headers).status_code == 200
    client.set_cookie('refresh_token', old, path='/api/auth/')
    assert client.post('/api/auth/refresh', headers=headers).status_code == 401
    assert not sock.is_connected()
    with app.app_context():
        emit_trip_update('itinerary_updated', {'action': 'after replay'}, trip)
    assert not app.extensions['socket_auth_registry']['sids']
