"""Upgrade map resolution and iOS Shortcuts through the existing release entry point."""
import os

from sqlalchemy import (
    BigInteger,
    Column,
    ForeignKey,
    Integer,
    MetaData,
    String,
    Table,
    inspect,
    select,
    text,
)
from sqlalchemy.engine import create_engine, make_url

metadata = MetaData()
Table('users', metadata, Column('id', Integer, primary_key=True))
Table('trip', metadata, Column('id', Integer, primary_key=True))
shortcut_version = Table('ios_shortcut_schema_version', metadata,
                         Column('version', Integer, primary_key=True, autoincrement=False))
shortcut = Table(
    'ios_shortcut', metadata,
    Column('user_id', Integer, ForeignKey('users.id', ondelete='CASCADE'), primary_key=True),
    Column('token_hash', String(64), unique=True),
    Column('default_trip_id', Integer, ForeignKey('trip.id', ondelete='SET NULL')),
)
shortcut_request = Table(
    'ios_shortcut_request', metadata,
    Column('user_id', Integer, ForeignKey('users.id', ondelete='CASCADE'), primary_key=True),
    Column('request_id', String(64), primary_key=True),
    Column('payload_hash', String(64), nullable=False),
    Column('trip_id', Integer, nullable=False),
    Column('day_number', Integer, nullable=False),
    Column('item_id', Integer, nullable=False),
    Column('created_at', BigInteger, nullable=False),
)


def verify_shortcut_schema(connection):
    inspector = inspect(connection)
    for table in (shortcut, shortcut_request, shortcut_version):
        columns = {column['name']: column for column in inspector.get_columns(table.name)}
        if set(columns) != set(table.columns.keys()):
            raise ValueError(f'Unexpected columns: {table.name}')
        for expected in table.columns:
            actual = columns[expected.name]
            kind = actual['type']
            if (kind._type_affinity is not expected.type._type_affinity
                    or isinstance(kind, BigInteger) != isinstance(expected.type, BigInteger)
                    or (isinstance(expected.type, String) and kind.length != expected.type.length)
                    or actual['nullable'] != expected.nullable or actual['default'] is not None):
                raise ValueError(f'Unexpected column: {table.name}.{expected.name}')
        if inspector.get_pk_constraint(table.name)['constrained_columns'] != list(table.primary_key.columns.keys()):
            raise ValueError(f'Unexpected primary key: {table.name}')
        actual_keys = {
            (tuple(key['constrained_columns']), key['referred_table'], tuple(key['referred_columns']),
             (key.get('options') or {}).get('ondelete', '').upper())
            for key in inspector.get_foreign_keys(table.name)
        }
        expected_keys = {((key.parent.name,), key.column.table.name, (key.column.name,), key.ondelete)
                         for key in table.foreign_keys}
        if actual_keys != expected_keys:
            raise ValueError(f'Unexpected foreign keys: {table.name}')
    if not any(key['column_names'] == ['token_hash'] for key in inspector.get_unique_constraints(shortcut.name)):
        raise ValueError('Missing shortcut token uniqueness')


DELETE_TRIGGER = 'ios_shortcut_item_deleted'
MARK_DELETED = (
    'UPDATE ios_shortcut_request SET item_id = -item_id '
    'WHERE item_id = OLD.id AND trip_id = OLD.trip_id AND item_id > 0;'
)
SQLITE_TRIGGER = f'CREATE TRIGGER {DELETE_TRIGGER} AFTER DELETE ON item BEGIN {MARK_DELETED} END'


def protect_shortcut_receipts(connection, *, upgrading):
    # A database trigger also runs when 79ab285 deletes a row during rollback.
    if connection.dialect.name == 'sqlite':
        if upgrading:
            # SQLite records the high-water mark only for tables using AUTOINCREMENT.
            has_sequence = inspect(connection).has_table('sqlite_sequence') and connection.execute(text(
                "SELECT 1 FROM sqlite_sequence WHERE name = 'item'"
            )).scalar_one_or_none()
            if not has_sequence:
                # A pre-trigger receipt may already refer to an unrelated, reused row.
                connection.execute(text('UPDATE ios_shortcut_request SET item_id = -item_id WHERE item_id > 0'))
            connection.exec_driver_sql(SQLITE_TRIGGER)
        definition = connection.execute(text(
            "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=:name AND tbl_name='item'"
        ), {'name': DELETE_TRIGGER}).scalar_one_or_none()
        if definition != SQLITE_TRIGGER:
            raise ValueError('Unexpected shortcut deletion trigger')
        return

    schema = connection.execute(text('SELECT current_schema()')).scalar_one()
    qualified = connection.dialect.identifier_preparer.quote_schema(schema)
    update = MARK_DELETED.replace('UPDATE ios_shortcut_request', f'UPDATE {qualified}.ios_shortcut_request')
    body = f'BEGIN {update} RETURN OLD; END;'
    if upgrading:
        connection.exec_driver_sql(
            f'CREATE FUNCTION {qualified}.{DELETE_TRIGGER}() RETURNS trigger '
            f'LANGUAGE plpgsql AS $shortcut${body}$shortcut$'
        )
        connection.exec_driver_sql(
            f'CREATE TRIGGER {DELETE_TRIGGER} AFTER DELETE ON item FOR EACH ROW '
            f'EXECUTE FUNCTION {qualified}.{DELETE_TRIGGER}()'
        )
    definition = connection.execute(text("""
        SELECT p.prosrc FROM pg_catalog.pg_trigger t
        JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE t.tgrelid = 'item'::regclass AND t.tgname = :name
          AND t.tgtype = 9 AND t.tgenabled = 'O' AND t.tgqual IS NULL
          AND p.proname = :name AND n.nspname = current_schema()
          AND NOT p.prosecdef AND p.proconfig IS NULL
    """), {'name': DELETE_TRIGGER}).scalar_one_or_none()
    if definition != body:
        raise ValueError('Unexpected shortcut deletion trigger')


