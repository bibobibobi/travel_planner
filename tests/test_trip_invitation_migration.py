import pytest
from sqlalchemy import create_engine, inspect, text

from scripts.migrate_trip_invitations import migrate_trip_invitations


def test_invitation_migration_preserves_data_and_is_repeatable(tmp_path):
    engine = create_engine(f'sqlite:///{tmp_path / "invitations.db"}')
    with engine.begin() as connection:
        connection.execute(text('CREATE TABLE trip (id INTEGER PRIMARY KEY)'))
        connection.execute(text('CREATE TABLE users (id INTEGER PRIMARY KEY)'))
        connection.execute(text('INSERT INTO trip VALUES (123)'))
        connection.execute(text('INSERT INTO users VALUES (456)'))
    migrate_trip_invitations(engine)
    migrate_trip_invitations(engine)
    with engine.connect() as connection:
        assert connection.execute(text('SELECT id FROM trip')).scalar_one() == 123
        assert connection.execute(text('SELECT id FROM users')).scalar_one() == 456
        assert connection.execute(text('SELECT version FROM trip_invitation_schema_version')).scalar_one() == 1
        assert inspect(connection).has_table('trip_invitation')
    engine.dispose()


def test_invitation_migration_rejects_bad_schema_and_rolls_back(tmp_path):
    engine = create_engine(f'sqlite:///{tmp_path / "bad.db"}')
    with engine.begin() as connection:
        connection.execute(text('CREATE TABLE trip (id INTEGER PRIMARY KEY)'))
        connection.execute(text('CREATE TABLE users (id INTEGER PRIMARY KEY)'))
        connection.execute(text('CREATE TABLE trip_invitation (id INTEGER PRIMARY KEY)'))
    with pytest.raises(ValueError, match='Unexpected invitation columns'):
        migrate_trip_invitations(engine)
    with engine.connect() as connection:
        assert not inspect(connection).has_table('trip_invitation_schema_version')
    engine.dispose()
