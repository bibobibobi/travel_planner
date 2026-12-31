"""Opt-in upgrade rehearsal against a disposable local PostgreSQL database."""
import os
import subprocess
import sys
from pathlib import Path

import pytest
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.engine import make_url

from scripts import (
    migrate_auth,
    migrate_expense_rates,
    migrate_pending_map,
    migrate_trip_invitations,
)


def test_upgrade_223c000_and_rollback(monkeypatch):
    url = os.environ.get('RELEASE_TEST_POSTGRES_URL')
    if not url:
        pytest.skip('RELEASE_TEST_POSTGRES_URL requires a disposable local releasecheck database')
    parsed = make_url(url)
    if parsed.get_backend_name() != 'postgresql' or parsed.host not in ('127.0.0.1', 'localhost') or parsed.database != 'releasecheck':
        raise ValueError('Only a local releasecheck PostgreSQL database is allowed')
    engine = create_engine(url)
    with engine.connect() as connection:
        assert connection.execute(text('SELECT current_database()')).scalar_one() == 'releasecheck'
        assert not inspect(connection).get_table_names()
    root = Path(__file__).resolve().parent.parent
    source = subprocess.run(['git', '-c', f'safe.directory={root.as_posix()}', 'show', '223c000:app.py'],
                            cwd=root, capture_output=True, text=True, encoding='utf-8', check=True).stdout
    env = {key: os.environ[key] for key in ('PATH', 'SYSTEMROOT', 'TEMP', 'TMP') if key in os.environ}
    env.update({'DATABASE_URL': url, 'PYTHONUTF8': '1', 'PYTHON_DOTENV_DISABLED': '1', 'JWT_SECRET_KEY': 'test-only-jwt-secret-at-least-32-bytes',
                'SECRET_KEY': 'test-only-secret', 'INVITE_CODE': 'test-only-invite', 'ALLOWED_ORIGINS': ''})
    script = """
import sys
import types

# The historical app configures this unrelated SDK at import time.  Do not
# stub models or migrations, and fail if the receipt endpoint is ever invoked.
legacy_genai = types.ModuleType('google.generativeai')
legacy_genai.configure = lambda **kwargs: None
sys.modules['google.generativeai'] = legacy_genai

ns = {'__name__': 'legacy_upgrade_test', '__file__': 'app.py'}
exec(compile(sys.stdin.read(), 'legacy_app.py', 'exec'), ns)
app = ns['app']
ctx = app.app_context()
ctx.push()
ns['db'].create_all()
"""
    legacy = subprocess.run([sys.executable, '-c', script], input=source, text=True, encoding='utf-8', cwd=root, env=env, capture_output=True, check=False)
    assert legacy.returncode == 0, legacy.stderr
    with engine.begin() as connection:
        connection.execute(text("INSERT INTO users (id,email,password_hash) VALUES (1,'owner@test.invalid','hash'),(2,'viewer@test.invalid','hash')"))
        connection.execute(text("INSERT INTO trip (id,user_id,title,start_date,end_date,budget) VALUES (1,1,'old trip','2026-01-01','2026-01-02',123)"))
        connection.execute(text("INSERT INTO trip_shares (trip_id,user_id,role) VALUES (1,2,'viewer')"))
        connection.execute(text("INSERT INTO item (trip_id,day_number,order_index,place_name) VALUES (1,1,0,'old item')"))
        connection.execute(text("INSERT INTO expense (trip_id,amount,twd_amount,category,image_url) VALUES (1,10,42,'other','/uploads/old.jpg')"))
        connection.execute(text("INSERT INTO shopping_item (trip_id,name,image_url) VALUES (1,'old purchase','/uploads/item.jpg')"))
    original_verify = migrate_auth.verify
    with monkeypatch.context() as patcher:
        patcher.setattr(migrate_auth, 'verify', lambda _c: (_ for _ in ()).throw(ValueError('forced auth failure')))
        with pytest.raises(ValueError, match='forced auth failure'):
            migrate_auth.migrate(engine)
    assert not inspect(engine).has_table('auth_session')
    assert migrate_auth.verify is original_verify
    migrate_auth.migrate(engine)
    with engine.begin() as connection:
        connection.execute(text('CREATE TABLE expense_rate_schema_version (version INTEGER PRIMARY KEY)'))
        connection.execute(text('INSERT INTO expense_rate_schema_version VALUES (99)'))
    with pytest.raises(ValueError, match='Unexpected expense schema version'):
        migrate_expense_rates.migrate_expense_rates(engine)
    assert 'rate_source' not in {c['name'] for c in inspect(engine).get_columns('expense')}
    with engine.begin() as connection:
        connection.execute(text('DELETE FROM expense_rate_schema_version'))
    migrate_expense_rates.migrate_expense_rates(engine)
    original_create = migrate_trip_invitations.invitation.create
    def fail_after_create(connection):
        original_create(connection)
        raise ValueError('forced invitation failure')
    with monkeypatch.context() as patcher:
        patcher.setattr(migrate_trip_invitations.invitation, 'create', fail_after_create)
        with pytest.raises(ValueError, match='forced invitation failure'):
            migrate_trip_invitations.migrate_trip_invitations(engine)
    assert not inspect(engine).has_table('trip_invitation')
    migrate_trip_invitations.migrate_trip_invitations(engine)
    migrate_pending_map.migrate_pending_map(engine)
    original_protection = migrate_pending_map.protect_shortcut_receipts

    def fail_after_shortcut_ddl(connection, *, upgrading):
        original_protection(connection, upgrading=upgrading)
        raise ValueError('forced shortcut failure')

    with monkeypatch.context() as patcher:
        patcher.setattr(migrate_pending_map, 'protect_shortcut_receipts', fail_after_shortcut_ddl)
        with pytest.raises(ValueError, match='forced shortcut failure'):
            migrate_pending_map.migrate_release(engine)
    assert not any(name.startswith('ios_shortcut') for name in inspect(engine).get_table_names())
    migrate_pending_map.migrate_release(engine)
    with engine.begin() as connection:
        connection.execute(migrate_pending_map.shortcut.insert().values(
            user_id=1, default_trip_id=1, token_hash='a' * 64))
        connection.execute(migrate_pending_map.shortcut_request.insert().values(
            user_id=1, request_id='repeat', payload_hash='b' * 64, trip_id=1,
            day_number=1, item_id=1, created_at=2147483648))
    for migrate in (migrate_auth.migrate, migrate_expense_rates.migrate_expense_rates,
                    migrate_trip_invitations.migrate_trip_invitations, migrate_pending_map.migrate_release):
        migrate(engine)
    with engine.connect() as connection:
        assert connection.execute(text('SELECT version FROM ios_shortcut_schema_version')).scalar_one() == 2
        assert connection.execute(text('SELECT version FROM pending_map_schema_version')).scalar_one() == 1
        assert connection.execute(text('SELECT default_trip_id FROM ios_shortcut')).scalar_one() == 1
        assert connection.execute(text('SELECT created_at FROM ios_shortcut_request')).scalar_one() == 2147483648
        assert connection.execute(text('SELECT count(*) FROM users')).scalar_one() == 2
        assert connection.execute(text('SELECT budget FROM trip')).scalar_one() == 123
        assert connection.execute(text('SELECT role FROM trip_shares')).scalar_one() == 'viewer'
        assert connection.execute(text('SELECT place_name FROM item')).scalar_one() == 'old item'
        assert connection.execute(text('SELECT pending_map_token FROM item')).scalar_one() is None
        assert connection.execute(text('SELECT twd_amount FROM expense')).scalar_one() == 42
        assert connection.execute(text('SELECT image_url FROM expense')).scalar_one() == '/uploads/old.jpg'
        assert connection.execute(text('SELECT image_url FROM shopping_item')).scalar_one() == '/uploads/item.jpg'
    from app import create_app
    app = create_app({'TESTING': True, 'SQLALCHEMY_DATABASE_URI': url, 'JWT_SECRET_KEY': 'test-only-jwt-secret-at-least-32-bytes',
                      'SECRET_KEY': 'test-only-secret', 'ALLOWED_ORIGINS': 'https://release-test.invalid', 'AUTH_COOKIE_SECURE': False})
    assert app.test_client().get('/api/health').status_code == 200
    assert app.test_client().get('/api/ready').status_code == 200
    assert app.test_client().post('/api/auth/csrf', headers={'Origin': 'https://release-test.invalid'}).status_code == 200
    engine.dispose()
