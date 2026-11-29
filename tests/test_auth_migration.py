import pytest
from sqlalchemy import create_engine, inspect, text

from scripts.migrate_auth import migrate


def test_migration_preserves_data_and_can_be_repeated(tmp_path):
    engine = create_engine(f'sqlite:///{tmp_path / "migration.db"}')
    with engine.begin() as connection:
        connection.execute(text('CREATE TABLE users (id INTEGER PRIMARY KEY)'))
        connection.execute(text('CREATE TABLE existing_data (value TEXT)'))
        connection.execute(text("INSERT INTO existing_data VALUES ('preserved')"))
    migrate(engine)
    migrate(engine)
    with engine.connect() as connection:
        assert connection.execute(text('SELECT value FROM existing_data')).scalar_one() == 'preserved'
        assert connection.execute(text('SELECT version FROM auth_schema_version')).scalar_one() == 1
        assert inspect(connection).has_table('refresh_token')


def test_partial_schema_is_rejected_without_changes(tmp_path):
    engine = create_engine(f'sqlite:///{tmp_path / "partial.db"}')
    with engine.begin() as connection:
        connection.execute(text('CREATE TABLE users (id INTEGER PRIMARY KEY)'))
        connection.execute(text('CREATE TABLE auth_session (id TEXT PRIMARY KEY)'))
    with pytest.raises(ValueError, match='Incomplete'):
        migrate(engine)
    assert not inspect(engine).has_table('refresh_token')


def test_creation_failure_rolls_back(tmp_path, monkeypatch):
    from scripts import migrate_auth

    engine = create_engine(f'sqlite:///{tmp_path / "failure.db"}')
    with engine.begin() as connection:
        connection.execute(text('CREATE TABLE users (id INTEGER PRIMARY KEY)'))
    original = migrate_auth.verify
    monkeypatch.setattr(migrate_auth, 'verify', lambda _connection: (_ for _ in ()).throw(ValueError('failure')))
    with pytest.raises(ValueError, match='failure'):
        migrate(engine)
    assert not inspect(engine).has_table('auth_session')
    monkeypatch.setattr(migrate_auth, 'verify', original)
    migrate(engine)


def test_schema_version_mismatch_is_rejected(tmp_path):
    engine = create_engine(f'sqlite:///{tmp_path / "version.db"}')
    with engine.begin() as connection:
        connection.execute(text('CREATE TABLE users (id INTEGER PRIMARY KEY)'))
    migrate(engine)
    with engine.begin() as connection:
        connection.execute(text('UPDATE auth_schema_version SET version = 2'))
    with pytest.raises(ValueError, match='version'):
        migrate(engine)
    with engine.connect() as connection:
        assert connection.execute(text('SELECT version FROM auth_schema_version')).scalar_one() == 2


def test_missing_index_is_rejected(tmp_path):
    engine = create_engine(f'sqlite:///{tmp_path / "index.db"}')
    with engine.begin() as connection:
        connection.execute(text('CREATE TABLE users (id INTEGER PRIMARY KEY)'))
    migrate(engine)
    with engine.begin() as connection:
        connection.execute(text('DROP INDEX uq_refresh_token_generation'))
    with pytest.raises(ValueError, match='Unexpected index'):
        migrate(engine)


def test_new_local_database_initialization_uses_versioned_migration(tmp_path):
    from app import create_app, db, initialize_local_database

    application = create_app({'TESTING': True, 'SQLALCHEMY_DATABASE_URI': f'sqlite:///{tmp_path / "local.db"}',
                              'UPLOAD_FOLDER': str(tmp_path / 'uploads')})
    initialize_local_database(application)
    initialize_local_database(application)
    with application.app_context():
        assert db.session.execute(text('SELECT version FROM auth_schema_version')).scalar_one() == 1


def test_migration_cli_rejects_relative_sqlite_paths(monkeypatch):
    from scripts.migrate_auth import main

    monkeypatch.setenv('AUTH_MIGRATION_DATABASE_URL', 'sqlite:///relative.db')
    monkeypatch.setattr('sys.argv', ['migrate_auth.py'])
    with pytest.raises(SystemExit):
        main()
