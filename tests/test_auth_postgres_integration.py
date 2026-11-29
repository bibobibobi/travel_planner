"""Explicit opt-in against a disposable PostgreSQL database only."""
import os
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest
from conftest import TEST_ORIGIN
from sqlalchemy import create_engine, inspect, text

from app import AuthSession, RefreshToken, create_app, db, socketio
from scripts import migrate_auth
from scripts.migrate_auth import migrate
from scripts.migrate_expense_rates import migrate_expense_rates


@pytest.fixture
def postgres_app(tmp_path, monkeypatch):
    url = os.environ.get('AUTH_TEST_POSTGRES_URL')
    if not url:
        pytest.skip('AUTH_TEST_POSTGRES_URL must name a disposable PostgreSQL database')
    engine = create_engine(url)
    if engine.dialect.name != 'postgresql':
        raise ValueError('PostgreSQL required')
    with engine.begin() as connection:
        assert connection.execute(text('SELECT current_database()')).scalar_one() == 'phase3atest'
        assert connection.execute(text("SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'")).scalar_one() == 0
        connection.execute(text('CREATE TABLE users (id SERIAL PRIMARY KEY, email VARCHAR(120) UNIQUE NOT NULL, password_hash VARCHAR(256) NOT NULL)'))
    original_verify = migrate_auth.verify
    monkeypatch.setattr(migrate_auth, 'verify', lambda _connection: (_ for _ in ()).throw(ValueError('migration failure')))
    with pytest.raises(ValueError, match='migration failure'):
        migrate(engine)
    assert not inspect(engine).has_table('auth_session')
    monkeypatch.setattr(migrate_auth, 'verify', original_verify)
    migrate(engine)
    migrate(engine)
    app = create_app({'TESTING': True, 'SQLALCHEMY_DATABASE_URI': url, 'UPLOAD_FOLDER': str(tmp_path),
                      'JWT_SECRET_KEY': 'test-jwt-secret-key-with-32-bytes', 'SECRET_KEY': 'test-secret',
                      'AUTH_COOKIE_SECURE': False, 'ALLOWED_ORIGINS': TEST_ORIGIN})
    yield app
    engine.dispose()


def test_migration_and_concurrent_rotation(postgres_app):
    client = postgres_app.test_client()
    client.post('/api/register', json={'email': 'pg@example.invalid', 'password': 'secret',
                                      'invite_code': 'test-invite-code'})
    bootstrap = client.get('/api/auth/csrf', headers={'Origin': TEST_ORIGIN})
    csrf = bootstrap.json['csrf_token']
    headers = {'Origin': TEST_ORIGIN, 'X-CSRF-Token': csrf}
    login = client.post('/api/login', headers=headers, json={'email': 'pg@example.invalid', 'password': 'secret'})
    sock = socketio.test_client(postgres_app, auth={'token': login.json['access_token']})
    assert sock.is_connected()
    assert login.status_code == 200
    raw = client.get_cookie('refresh_token', path='/api/auth/').value
    barrier = threading.Barrier(2)

    def rotate():
        worker = postgres_app.test_client()
        worker.set_cookie('auth_csrf', csrf, path='/api/')
        worker.set_cookie('refresh_token', raw, path='/api/auth/')
        barrier.wait(timeout=5)
        return worker.post('/api/auth/refresh', headers=headers).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: rotate(), range(2)))
    assert sorted(results) == [200, 401]
    assert not sock.is_connected()
    with postgres_app.app_context():
        assert db.session.query(AuthSession).one().revoked_at is not None
        assert db.session.query(RefreshToken).count() == 2
        with pytest.raises(RuntimeError), db.engine.begin() as connection:
            connection.execute(text("INSERT INTO users (email, password_hash) VALUES ('rollback@example.invalid', 'x')"))
            raise RuntimeError('rollback')
        assert db.session.execute(text("SELECT count(*) FROM users WHERE email = 'rollback@example.invalid'")).scalar_one() == 0

    login = client.post('/api/login', headers=headers, json={'email': 'pg@example.invalid', 'password': 'secret'})
    sock = socketio.test_client(postgres_app, auth={'token': login.json['access_token']})
    assert sock.is_connected()
    raw = client.get_cookie('refresh_token', path='/api/auth/').value
    barrier = threading.Barrier(2)

    def race(endpoint):
        worker = postgres_app.test_client()
        worker.set_cookie('auth_csrf', csrf, path='/api/')
        worker.set_cookie('refresh_token', raw, path='/api/auth/')
        barrier.wait(timeout=5)
        return worker.post(endpoint, headers=headers)

    with ThreadPoolExecutor(max_workers=2) as pool:
        refresh, logout = list(pool.map(race, ['/api/auth/refresh', '/api/auth/logout']))
    assert refresh.status_code in (200, 401)
    assert logout.status_code == 200
    assert not sock.is_connected()
    with postgres_app.app_context():
        assert db.session.query(AuthSession).filter_by(revoked_at=None).count() == 0
        with db.engine.begin() as connection:
            connection.execute(text('CREATE TABLE expense (id INTEGER PRIMARY KEY, twd_amount FLOAT)'))
            connection.execute(text('INSERT INTO expense (id, twd_amount) VALUES (1, 1234)'))
        migrate_expense_rates(db.engine)
        migrate_expense_rates(db.engine)
        assert db.session.execute(text('SELECT twd_amount, rate_source FROM expense')).one() == (1234, None)
