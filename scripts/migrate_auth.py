"""Explicit, non-destructive authentication schema migration; never runs on app startup."""

import argparse
import os

from sqlalchemy import (
    BigInteger,
    Column,
    ForeignKey,
    Index,
    Integer,
    MetaData,
    String,
    Table,
    create_engine,
    inspect,
    select,
    text,
)
from sqlalchemy.engine import make_url

metadata = MetaData()
Table('users', metadata, Column('id', Integer, primary_key=True))
versions = Table('auth_schema_version', metadata,
                 Column('version', Integer, primary_key=True))
sessions = Table('auth_session', metadata,
    Column('id', String(64), primary_key=True),
    Column('user_id', Integer, ForeignKey('users.id', ondelete='CASCADE'), nullable=False),
    Column('created_at', BigInteger, nullable=False),
    Column('expires_at', BigInteger, nullable=False),
    Column('revoked_at', BigInteger))
tokens = Table('refresh_token', metadata,
    Column('token_hash', String(64), primary_key=True),
    Column('session_id', String(64), ForeignKey('auth_session.id', ondelete='CASCADE'), nullable=False),
    Column('generation', Integer, nullable=False),
    Column('created_at', BigInteger, nullable=False),
    Column('expires_at', BigInteger, nullable=False),
    Column('used_at', BigInteger))
Index('ix_auth_session_user_id', sessions.c.user_id)
Index('ix_auth_session_expires_at', sessions.c.expires_at)
Index('ix_refresh_token_session_id', tokens.c.session_id)
Index('ix_refresh_token_expires_at', tokens.c.expires_at)
Index('uq_refresh_token_generation', tokens.c.session_id, tokens.c.generation, unique=True)


def verify(connection):
    inspector = inspect(connection)
    for table in (versions, sessions, tokens):
        if not inspector.has_table(table.name):
            raise ValueError(f'Missing table: {table.name}')
        actual = {column['name']: column for column in inspector.get_columns(table.name)}
        if set(actual) != {column.name for column in table.columns}:
            raise ValueError(f'Unexpected columns: {table.name}')
        for column in table.columns:
            found = actual[column.name]
            if found['type']._type_affinity is not column.type._type_affinity:
                raise ValueError(f'Unexpected column type: {table.name}.{column.name}')
            if isinstance(column.type, BigInteger) != isinstance(found['type'], BigInteger):
                raise ValueError(f'Unexpected integer width: {table.name}.{column.name}')
            if isinstance(column.type, String) and found['type'].length != column.type.length:
                raise ValueError(f'Unexpected column length: {table.name}.{column.name}')
            if bool(found['nullable']) != column.nullable:
                raise ValueError(f'Unexpected nullability: {table.name}.{column.name}')
        if set(inspector.get_pk_constraint(table.name)['constrained_columns']) != {
            column.name for column in table.primary_key.columns
        }:
            raise ValueError(f'Unexpected primary key: {table.name}')
        indexes = {item['name']: item for item in inspector.get_indexes(table.name)}
        for index in table.indexes:
            found = indexes.get(index.name)
            if not found or found['column_names'] != [col.name for col in index.columns] or bool(found['unique']) != index.unique:
                raise ValueError(f'Unexpected index: {index.name}')
    for table, column, parent in ((sessions, 'user_id', 'users'),
                                  (tokens, 'session_id', 'auth_session')):
        foreign_keys = inspector.get_foreign_keys(table.name)
        if not any(fk['constrained_columns'] == [column] and
                   fk['referred_table'] == parent and fk['referred_columns'] == ['id'] and
                   fk.get('options', {}).get('ondelete', '').upper() == 'CASCADE'
                   for fk in foreign_keys):
            raise ValueError(f'Unexpected foreign key: {table.name}.{column}')


def migrate(engine):
    if engine.dialect.name not in ('sqlite', 'postgresql'):
        raise ValueError('Only SQLite and PostgreSQL are supported')
    with engine.connect() as connection:
        try:
            if engine.dialect.name == 'sqlite':
                connection.exec_driver_sql('BEGIN IMMEDIATE')
            else:
                connection.execute(text('SELECT pg_advisory_xact_lock(7482319001)'))
            inspector = inspect(connection)
            auth_tables = (versions, sessions, tokens)
            if not inspector.has_table('users'):
                raise ValueError('Missing users table')
            existing = {table.name for table in auth_tables if inspector.has_table(table.name)}
            if not existing:
                metadata.create_all(connection, tables=auth_tables)
                connection.execute(versions.insert().values(version=1))
            elif existing != {table.name for table in auth_tables}:
                raise ValueError('Incomplete authentication schema')
            verify(connection)
            if connection.execute(select(versions.c.version)).scalars().all() != [1]:
                raise ValueError('Unexpected authentication schema version')
            connection.commit()
        except Exception:
            connection.rollback()
            raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.parse_args()
    database_url = os.environ.get('AUTH_MIGRATION_DATABASE_URL')
    if not database_url:
        parser.error('Set AUTH_MIGRATION_DATABASE_URL in the process environment')
    url = make_url(database_url)
    if url.get_backend_name() == 'sqlite' and url.database not in (None, '', ':memory:') and not os.path.isabs(url.database):
        parser.error('Use an absolute SQLite path to avoid Flask instance-path ambiguity')
    engine = create_engine(database_url)
    try:
        migrate(engine)
    finally:
        engine.dispose()


if __name__ == '__main__':
    main()
