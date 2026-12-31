"""Add a nullable map resolution token. Existing items stay ineligible for background writes."""
import os

from sqlalchemy import Integer, String, inspect, text
from sqlalchemy.engine import create_engine, make_url


def migrate_pending_map(engine):
    if engine.dialect.name not in ('sqlite', 'postgresql'):
        raise ValueError('Unsupported database')
    with engine.begin() as connection:
        if engine.dialect.name == 'sqlite':
            connection.exec_driver_sql('BEGIN IMMEDIATE')
        else:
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


def main():
    url = os.environ.get('AUTH_MIGRATION_DATABASE_URL')
    if not url:
        raise SystemExit('Set AUTH_MIGRATION_DATABASE_URL')
    parsed = make_url(url)
    if parsed.get_backend_name() == 'sqlite' and (not parsed.database or not os.path.isabs(parsed.database)):
        raise SystemExit('Use an absolute SQLite path')
    engine = create_engine(url)
    try:
        migrate_pending_map(engine)
    finally:
        engine.dispose()


if __name__ == '__main__':
    main()
