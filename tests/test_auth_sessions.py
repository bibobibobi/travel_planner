
import time
from datetime import timedelta
from types import SimpleNamespace

from conftest import TEST_ORIGIN
from flask_jwt_extended import create_access_token, decode_token
from sqlalchemy.exc import OperationalError

from app import AuthSession, RefreshToken, cleanup_auth_sessions, db, socketio
from scripts.migrate_auth import sessions, tokens


def csrf(client):
    response = client.get('/api/auth/csrf', headers={'Origin': TEST_ORIGIN})
    assert response.status_code == 200
    return {'Origin': TEST_ORIGIN, 'X-CSRF-Token': response.json['csrf_token']}


def login(client):
    client.post('/api/register', json={'email': 'session@example.invalid', 'password': 'secret',
                                       'invite_code': 'test-invite-code'})
    headers = csrf(client)
    response = client.post('/api/login', headers=headers,
                           json={'email': 'session@example.invalid', 'password': 'secret'})
    assert response.status_code == 200
    return headers, response


def test_login_rotation_replay_and_logout(client, app):
    headers, response = login(client)
    access = response.json['access_token']
    old = client.get_cookie('refresh_token', path='/api/auth/').value
    with app.app_context():
        claims = decode_token(access)
        session = db.session.get(AuthSession, claims['sid'])
        assert claims['exp'] - claims['iat'] == 1200
        assert session.expires_at - session.created_at == 14 * 86400
        assert db.session.get(RefreshToken, old) is None
    rotated = client.post('/api/auth/refresh', headers=headers)
    assert rotated.status_code == 200
    new = client.get_cookie('refresh_token', path='/api/auth/').value
    assert new != old
    client.set_cookie('refresh_token', old, path='/api/auth/')
    assert client.post('/api/auth/refresh', headers=headers).status_code == 401
    assert client.get('/api/trips', headers={'Authorization': f'Bearer {access}'}).status_code == 401
    client.set_cookie('refresh_token', new, path='/api/auth/')
    assert client.post('/api/auth/refresh', headers=headers).status_code == 401
    assert client.post('/api/auth/logout', headers=headers).status_code == 200
    assert client.get_cookie('refresh_token', path='/api/auth/') is None


def test_origin_csrf_and_cookie_attributes(client):
    assert client.get('/api/auth/csrf', headers={'Origin': 'http://evil.invalid'}).status_code == 403
    assert client.post('/api/auth/csrf', headers={'Origin': 'http://evil.invalid'}).status_code == 403
    assert client.post('/api/auth/csrf').status_code == 403
    assert client.post('/api/auth/csrf', headers={'Origin': TEST_ORIGIN}).status_code == 200
    assert client.post('/api/login', headers={'Origin': TEST_ORIGIN}, json={}).status_code == 403
    headers, response = login(client)
    cookie = response.headers.getlist('Set-Cookie')[0]
    assert 'HttpOnly' in cookie and 'SameSite=Lax' in cookie and 'Path=/api/auth/' in cookie
    assert client.post('/api/auth/refresh', headers={'Origin': TEST_ORIGIN}).status_code == 403
    assert client.post('/api/auth/logout', headers={**headers, 'Origin': 'http://evil.invalid'}).status_code == 403


def test_logout_revokes_existing_access(client):
    headers, response = login(client)
    access = {'Authorization': 'Bearer ' + response.json['access_token']}
    assert client.get('/api/trips', headers=access).status_code == 200
    assert client.post('/api/auth/logout', headers=headers).status_code == 200
    assert client.get('/api/trips', headers=access).status_code == 401


def test_database_failure_is_retryable(client, monkeypatch):
    _, response = login(client)
    access = {'Authorization': 'Bearer ' + response.json['access_token']}
    monkeypatch.setattr(db.session, 'get', lambda *_args, **_kwargs: (_ for _ in ()).throw(
        OperationalError('query', {}, Exception('unavailable'))))
    assert client.get('/api/trips', headers=access).status_code == 503


