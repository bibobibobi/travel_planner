"""Start the local development server using only a workspace SQLite database."""
import os
import sys
from pathlib import Path
from urllib.parse import urlsplit

from dotenv import dotenv_values
from sqlalchemy.engine import make_url
from sqlalchemy.exc import ArgumentError

ROOT = Path(__file__).resolve().parent.parent


def local_configuration(path=ROOT / '.env.local'):
    if not path.is_file() or path.is_symlink():
        raise ValueError('Missing or unsafe .env.local')
    values = dotenv_values(path, interpolate=False)
    if values.get('LOCAL_SQLITE_TEST_DATABASE', '').lower() != 'true':
        raise ValueError('Set LOCAL_SQLITE_TEST_DATABASE=true only after confirming the database is disposable local test data')
    database_url = values.get('DATABASE_URL')
    if not database_url:
        raise ValueError('DATABASE_URL must be specified in .env.local')
    if any(not values.get(key) or '${' in values[key]
           for key in ('JWT_SECRET_KEY', 'SECRET_KEY', 'INVITE_CODE', 'ALLOWED_ORIGINS')):
        raise ValueError('Required local authentication and origin settings must be specified in .env.local')
    origins = [item.strip() for item in values['ALLOWED_ORIGINS'].split(',') if item.strip()]
    if not origins or any(urlsplit(origin).scheme not in ('http', 'https')
                          or urlsplit(origin).hostname not in ('localhost', '127.0.0.1', '::1')
                          or urlsplit(origin).path or urlsplit(origin).query or urlsplit(origin).fragment
                          or urlsplit(origin).username or urlsplit(origin).password for origin in origins):
        raise ValueError('ALLOWED_ORIGINS must contain only local browser origins')
    try:
        url = make_url(database_url)
        if (url.drivername != 'sqlite' or url.host or url.query or not url.database
                or url.database == ':memory:' or url.database.startswith('file:')):
            raise ValueError
        candidate = Path(url.database)
        if not candidate.is_absolute():
            candidate = ROOT / 'instance' / candidate
        if candidate.is_symlink():
            raise ValueError
        candidate = candidate.resolve(strict=False)
        if not candidate.is_relative_to(ROOT.resolve()) or candidate.suffix.lower() not in ('.db', '.sqlite', '.sqlite3'):
            raise ValueError
        if not any(marker in candidate.stem.lower() for marker in ('test', 'local', 'dev')):
            raise ValueError
        if any(marker in candidate.stem.lower() for marker in ('prod', 'production', 'live')):
            raise ValueError
        if candidate.exists() and (not candidate.is_file() or candidate.stat().st_nlink != 1):
            raise ValueError
    except (ArgumentError, ValueError, TypeError, OSError) as error:
        raise ValueError('DATABASE_URL must identify a local test/dev SQLite file inside the workspace') from error
    return values


def main():
    try:
        values = local_configuration()
    except ValueError as error:
        print(str(error), file=sys.stderr)
        return 1
    for key in ('DATABASE_URL', 'JWT_SECRET_KEY', 'SECRET_KEY', 'INVITE_CODE', 'GEMINI_API_KEY',
                'FXRATES_API_KEY', 'ALLOWED_ORIGINS', 'AUTH_COOKIE_SECURE'):
        os.environ.pop(key, None)
    for key, value in values.items():
        if value is not None:
            os.environ[key] = value
    os.environ['PYTHON_DOTENV_DISABLED'] = '1'
    os.environ['SOCKETIO_ASYNC_MODE'] = 'threading'
    os.environ['AUTH_COOKIE_SECURE'] = 'false'
    sys.path.insert(0, str(ROOT))
    from app import app, initialize_local_database, socketio

    initialize_local_database(app)
    print('Local server: threading, http://127.0.0.1:5001; restart after Python changes', flush=True)
    socketio.run(app, host='127.0.0.1', port=5001, debug=False, use_reloader=False, allow_unsafe_werkzeug=True)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