def upgrade_shortcuts(connection):
    inspector = inspect(connection)
    if not all(inspector.has_table(name) for name in ('users', 'trip')):
        raise ValueError('Missing shortcut base tables')
    existing = [inspector.has_table(table.name) for table in (shortcut, shortcut_request)]
    versioned = inspector.has_table(shortcut_version.name)
    if (any(existing) and not all(existing)) or (versioned and not all(existing)):
        raise ValueError('Incomplete shortcut schema')
    if not any(existing):
        shortcut.create(connection)
        shortcut_request.create(connection)
    if not versioned:
        shortcut_version.create(connection)
    verify_shortcut_schema(connection)
    versions = connection.execute(select(shortcut_version.c.version)).scalars().all()
    if versioned and versions not in ([1], [2]):
        raise ValueError('Unexpected shortcut schema version')
    protect_shortcut_receipts(connection, upgrading=versions != [2])
    if not versioned:
        connection.execute(shortcut_version.insert().values(version=2))
    elif versions == [1]:
        connection.execute(shortcut_version.update().values(version=2))


def migrate_pending_map(engine):
    """Preserve the original map-only entry point for existing callers."""
    migrate_release(engine, include_shortcuts=False)


def migrate_release(engine, *, include_shortcuts=True):
    if engine.dialect.name not in ('sqlite', 'postgresql'):
        raise ValueError('Unsupported database')
    with engine.begin() as connection:
        if engine.dialect.name == 'sqlite':
            connection.exec_driver_sql('BEGIN IMMEDIATE')
        else:
            connection.execute(text("SET LOCAL lock_timeout = '5s'"))
            connection.execute(text('SELECT pg_advisory_xact_lock(7482319004)'))
        inspector = inspect(connection)
        if not inspector.has_table('item'):
            raise ValueError('Missing item table')
        if not inspector.has_table('pending_map_schema_version'):
            connection.execute(text('CREATE TABLE pending_map_schema_version (version INTEGER PRIMARY KEY)'))
        inspector = inspect(connection)
        version_columns = inspector.get_columns('pending_map_schema_version')
        if (len(version_columns) != 1 or version_columns[0]['name'] != 'version'
                or version_columns[0]['type']._type_affinity is not Integer
                or inspector.get_pk_constraint('pending_map_schema_version')['constrained_columns'] != ['version']):
            raise ValueError('Unexpected pending map version schema')
        versions = connection.execute(text('SELECT version FROM pending_map_schema_version')).scalars().all()
        if versions not in ([], [1]):
            raise ValueError('Unexpected pending map schema version')
        columns = {column['name']: column for column in inspector.get_columns('item')}
        if 'pending_map_token' not in columns:
            if versions:
                raise ValueError('Incomplete pending map schema')
            connection.execute(text('ALTER TABLE item ADD COLUMN pending_map_token VARCHAR(32)'))
            columns = {column['name']: column for column in inspect(connection).get_columns('item')}
        token = columns['pending_map_token']
        if (not token['nullable'] or not isinstance(token['type'], String)
                or token['type'].length != 32 or token['default'] is not None):
            raise ValueError('Unexpected pending_map_token schema')
        if not versions:
            connection.execute(text('INSERT INTO pending_map_schema_version (version) VALUES (1)'))
        if include_shortcuts:
            upgrade_shortcuts(connection)


def main():
    url = os.environ.get('AUTH_MIGRATION_DATABASE_URL')
    if not url:
        raise SystemExit('Set AUTH_MIGRATION_DATABASE_URL')
    parsed = make_url(url)
    if parsed.get_backend_name() == 'sqlite' and (not parsed.database or not os.path.isabs(parsed.database)):
        raise SystemExit('Use an absolute SQLite path')
    engine = create_engine(url)
    try:
        migrate_release(engine)
    finally:
        engine.dispose()


if __name__ == '__main__':
    main()
