import pytest
from sqlalchemy import create_engine, inspect, text

from scripts.migrate_pending_map import migrate_pending_map


def test_upgrade_and_legacy_writes_preserve_items(tmp_path):
    engine = create_engine(f'sqlite:///{tmp_path / "legacy.db"}')
    with engine.begin() as connection:
        connection.execute(text('CREATE TABLE item (id INTEGER PRIMARY KEY, place_name VARCHAR(100), '
                                'map_url TEXT, memo TEXT)'))
        connection.execute(text("INSERT INTO item VALUES (7, 'short', 'short', 'saved')"))
    migrate_pending_map(engine)
    with engine.begin() as connection:
        # The legacy model selects and writes only its original columns.
        assert connection.execute(text('SELECT id, place_name, map_url, memo FROM item')).one() == (
            7, 'short', 'short', 'saved')
        connection.execute(text("UPDATE item SET memo = 'edited' WHERE id = 7"))
        connection.execute(text("INSERT INTO item (id, place_name) VALUES (8, 'old client')"))
        connection.execute(text("INSERT INTO item (id, pending_map_token) VALUES (9, 'pending')"))
    migrate_pending_map(engine)
    with engine.connect() as connection:
        assert connection.execute(text('SELECT id, memo, pending_map_token FROM item ORDER BY id')).all() == [
            (7, 'edited', None), (8, None, None), (9, None, 'pending'),
        ]
        assert connection.execute(text('SELECT version FROM pending_map_schema_version')).scalar_one() == 1
    engine.dispose()


@pytest.mark.parametrize('definition', ['TEXT', 'VARCHAR(32) NOT NULL', "VARCHAR(32) DEFAULT 'pending'"])
def test_invalid_column_rolls_back_version_table(definition):
    engine = create_engine('sqlite://')
    with engine.begin() as connection:
        connection.execute(text(f'CREATE TABLE item (id INTEGER PRIMARY KEY, pending_map_token {definition})'))
    with pytest.raises(ValueError, match='Unexpected pending_map_token schema'):
        migrate_pending_map(engine)
    assert not inspect(engine).has_table('pending_map_schema_version')
    engine.dispose()


@pytest.mark.parametrize('version', [1, 99])
def test_missing_column_with_existing_version_is_rejected(version):
    engine = create_engine('sqlite://')
    with engine.begin() as connection:
        connection.execute(text('CREATE TABLE item (id INTEGER PRIMARY KEY)'))
        connection.execute(text('CREATE TABLE pending_map_schema_version (version INTEGER PRIMARY KEY)'))
        connection.execute(text('INSERT INTO pending_map_schema_version VALUES (:version)'), {'version': version})
    with pytest.raises(ValueError, match='pending map schema'):
        migrate_pending_map(engine)
    assert [column['name'] for column in inspect(engine).get_columns('item')] == ['id']
    engine.dispose()
