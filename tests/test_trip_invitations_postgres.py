"""Opt-in tests against the explicitly named disposable local database."""
import os
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest
from conftest import AuthenticatedTestClient
from sqlalchemy import inspect, text
from sqlalchemy.engine import make_url
from test_trip_sharing import (
    accept_share,
    create_trip,
    generate_share_token,
    register_and_login,
)

from app import create_app, db
from scripts.migrate_trip_invitations import invitation, migrate_trip_invitations


@pytest.fixture
def pg_app(tmp_path, monkeypatch):
    url = os.environ.get('INVITATION_TEST_POSTGRES_URL')
    if not url:
        pytest.skip('INVITATION_TEST_POSTGRES_URL requires a disposable local PostgreSQL database')
    parsed = make_url(url)
    if parsed.get_backend_name() != 'postgresql' or parsed.host not in ('localhost', '127.0.0.1') or parsed.database != 'invitationtest':
        raise ValueError('Only a local invitationtest database is permitted')
    app = create_app({'TESTING': True, 'SQLALCHEMY_DATABASE_URI': url, 'UPLOAD_FOLDER': str(tmp_path),
                      'JWT_SECRET_KEY': 'test-jwt-secret-key-with-32-bytes', 'SECRET_KEY': 'test-secret',
                      'AUTH_COOKIE_SECURE': False, 'ALLOWED_ORIGINS': 'http://localhost:5173'})
    app.test_client_class = AuthenticatedTestClient
    with app.app_context():
        assert db.session.execute(text('SELECT current_database()')).scalar_one() == 'invitationtest'
        assert not inspect(db.engine).has_table('trip')
        db.metadata.create_all(db.engine, tables=[t for t in db.metadata.sorted_tables if t.name != 'trip_invitation'])
        original_create = invitation.create

        def fail_after_create(connection):
            original_create(connection)
            raise ValueError('forced migration failure')

        with monkeypatch.context() as patcher:
            patcher.setattr(invitation, 'create', fail_after_create)
            with pytest.raises(ValueError, match='forced migration failure'):
                migrate_trip_invitations(db.engine)
        assert not inspect(db.engine).has_table('trip_invitation')
        assert not inspect(db.engine).has_table('trip_invitation_schema_version')
        migrate_trip_invitations(db.engine)
        migrate_trip_invitations(db.engine)
    yield app


def test_pg_multiuse_race_and_revocation(pg_app):
    client = pg_app.test_client()
    owner = register_and_login(client, 'pg-owner@example.invalid')
    first = register_and_login(client, 'pg-first@example.invalid')
    second = register_and_login(client, 'pg-second@example.invalid')
    trip_id = create_trip(client, owner)
    token = generate_share_token(client, owner, trip_id, 'viewer')
    barrier = threading.Barrier(2)

    def accept(headers):
        worker = pg_app.test_client()
        barrier.wait(timeout=10)
        return accept_share(worker, headers, token).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(accept, [first, second]))
    assert sorted(results) == [200, 200]
    winner = first
    outstanding = generate_share_token(client, owner, trip_id, 'editor')
    members = client.get(f'/api/trips/{trip_id}/members', headers=owner).json['members']
    target = next(member['id'] for member in members if member['email'] == 'pg-first@example.invalid')
    barrier = threading.Barrier(2)

    def modify_or_accept(action):
        worker = pg_app.test_client()
        barrier.wait(timeout=10)
        if action == 'delete':
            return worker.delete(f'/api/trips/{trip_id}/members/{target}', headers=owner).status_code
        return accept_share(worker, winner, outstanding).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        deleted, reused = list(pool.map(modify_or_accept, ['delete', 'accept']))
    assert deleted == 200
    assert reused in (200, 400)
    assert client.get('/api/items', headers=winner, query_string={'trip_id': trip_id}).status_code == 403
    with pg_app.app_context():
        assert db.session.execute(text('SELECT count(*) FROM trip_shares WHERE trip_id = :id'), {'id': trip_id}).scalar_one() == 1
        with pytest.raises(RuntimeError), db.engine.begin() as connection:
            connection.execute(text("UPDATE trip_invitation SET role = 'editor'"))
            raise RuntimeError('rollback')
        assert set(db.session.execute(text('SELECT role FROM trip_invitation')).scalars()) == {'viewer', 'editor'}
