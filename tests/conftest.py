import os
import secrets
import time

import pytest
from flask.testing import FlaskClient
from flask_jwt_extended import create_access_token

# Set these before importing app.py so its module-level app instance never
# connects to a developer's PostgreSQL database during a test run.
os.environ["PYTHON_DOTENV_DISABLED"] = "1"
os.environ["DATABASE_URL"] = "sqlite://"
os.environ["ALLOWED_ORIGINS"] = ""
os.environ["JWT_SECRET_KEY"] = "test-jwt-secret-key-with-32-bytes"
os.environ["SECRET_KEY"] = "test-flask-secret"
os.environ["INVITE_CODE"] = "test-invite-code"
os.environ["GEMINI_API_KEY"] = "test-gemini-api-key"
os.environ["FXRATES_API_KEY"] = "test-fx-rates-api-key"

from app import AuthSession, create_app, db

TEST_ORIGIN = 'http://localhost:5173'


class AuthenticatedTestClient(FlaskClient):
    """Use the real CSRF bootstrap for legacy helpers that submit login requests."""

    def post(self, path, *args, **kwargs):
        if path == '/api/login' and 'headers' not in kwargs:
            bootstrap = self.get('/api/auth/csrf', headers={'Origin': TEST_ORIGIN})
            kwargs['headers'] = {'Origin': TEST_ORIGIN, 'X-CSRF-Token': bootstrap.json['csrf_token']}
        return super().post(path, *args, **kwargs)


def session_access_token(identity, **kwargs):
    now = int(time.time())
    sid = secrets.token_hex(32)
    if isinstance(identity, str) and identity.isascii() and identity.isdecimal() and int(identity) > 0:
        session = AuthSession(id=sid, user_id=int(identity), created_at=now, expires_at=now + 86400)
        db.session.add(session)
        db.session.commit()
    return create_access_token(identity=identity, additional_claims={'sid': sid}, **kwargs)


@pytest.fixture
def test_database_uri():
    return "sqlite://"


@pytest.fixture
def app(tmp_path, test_database_uri):
    app = create_app(
        {
            "TESTING": True,
            "SQLALCHEMY_DATABASE_URI": test_database_uri,
            "UPLOAD_FOLDER": str(tmp_path / "uploads"),
            "JWT_SECRET_KEY": "test-jwt-secret-key-with-32-bytes",
            "SECRET_KEY": "test-flask-secret",
            "SOCKETIO_ASYNC_MODE": "threading",
            "ALLOWED_ORIGINS": TEST_ORIGIN,
            "AUTH_COOKIE_SECURE": False,
        }
    )

    with app.app_context():
        db.create_all()

    yield app

    with app.app_context():
        db.session.remove()
        db.drop_all()


@pytest.fixture
def client(app):
    app.test_client_class = AuthenticatedTestClient
    return app.test_client()
