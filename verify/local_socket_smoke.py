"""Exercise real local Socket.IO transports against an isolated temporary database."""
import os
import site
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

import requests
import socketio


def checked_response(response, expected_status, action, required_field=None):
    """Check HTTP before reading JSON; never print untrusted response content."""
    safe_errors = {
        'database_unavailable', 'origin_denied', 'csrf_or_origin_denied',
        'invalid_session', 'Token has been revoked', 'Token has expired',
        'Missing Authorization Header', 'access_denied',
    }
    if response.status_code != expected_status:
        try:
            data = response.json()
        except ValueError:
            data = None
        error = data.get('error', data.get('msg')) if isinstance(data, dict) else None
        detail = error if isinstance(error, str) and error in safe_errors else 'unrecognized or non-JSON error (redacted)'
        raise AssertionError(f'{action}: HTTP {response.status_code}, expected {expected_status}; {detail}')
    if required_field is not None:
        try:
            data = response.json()
        except ValueError:
            data = None
        if not isinstance(data, dict) or required_field not in data:
            raise AssertionError(f'{action}: HTTP {response.status_code}, missing expected field {required_field}')
        return data[required_field]


def main():
    root = Path(__file__).resolve().parent.parent
    with tempfile.TemporaryDirectory(prefix='travel-socket-test-') as directory:
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            port = probe.getsockname()[1]
        origin = 'http://localhost:5173'
        mode = 'gevent' if '--gevent' in sys.argv[1:] else 'threading'
        env = {**os.environ, 'PYTHON_DOTENV_DISABLED': '1',
               'DATABASE_URL': 'sqlite:///' + (Path(directory) / 'test.db').as_posix(),
               'JWT_SECRET_KEY': 'isolated-test-jwt-secret-at-least-32-bytes',
               'SECRET_KEY': 'isolated-test-csrf-secret', 'INVITE_CODE': 'isolated-test-invite',
               'ALLOWED_ORIGINS': origin, 'SOCKETIO_ASYNC_MODE': mode,
               'AUTH_COOKIE_SECURE': 'false', 'NO_PROXY': 'localhost,127.0.0.1'}
        setup = (f"import site; [site.addsitedir(path) for path in {site.getsitepackages()!r}]; "
                 'from app import app,initialize_local_database; initialize_local_database(app)')
        if mode == 'gevent':
            subprocess.run([sys.executable, '-c', setup], cwd=root, env=env, check=True, stdout=subprocess.DEVNULL)
            command = ['gunicorn', '-k', 'websocket_worker.OriginCheckedGeventWorker', '-w', '1',
                       '-b', f'127.0.0.1:{port}', 'app:app']
        else:
            script = setup + ('; from app import socketio; '
                              f"socketio.run(app,host='127.0.0.1',port={port},debug=False,allow_unsafe_werkzeug=True)")
            command = [getattr(sys, '_base_executable', sys.executable), '-c', script]
        server = subprocess.Popen(command, cwd=root, env=env,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        clients = []
        try:
            base = f'http://127.0.0.1:{port}'
            for _ in range(100):
                try:
                    if requests.get(base + '/api/health', timeout=.3).ok:
                        break
                except requests.RequestException:
                    if server.poll() is not None:
                        raise RuntimeError('local server exited') from None
                    time.sleep(.1)
            else:
                raise RuntimeError('local server did not start')

            def new_user(email):
                session = requests.Session()
                session.trust_env = False
                result = session.post(base + '/api/register', json={
                    'email': email, 'password': 'test-password', 'invite_code': 'isolated-test-invite'}, timeout=5)
                checked_response(result, 201, 'register')
                result = session.get(base + '/api/auth/csrf', headers={'Origin': origin}, timeout=5)
                token = checked_response(result, 200, 'CSRF bootstrap', 'csrf_token')
                headers = {'Origin': origin, 'X-CSRF-Token': token}
                result = session.post(base + '/api/login', headers=headers,
                                      json={'email': email, 'password': 'test-password'}, timeout=5)
                access_token = checked_response(result, 200, 'login', 'access_token')
                return session, headers, access_token

            owner, auth_headers, access = new_user('owner@example.invalid')
            viewer, _, viewer_access = new_user('viewer@example.invalid')
            bearer = {'Authorization': 'Bearer ' + access}
            denied = requests.get(base + '/socket.io/?EIO=4&transport=polling',
                                  headers={'Origin': 'http://localhost.evil:5173'}, timeout=5)
            assert denied.status_code == 400
            result = owner.post(base + '/api/trips', headers=bearer, json={
                'title': 'test', 'start_date': '2026-01-01', 'end_date': '2026-01-02'}, timeout=5)
            trip = checked_response(result, 201, 'create trip', 'id')
            result = owner.post(base + '/api/trips/generate-share', headers=bearer,
                                json={'trip_id': trip, 'role': 'viewer'}, timeout=5)
            invite = checked_response(result, 200, 'generate share', 'share_token')
            viewer_headers = {'Authorization': 'Bearer ' + viewer_access}
            assert viewer.post(base + '/api/trips/accept-share', headers=viewer_headers,
                               json={'share_token': invite}, timeout=5).status_code == 200

            def connect(token, transports):
                websocket_options = {'suppress_origin': True} if transports[0] == 'polling' else {'origin': origin}
                client = socketio.Client(reconnection=True, reconnection_delay=.1, reconnection_delay_max=.2,
                                         randomization_factor=0, websocket_extra_options=websocket_options)
                clients.append(client)
                client.connect(base, headers={'Origin': origin} if transports[0] == 'polling' else {},
                               auth={'token': token}, transports=transports, wait_timeout=5)
                assert client.call('join_trip', {'trip_id': trip}, timeout=5)['ok']
                return client

            poll = connect(access, ['polling'])
            assert poll.transport() == 'polling'
            poll.disconnect()
            websocket_client = connect(access, ['websocket'])
            assert websocket_client.transport() == 'websocket'
            websocket_client.disconnect()
            upgraded = connect(access, ['polling', 'websocket'])
            assert upgraded.transport() == 'websocket'
            other = connect(viewer_access, ['websocket'])
            event = threading.Event()
            other.on('itinerary_updated', lambda _data: event.set())
            assert owner.post(base + '/api/items', headers=bearer,
                              json={'trip_id': trip, 'content': 'test'}, timeout=5).status_code == 201
            assert event.wait(5)
            rejoined = threading.Event()
            other.on('connect', lambda: other.emit('join_trip', {'trip_id': trip},
                                                   callback=lambda result: rejoined.set() if result.get('ok') else None))
            other.eio.ws.sock.shutdown(socket.SHUT_RDWR)
            if not rejoined.wait(10):
                raise AssertionError(f'rejoin timeout; socket_connected={other.connected}, engine_state={other.eio.state}, transport={other.transport()}')
            event.clear()
            assert owner.post(base + '/api/items', headers=bearer,
                              json={'trip_id': trip, 'content': 'after reconnect'}, timeout=5).status_code == 201
            assert event.wait(5)
            member_change = threading.Event()
            revoked = threading.Event()
            other.on('members_updated', lambda _data: member_change.set())
            other.on('access_revoked', lambda _data: revoked.set())
            result = owner.get(base + f'/api/trips/{trip}/members', headers=bearer, timeout=5)
            members = checked_response(result, 200, 'list trip members', 'members')
            viewer_id = next(member['id'] for member in members if member['role'] == 'viewer')
            member_url = base + f'/api/trips/{trip}/members/{viewer_id}'
            assert owner.patch(member_url, headers=bearer, json={'role': 'editor'}, timeout=5).status_code == 200
            assert member_change.wait(5)
            member_change.clear()
            assert owner.patch(member_url, headers=bearer, json={'role': 'viewer'}, timeout=5).status_code == 200
            assert member_change.wait(5)
            assert viewer.post(base + '/api/items', headers=viewer_headers,
                               json={'trip_id': trip, 'content': 'denied'}, timeout=5).status_code == 403
            assert owner.delete(member_url, headers=bearer, timeout=5).status_code == 200
            assert revoked.wait(5)
            assert not other.call('join_trip', {'trip_id': trip}, timeout=5)['ok']
            event.clear()
            assert owner.post(base + '/api/items', headers=bearer,
                              json={'trip_id': trip, 'content': 'after revoke'}, timeout=5).status_code == 201
            assert not event.wait(.5)
            refreshed = owner.post(base + '/api/auth/refresh', headers=auth_headers, timeout=5)
            refreshed_token = checked_response(refreshed, 200, 'refresh session', 'access_token')
            upgraded.disconnect()
            renewed = connect(refreshed_token, ['websocket'])
            assert renewed.connected
            print(f'PASS: {mode} polling, websocket, upgrade, reconnect, sync, revoke and refreshed token')
        finally:
            for client in clients:
                if client.connected:
                    client.disconnect()
            server.terminate()
            try:
                server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait(timeout=5)


if __name__ == '__main__':
    main()