def test_cleanup_retains_unexpired_session_and_family(client, app):
    _, response = login(client)
    with app.app_context():
        sid = decode_token(response.json['access_token'])['sid']
        session = db.session.get(AuthSession, sid)
        expiry = session.expires_at
        cleanup_auth_sessions(now=expiry + 30 * 86400 - 1)
        assert db.session.get(AuthSession, sid) is not None
        cleanup_auth_sessions(now=expiry + 30 * 86400)
        assert db.session.get(AuthSession, sid) is None
        assert db.session.query(RefreshToken).filter_by(session_id=sid).count() == 0


def test_logout_disconnects_socket(client, app):
    headers, response = login(client)
    sock = socketio.test_client(app, auth={'token': response.json['access_token']})
    assert sock.is_connected()
    assert client.post('/api/auth/logout', headers=headers).status_code == 200
    assert not sock.is_connected()


def test_socket_handshake_rechecks_session_before_registration(client, app, monkeypatch):
    _, response = login(client)
    monkeypatch.setattr('app.valid_auth_session', lambda *_args: False)
    sock = socketio.test_client(app, auth={'token': response.json['access_token']})
    assert not sock.is_connected()
    assert not app.extensions['socket_auth_registry']['sids']


def test_models_match_migration_schema():
    for model, migration in ((AuthSession, sessions), (RefreshToken, tokens)):
        actual = model.__table__
        assert set(actual.columns.keys()) == set(migration.columns.keys())
        for expected in migration.columns:
            column = actual.c[expected.name]
            assert type(column.type) is type(expected.type)
            assert getattr(column.type, 'length', None) == getattr(expected.type, 'length', None)
            assert column.nullable == expected.nullable
            assert column.primary_key == expected.primary_key
            assert {(fk.target_fullname, fk.ondelete) for fk in column.foreign_keys} == {
                (fk.target_fullname, fk.ondelete) for fk in expected.foreign_keys}
        assert {(index.name, tuple(c.name for c in index.columns), index.unique) for index in actual.indexes} == {
            (index.name, tuple(c.name for c in index.columns), index.unique) for index in migration.indexes}


def test_rotation_preserves_absolute_expiry_and_cookie_remaining(client, app, monkeypatch):
    headers, response = login(client)
    with app.app_context():
        sid = decode_token(response.json['access_token'])['sid']
        session = db.session.get(AuthSession, sid)
        now = session.created_at + 100
        expiry = session.expires_at
    monkeypatch.setattr('auth_backend.time', SimpleNamespace(time=lambda: now))
    rotated = client.post('/api/auth/refresh', headers=headers)
    assert rotated.status_code == 200
    assert f'Max-Age={expiry - now}' in rotated.headers['Set-Cookie']
    with app.app_context():
        assert db.session.get(AuthSession, sid).expires_at == expiry
        assert all(token.expires_at == expiry for token in db.session.query(RefreshToken).all())
    monkeypatch.setattr('auth_backend.time', SimpleNamespace(time=lambda: expiry))
    assert client.post('/api/auth/refresh', headers=headers).status_code == 401
    assert client.get('/api/trips', headers={'Authorization': 'Bearer ' + rotated.json['access_token']}).status_code == 401


def test_expired_access_token_is_rejected(client, app):
    _, response = login(client)
    with app.app_context():
        claims = decode_token(response.json['access_token'])
        expired = [create_access_token(identity=claims['sub'],
                                       additional_claims={'sid': claims['sid'], 'exp': int(time.time())}),
                   create_access_token(identity=claims['sub'], additional_claims={'sid': claims['sid']},
                                       expires_delta=timedelta(seconds=-1))]
    for token in expired:
        assert client.get('/api/trips', headers={'Authorization': 'Bearer ' + token}).status_code == 401


def test_cleanup_does_not_remove_used_token_of_live_family(client, app):
    headers, response = login(client)
    old = client.get_cookie('refresh_token', path='/api/auth/').value
    assert client.post('/api/auth/refresh', headers=headers).status_code == 200
    with app.app_context():
        sid = decode_token(response.json['access_token'])['sid']
        cleanup_auth_sessions(now=int(time.time()))
        assert db.session.query(RefreshToken).filter_by(session_id=sid).count() == 2
    client.set_cookie('refresh_token', old, path='/api/auth/')
    assert client.post('/api/auth/refresh', headers=headers).status_code == 401
    assert client.get('/api/trips', headers={'Authorization': 'Bearer ' + response.json['access_token']}).status_code == 401
