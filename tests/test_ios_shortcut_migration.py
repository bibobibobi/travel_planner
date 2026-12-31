import pytest
from sqlalchemy import create_engine, inspect, text

from scripts import migrate_pending_map as migration


@pytest.fixture
def engine(tmp_path, request):
    db = create_engine(f'sqlite:///{tmp_path / "upgrade.db"}')
    key = getattr(request, 'param', 'INTEGER PRIMARY KEY')
    with db.begin() as connection:
        connection.execute(text('CREATE TABLE users (id INTEGER PRIMARY KEY)'))
        connection.execute(text('CREATE TABLE trip (id INTEGER PRIMARY KEY)'))
        connection.execute(text(f'CREATE TABLE item (id {key}, trip_id INTEGER, place_name VARCHAR(100))'))
        connection.execute(text('INSERT INTO users VALUES (1)'))
        connection.execute(text('INSERT INTO trip VALUES (7)'))
        connection.execute(text("INSERT INTO item VALUES (3, 7, 'existing')"))
    yield db
    db.dispose()


@pytest.mark.parametrize('versioned', [False, True])
@pytest.mark.parametrize('engine,expected_id', [
    ('INTEGER PRIMARY KEY', -3),
    ('INTEGER PRIMARY KEY /* PRIMARY KEY AUTOINCREMENT */', -3),
    ('INTEGER PRIMARY KEY AUTOINCREMENT', 3),
], indirect=['engine'])
def test_upgrade_adopts_existing_tables_and_keeps_rows(engine, monkeypatch, versioned, expected_id):
    migration.migrate_pending_map(engine)
    with engine.begin() as connection:
        connection.execute(text("UPDATE item SET pending_map_token = 'pending'"))
        migration.shortcut.create(connection)
        migration.shortcut_request.create(connection)
        if versioned:
            migration.shortcut_version.create(connection)
            connection.execute(migration.shortcut_version.insert().values(version=1))
        connection.execute(migration.shortcut.insert().values(user_id=1, token_hash='a' * 64, default_trip_id=7))
        connection.execute(migration.shortcut_request.insert().values(
            user_id=1, request_id='retry', payload_hash='b' * 64, trip_id=7, day_number=0, item_id=3,
            created_at=2147483648))
    monkeypatch.setenv('AUTH_MIGRATION_DATABASE_URL', str(engine.url))
    migration.main()
    migration.main()
    with engine.connect() as connection:
        assert connection.execute(text('SELECT version FROM ios_shortcut_schema_version')).scalar_one() == 2
        assert connection.execute(text('SELECT version FROM pending_map_schema_version')).scalar_one() == 1
        assert connection.execute(text('SELECT place_name, pending_map_token FROM item')).one() == (
            'existing', 'pending')
        assert connection.execute(text('SELECT * FROM ios_shortcut')).one() == (1, 'a' * 64, 7)
        assert connection.execute(text('SELECT * FROM ios_shortcut_request')).one() == (
            1, 'retry', 'b' * 64, 7, 0, expected_id, 2147483648)


def test_failure_after_all_ddl_rolls_back_whole_release(engine, monkeypatch):
    original = migration.protect_shortcut_receipts

    def fail(connection, *, upgrading):
        original(connection, upgrading=upgrading)
        raise RuntimeError('forced migration failure')

    with monkeypatch.context() as patch:
        patch.setattr(migration, 'protect_shortcut_receipts', fail)
        with pytest.raises(RuntimeError, match='forced migration failure'):
            migration.migrate_release(engine)
    assert set(inspect(engine).get_table_names()) == {'users', 'trip', 'item'}
    with engine.connect() as connection:
        assert connection.execute(text('SELECT * FROM item')).one() == (3, 7, 'existing')
        assert not connection.execute(text("SELECT name FROM sqlite_master WHERE type='trigger'")).all()
    migration.migrate_release(engine)


@pytest.mark.parametrize('statement', [
    'DROP TABLE ios_shortcut_request',
    'UPDATE ios_shortcut_schema_version SET version = 99',
    'DELETE FROM ios_shortcut_schema_version',
    'ALTER TABLE ios_shortcut ADD COLUMN unexpected TEXT',
    'ALTER TABLE ios_shortcut_request RENAME COLUMN created_at TO unexpected',
    'DROP TRIGGER ios_shortcut_item_deleted',
])
def test_invalid_schema_rejected_without_repair(engine, statement):
    migration.migrate_release(engine)
    with engine.begin() as connection:
        connection.execute(text(statement))
    with pytest.raises(ValueError, match='shortcut'):
        migration.migrate_release(engine)
    with engine.connect() as connection:
        assert connection.execute(text('SELECT place_name FROM item')).scalar_one() == 'existing'


def test_partial_unversioned_schema_rejected(engine):
    with engine.begin() as connection:
        migration.shortcut.create(connection)
    with pytest.raises(ValueError, match='Incomplete shortcut schema'):
        migration.migrate_release(engine)
    assert set(inspect(engine).get_table_names()) == {'users', 'trip', 'item', 'ios_shortcut'}


def test_unversioned_tables_must_have_unique_token(engine):
    with engine.begin() as connection:
        connection.execute(text('CREATE TABLE ios_shortcut (user_id INTEGER PRIMARY KEY NOT NULL, '
                                'token_hash VARCHAR(64), default_trip_id INTEGER, '
                                'FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE, '
                                'FOREIGN KEY(default_trip_id) REFERENCES trip(id) ON DELETE SET NULL)'))
        migration.shortcut_request.create(connection)
    with pytest.raises(ValueError, match='token uniqueness'):
        migration.migrate_release(engine)
    assert not inspect(engine).has_table('ios_shortcut_schema_version')
