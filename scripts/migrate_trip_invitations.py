"""Add the versioned, non-destructive invitation schema."""
import os

from sqlalchemy import (
    Column,
    DateTime,
    ForeignKey,
    Integer,
    MetaData,
    String,
    Table,
    inspect,
    text,
)
from sqlalchemy.engine import create_engine, make_url

metadata = MetaData()
Table('trip', metadata, Column('id', Integer, primary_key=True))
Table('users', metadata, Column('id', Integer, primary_key=True))
invitation = Table(
    'trip_invitation', metadata,
    Column('id', Integer, primary_key=True),
    Column('token_hash', String(64), nullable=False, unique=True),
    Column('trip_id', Integer, ForeignKey('trip.id', ondelete='CASCADE'), nullable=False, index=True),
    Column('creator_id', Integer, ForeignKey('users.id', ondelete='CASCADE'), nullable=False),
    Column('role', String(20), nullable=False),
    Column('expires_at', DateTime, nullable=False),
    Column('used_at', DateTime), Column('revoked_at', DateTime),
)


def migrate_trip_invitations(engine):
    if engine.dialect.name not in ('sqlite', 'postgresql'):
        raise ValueError('Unsupported database')
    with engine.connect() as connection:
        try:
            if engine.dialect.name == 'sqlite':
                connection.exec_driver_sql('BEGIN IMMEDIATE')
            else:
                connection.execute(text('SELECT pg_advisory_xact_lock(7482319003)'))
            inspector = inspect(connection)
            if not inspector.has_table('trip') or not inspector.has_table('users'):
                raise ValueError('Missing base tables')
            if not inspector.has_table('trip_invitation_schema_version'):
                connection.execute(text('CREATE TABLE trip_invitation_schema_version (version INTEGER PRIMARY KEY)'))
            version_columns = inspect(connection).get_columns('trip_invitation_schema_version')
            if (len(version_columns) != 1 or version_columns[0]['name'] != 'version'
                    or version_columns[0]['type']._type_affinity is not Integer
                    or inspect(connection).get_pk_constraint('trip_invitation_schema_version')['constrained_columns'] != ['version']):
                raise ValueError('Unexpected invitation version schema')
            versions = connection.execute(text('SELECT version FROM trip_invitation_schema_version')).scalars().all()
            if versions not in ([], [1]):
                raise ValueError('Unexpected invitation schema version')
            existed = inspect(connection).has_table('trip_invitation')
            if versions and not existed:
                raise ValueError('Incomplete invitation schema')
            if not existed:
                invitation.create(connection)
            inspector = inspect(connection)
            columns = {c['name']: c for c in inspector.get_columns('trip_invitation')}
            if set(columns) != {c.name for c in invitation.columns}:
                raise ValueError('Unexpected invitation columns')
            for expected in invitation.columns:
                actual = columns[expected.name]
                if (actual['type']._type_affinity is not expected.type._type_affinity
                        or (isinstance(expected.type, String) and actual['type'].length != expected.type.length)
                        or (not expected.primary_key and actual['nullable'] != expected.nullable)):
                    raise ValueError('Unexpected invitation column definition')
            if inspector.get_pk_constraint('trip_invitation')['constrained_columns'] != ['id']:
                raise ValueError('Unexpected invitation primary key')
            foreign_keys = {(tuple(f['constrained_columns']), f['referred_table'],
                             tuple(f['referred_columns']), (f.get('options') or {}).get('ondelete', '').upper())
                            for f in inspector.get_foreign_keys('trip_invitation')}
            if foreign_keys != {(('trip_id',), 'trip', ('id',), 'CASCADE'), (('creator_id',), 'users', ('id',), 'CASCADE')}:
                raise ValueError('Unexpected invitation foreign keys')
            if not any(c['column_names'] == ['token_hash'] for c in inspector.get_unique_constraints('trip_invitation')):
                raise ValueError('Missing invitation token uniqueness')
            if not any(i['column_names'] == ['trip_id'] for i in inspector.get_indexes('trip_invitation')):
                raise ValueError('Missing invitation trip index')
            if not versions:
                connection.execute(text('INSERT INTO trip_invitation_schema_version (version) VALUES (1)'))
            connection.commit()
        except Exception:
            connection.rollback()
            raise


def main():
    url = os.environ.get('AUTH_MIGRATION_DATABASE_URL')
    if not url:
        raise SystemExit('Set AUTH_MIGRATION_DATABASE_URL')
    parsed = make_url(url)
    if parsed.get_backend_name() == 'sqlite' and (not parsed.database or not os.path.isabs(parsed.database)):
        raise SystemExit('Use an absolute SQLite path')
    engine = create_engine(url)
    try:
        migrate_trip_invitations(engine)
    finally:
        engine.dispose()


if __name__ == '__main__':
    main()
