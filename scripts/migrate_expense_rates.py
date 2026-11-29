"""Add nullable expense conversion provenance without changing historical amounts."""
import os

from sqlalchemy import Integer, String, inspect, text
from sqlalchemy.engine import create_engine, make_url


def migrate_expense_rates(engine):
    if engine.dialect.name not in ('sqlite', 'postgresql'):
        raise ValueError('Unsupported database')
    with engine.connect() as connection:
        try:
            if engine.dialect.name == 'sqlite':
                connection.exec_driver_sql('BEGIN IMMEDIATE')
            else:
                connection.execute(text('SELECT pg_advisory_xact_lock(7482319002)'))
            inspector = inspect(connection)
            if not inspector.has_table('expense'):
                raise ValueError('Missing expense table')
            if not inspector.has_table('expense_rate_schema_version'):
                connection.execute(text('CREATE TABLE expense_rate_schema_version (version INTEGER PRIMARY KEY)'))
            version_inspector = inspect(connection)
            version_columns = version_inspector.get_columns('expense_rate_schema_version')
            if (len(version_columns) != 1 or version_columns[0]['name'] != 'version'
                    or version_columns[0]['type']._type_affinity is not Integer
                    or version_inspector.get_pk_constraint('expense_rate_schema_version')['constrained_columns'] != ['version']):
                raise ValueError('Unexpected expense version schema')
            columns = {column['name']: column for column in inspect(connection).get_columns('expense')}
            if 'rate_source' not in columns:
                connection.execute(text('ALTER TABLE expense ADD COLUMN rate_source VARCHAR(20)'))
                columns = {column['name']: column for column in inspect(connection).get_columns('expense')}
            source = columns['rate_source']
            if not source['nullable'] or not isinstance(source['type'], String) or source['type'].length != 20:
                raise ValueError('Unexpected rate_source schema')
            existing = connection.execute(text('SELECT version FROM expense_rate_schema_version')).scalars().all()
            if not existing:
                connection.execute(text('INSERT INTO expense_rate_schema_version (version) VALUES (1)'))
            elif existing != [1]:
                raise ValueError('Unexpected expense schema version')
            connection.commit()
        except Exception:
            connection.rollback()
            raise


def main():
    database_url = os.environ.get('AUTH_MIGRATION_DATABASE_URL')
    if not database_url:
        raise SystemExit('Set AUTH_MIGRATION_DATABASE_URL')
    url = make_url(database_url)
    if url.get_backend_name() == 'sqlite' and url.database not in (None, '', ':memory:') and not os.path.isabs(url.database):
        raise SystemExit('Use an absolute SQLite path')
    engine = create_engine(database_url)
    try:
        migrate_expense_rates(engine)
    finally:
        engine.dispose()


if __name__ == '__main__':
    main()
