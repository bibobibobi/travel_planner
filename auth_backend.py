"""Authentication sessions and rotating opaque refresh credentials."""

import hashlib
import hmac
import secrets
import time
from datetime import timedelta

from flask import current_app, jsonify, request
from flask_jwt_extended import create_access_token
from itsdangerous import BadSignature, URLSafeTimedSerializer
from sqlalchemy import Index, update
from werkzeug.security import check_password_hash

SESSION_SECONDS = 14 * 24 * 60 * 60
RETENTION_SECONDS = 30 * 24 * 60 * 60
COOKIE_PATH = '/api/auth/'


def install_auth(db, jwt, api, socketio, User):
    class AuthSession(db.Model):
        __tablename__ = 'auth_session'
        id = db.Column(db.String(64), primary_key=True)
        user_id = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='CASCADE'), nullable=False)
        created_at = db.Column(db.BigInteger, nullable=False)
        expires_at = db.Column(db.BigInteger, nullable=False)
        revoked_at = db.Column(db.BigInteger)
        __table_args__ = (Index('ix_auth_session_user_id', 'user_id'),
                          Index('ix_auth_session_expires_at', 'expires_at'))

    class RefreshToken(db.Model):
        __tablename__ = 'refresh_token'
        token_hash = db.Column(db.String(64), primary_key=True)
        session_id = db.Column(db.String(64), db.ForeignKey('auth_session.id', ondelete='CASCADE'), nullable=False)
        generation = db.Column(db.Integer, nullable=False)
        created_at = db.Column(db.BigInteger, nullable=False)
        expires_at = db.Column(db.BigInteger, nullable=False)
        used_at = db.Column(db.BigInteger)
        __table_args__ = (Index('ix_refresh_token_session_id', 'session_id'),
                          Index('ix_refresh_token_expires_at', 'expires_at'),
                          Index('uq_refresh_token_generation', 'session_id', 'generation', unique=True))

    def valid_session(session_id, identity):
        if not isinstance(session_id, str) or not isinstance(identity, str):
            return False
        session = db.session.get(AuthSession, session_id)
        return bool(session and str(session.user_id) == identity and session.revoked_at is None
                    and session.expires_at > int(time.time()))

    @jwt.token_in_blocklist_loader
    def check_session(_header, claims):
        return not valid_session(claims.get('sid'), claims.get('sub'))

    def origin_ok():
        return request.headers.get('Origin') in current_app.config['ALLOWED_ORIGINS']

    def csrf_serializer():
        return URLSafeTimedSerializer(current_app.config['SECRET_KEY'], salt='auth-csrf-v1')

    def csrf_ok():
        cookie = request.cookies.get('auth_csrf', '')
        header = request.headers.get('X-CSRF-Token', '')
        if (not cookie or not header or not cookie.isascii() or not header.isascii()
                or len(cookie) > 1024 or len(header) > 1024
                or not hmac.compare_digest(cookie, header)):
            return False
        try:
            csrf_serializer().loads(cookie, max_age=3600)
            return True
        except BadSignature:
            return False

    def guard():
        return origin_ok() and csrf_ok()

    def cookie_options():
        return {'secure': current_app.config['AUTH_COOKIE_SECURE'], 'httponly': True,
                'samesite': 'Lax', 'path': COOKIE_PATH}

    def digest(token):
        return hashlib.sha256(token.encode('ascii')).hexdigest()

    def issue_access(session):
        return create_access_token(identity=str(session.user_id), additional_claims={'sid': session.id},
                                   expires_delta=timedelta(minutes=20))

    def set_refresh(response, raw, expires_at, now):
        response.set_cookie('refresh_token', raw, max_age=max(0, expires_at - now), **cookie_options())

    def disconnect_session(session_id):
        registry = current_app.extensions['socket_auth_registry']
        with registry['lock']:
            affected = [sid for sid, state in registry['sids'].items() if state.get('session_id') == session_id]
            for sid in affected:
                socketio.server.disconnect(sid, namespace='/')
                registry['sids'].pop(sid, None)

    def revoke_session(session, now):
        # Serialize commit with in-process protected broadcasts and room joins.
        registry = current_app.extensions['socket_auth_registry']
        with registry['lock']:
            session.revoked_at = now
            db.session.commit()
            disconnect_session(session.id)

    def begin_write():
        if db.session.get_bind().dialect.name == 'sqlite':
            db.session.execute(db.text('BEGIN IMMEDIATE'))

    @api.route('/api/auth/csrf', methods=['GET', 'POST'])
    def csrf_bootstrap():
        if not origin_ok():
            return jsonify(error='origin_denied'), 403
        token = csrf_serializer().dumps(secrets.token_urlsafe(32))
        response = jsonify(csrf_token=token)
        response.set_cookie('auth_csrf', token, max_age=3600, secure=current_app.config['AUTH_COOKIE_SECURE'],
                            httponly=True, samesite='Lax', path='/api/')
        response.headers['Cache-Control'] = 'no-store'
        return response

    @api.route('/api/login', methods=['POST'])
    def login():
        if not guard():
            return jsonify(error='csrf_or_origin_denied'), 403
        data = request.get_json(silent=True) or {}
        user = User.query.filter_by(email=data.get('email')).first()
        if not user or not isinstance(data.get('password'), str) or not check_password_hash(user.password_hash, data['password']):
            return jsonify(error='帳號或密碼錯誤'), 401
        now = int(time.time())
        session = AuthSession(id=secrets.token_hex(32), user_id=user.id, created_at=now,
                              expires_at=now + SESSION_SECONDS)
        raw = secrets.token_urlsafe(48)
        db.session.add(session)
        db.session.add(RefreshToken(token_hash=digest(raw), session_id=session.id, generation=0,
                                    created_at=now, expires_at=session.expires_at))
        db.session.commit()
        response = jsonify(message='登入成功！', access_token=issue_access(session))
        response.headers['Cache-Control'] = 'no-store'
        set_refresh(response, raw, session.expires_at, now)
        return response

    @api.route('/api/auth/refresh', methods=['POST'])
    def refresh():
        if not guard():
            return jsonify(error='csrf_or_origin_denied'), 403
        raw = request.cookies.get('refresh_token', '')
        if not raw or not raw.isascii() or len(raw) > 256:
            return jsonify(error='invalid_session'), 401
        begin_write()
        token = db.session.get(RefreshToken, digest(raw))
        if not token:
            db.session.rollback()
            return jsonify(error='invalid_session'), 401
        session = db.session.query(AuthSession).filter_by(id=token.session_id).with_for_update().one_or_none()
        db.session.refresh(token)
        now = int(time.time())
        if not session or session.revoked_at is not None or session.expires_at <= now or token.expires_at <= now:
            db.session.rollback()
            return jsonify(error='invalid_session'), 401
        if token.used_at is not None:
            revoke_session(session, now)
            return jsonify(error='invalid_session'), 401
        result = db.session.execute(update(RefreshToken).where(RefreshToken.token_hash == token.token_hash,
                                    RefreshToken.used_at.is_(None)).values(used_at=now))
        if result.rowcount != 1:
            db.session.rollback()
            return jsonify(error='retry'), 409
        new_raw = secrets.token_urlsafe(48)
        db.session.add(RefreshToken(token_hash=digest(new_raw), session_id=session.id,
                                    generation=token.generation + 1, created_at=now, expires_at=session.expires_at))
        access = issue_access(session)
        db.session.commit()
        response = jsonify(access_token=access)
        response.headers['Cache-Control'] = 'no-store'
        set_refresh(response, new_raw, session.expires_at, now)
        return response

    @api.route('/api/auth/logout', methods=['POST'])
    def logout():
        if not guard():
            return jsonify(error='csrf_or_origin_denied'), 403
        raw = request.cookies.get('refresh_token', '')
        if raw and raw.isascii() and len(raw) <= 256:
            begin_write()
            token = db.session.get(RefreshToken, digest(raw))
            if token:
                session = db.session.query(AuthSession).filter_by(id=token.session_id).with_for_update().one_or_none()
                if session:
                    revoke_session(session, int(time.time()))
        response = jsonify(message='已登出')
        response.delete_cookie('refresh_token', **cookie_options())
        response.headers['Cache-Control'] = 'no-store'
        return response

    def cleanup_expired(now=None):
        """Keep the entire token family for 30 days after absolute session expiry."""
        cutoff = int(time.time() if now is None else now) - RETENTION_SECONDS
        expired = db.session.query(AuthSession.id).filter(AuthSession.expires_at <= cutoff)
        db.session.query(RefreshToken).filter(RefreshToken.session_id.in_(expired)).delete(synchronize_session=False)
        db.session.query(AuthSession).filter(AuthSession.expires_at <= cutoff).delete(synchronize_session=False)
        db.session.commit()

    return AuthSession, RefreshToken, valid_session, cleanup_expired
