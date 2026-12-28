"""Exercise a real WebSocket connection against the production worker."""

import json
import os
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

import requests
import socketio
import websocket

ALLOWED_ORIGIN = 'http://localhost:5173'


def login(base, credentials):
    # Each account needs its own CSRF cookie paired with the bootstrap header.
    with requests.Session() as session:
        session.trust_env = False
        headers = {"Origin": ALLOWED_ORIGIN}
        csrf = session.get(base + "/api/auth/csrf", headers=headers, timeout=5)
        csrf.raise_for_status()
        denied = session.post(base + "/api/login", json=credentials, headers=headers, timeout=5)
        assert denied.status_code == 403 and denied.json()["error"] == "csrf_or_origin_denied"
        headers["X-CSRF-Token"] = csrf.json()["csrf_token"]
        response = session.post(base + "/api/login", json=credentials, headers=headers, timeout=5)
        response.raise_for_status()
        return response.json()["access_token"]


def short_lived_token(token, env):
    # Pass the login token over stdin, never in the command line or logs.
    script = """
import sys
from datetime import timedelta
from flask_jwt_extended import create_access_token, verify_jwt_in_request
from app import app

with app.test_request_context(headers={"Authorization": "Bearer " + sys.stdin.read()}):
    _, claims = verify_jwt_in_request(locations=["headers"])
    print(create_access_token(identity=claims["sub"], additional_claims={"sid": claims["sid"]},
                              expires_delta=timedelta(seconds=3)))
"""
    return subprocess.check_output([sys.executable, "-c", script], input=token, text=True, env=env).strip()


def main():
    with tempfile.TemporaryDirectory(prefix="travel-websocket-") as directory:
        env = {
            **os.environ,
            "DATABASE_URL": "sqlite:///" + (Path(directory) / "test.db").as_posix(),
            "PYTHON_DOTENV_DISABLED": "1",
            "JWT_SECRET_KEY": secrets.token_hex(32),
            "SECRET_KEY": secrets.token_hex(32),
            "INVITE_CODE": secrets.token_urlsafe(24),
            "ALLOWED_ORIGINS": ALLOWED_ORIGIN,
            "AUTH_COOKIE_SECURE": "false",  # Loopback HTTP only.
            "SOCKETIO_ASYNC_MODE": "gevent",
        }
        run_smoke(env)


def run_smoke(env):
    subprocess.run(
        [sys.executable, "-c", "from app import app, initialize_local_database; initialize_local_database(app)"],
        check=True, env=env,
    )
    server = subprocess.Popen(
        [
            "gunicorn", "-k", "websocket_worker.OriginCheckedGeventWorker",
            "-w", "1", "--graceful-timeout", "2", "-b", "127.0.0.1:5001", "app:app",
        ],
        env=env,
    )
    allowed_origin = ALLOWED_ORIGIN
    denied_origin = 'http://localhost.evil:5173'
    def make_client(origin=allowed_origin):
        return socketio.Client(reconnection=False, websocket_extra_options={'origin': origin})
    client = make_client()
    outsider = make_client()
    outsider_second = make_client()
    short = make_client()
    received = threading.Event()
    leaked = threading.Event()
    client.on("itinerary_updated", lambda _data: received.set())
    outsider.on("itinerary_updated", lambda _data: leaked.set())
    try:
        for _ in range(100):
            if server.poll() is not None:
                raise RuntimeError("Gunicorn exited before becoming ready")
            try:
                requests.get("http://127.0.0.1:5001/", timeout=1).raise_for_status()
                break
            except requests.RequestException:
                time.sleep(0.1)
        else:
            raise RuntimeError("Gunicorn did not become ready")

        base = "http://127.0.0.1:5001"
        health = requests.get(base + '/api/health', timeout=5)
        assert health.status_code == 200 and health.json() == {'status': 'ok'}
        ready = requests.get(base + '/api/ready', timeout=5)
        assert ready.status_code == 200 and ready.json() == {'status': 'ready', 'database': 'ok'}
        empty_polling = requests.get(base + '/socket.io/?EIO=4&transport=polling',
                                     headers={'Origin': ''}, timeout=5)
        assert empty_polling.status_code == 403
        for origin_header in (b'Origin:\r\n', b'Origin: \r\n', b'Origin: null\r\n',
                              b'Origin: http://localhost.evil:5173\r\n'):
            request = (b'GET /socket.io/?EIO=4&transport=websocket HTTP/1.1\r\n'
                       b'Host: 127.0.0.1:5001\r\nUpgrade: websocket\r\n'
                       b'Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\n'
                       b'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' + origin_header + b'\r\n')
            with socket.create_connection(('127.0.0.1', 5001), timeout=5) as connection:
                connection.sendall(request)
                status = connection.recv(1024).split(b'\r\n', 1)[0]
                assert status.startswith(b'HTTP/1.1 403 '), status
        no_origin_anonymous = socketio.Client(reconnection=False, websocket_extra_options={'suppress_origin': True})
        try:
            no_origin_anonymous.connect(base, transports=['websocket'], wait_timeout=5)
        except socketio.exceptions.ConnectionError:
            pass
        else:
            no_origin_anonymous.disconnect()
            raise AssertionError('Anonymous client without Origin was accepted')
        anonymous = make_client()
        try:
            anonymous.connect(base, transports=["websocket"], wait_timeout=5)
        except socketio.exceptions.ConnectionError:
            pass
        else:
            anonymous.disconnect()
            raise AssertionError("Anonymous connection was accepted")
        credentials = {"email": "verify@example.invalid", "password": "test-password"}
        response = requests.post(base + "/api/register", json={**credentials, "invite_code": env["INVITE_CODE"]}, timeout=5)
        response.raise_for_status()
        token = login(base, credentials)
        headers = {"Authorization": "Bearer " + token}
        other_credentials = {"email": "other@example.invalid", "password": "test-password"}
        response = requests.post(base + "/api/register", json={**other_credentials, "invite_code": env["INVITE_CODE"]}, timeout=5)
        response.raise_for_status()
        other_token = login(base, other_credentials)
        response = requests.post(base + "/api/trips", headers=headers, json={"title": "test", "start_date": "2026-01-01", "end_date": "2026-01-02"}, timeout=5)
        response.raise_for_status()
        trip_id = response.json()["id"]
        no_origin = socketio.Client(reconnection=False, websocket_extra_options={'suppress_origin': True})
        no_origin.connect(base, auth={'token': token}, transports=['websocket'], wait_timeout=5)
        assert no_origin.call('join_trip', {'trip_id': trip_id}, timeout=5)['ok']
        no_origin.disconnect()
        try:
            unexpected = websocket.create_connection(
                'ws://127.0.0.1:5001/socket.io/?EIO=4&transport=websocket',
                origin=denied_origin, timeout=5)
        except websocket.WebSocketBadStatusException as error:
            assert error.status_code == 403
        else:
            unexpected.close()
            raise AssertionError('Disallowed origin received WebSocket HTTP 101')
        polling_open = requests.get(base + '/socket.io/?EIO=4&transport=polling',
                                    headers={'Origin': allowed_origin}, timeout=5)
        polling_open.raise_for_status()
        polling_sid = json.loads(polling_open.text[1:])['sid']
        try:
            unexpected = websocket.create_connection(
                f'ws://127.0.0.1:5001/socket.io/?EIO=4&transport=websocket&sid={polling_sid}',
                origin=denied_origin, timeout=5)
        except websocket.WebSocketBadStatusException as error:
            assert error.status_code == 403
        else:
            unexpected.close()
            raise AssertionError('Disallowed origin upgraded an existing polling session')
        polling = make_client()
        polling.connect(base, headers={'Origin': allowed_origin}, auth={'token': token}, transports=['polling'], wait_timeout=5)
        assert polling.transport() == 'polling'
        assert polling.call('join_trip', {'trip_id': trip_id}, timeout=5)['ok']
        polling.disconnect()
        upgraded = socketio.Client(reconnection=False, websocket_extra_options={'suppress_origin': True})
        upgraded.connect(base, headers={'Origin': allowed_origin}, auth={'token': token}, transports=['polling', 'websocket'], wait_timeout=5)
        assert upgraded.transport() == 'websocket'
        upgraded.disconnect()
        for transport in ('polling', 'websocket'):
            denied = make_client(denied_origin)
            try:
                request_headers = {'Origin': denied_origin} if transport == 'polling' else {}
                denied.connect(base, headers=request_headers, auth={'token': token}, transports=[transport], wait_timeout=5)
            except socketio.exceptions.ConnectionError:
                pass
            else:
                denied.disconnect()
                raise AssertionError(f'Disallowed origin accepted over {transport}')
        client.connect(base, auth={"token": token}, transports=["websocket"], wait_timeout=5)
        assert client.transport() == "websocket"
        outsider.connect(base, auth={"token": other_token}, transports=["websocket"], wait_timeout=5)
        assert client.call("join_trip", {"trip_id": trip_id}, timeout=5) == {"ok": True, "trip_id": trip_id}
        assert outsider.call("join_trip", {"trip_id": trip_id}, timeout=5) == {"ok": False, "error": "access_denied"}
        response = requests.post(base + "/api/items", headers=headers, json={"trip_id": trip_id, "content": "test"}, timeout=5)
        response.raise_for_status()
        if not received.wait(5):
            raise AssertionError("WebSocket client did not receive itinerary event")
        if leaked.wait(0.5):
            raise AssertionError("Unauthorized client received itinerary event")
        response = requests.post(base + "/api/trips/generate-share", headers=headers,
                                 json={"trip_id": trip_id, "role": "viewer"}, timeout=5)
        response.raise_for_status()
        response = requests.post(base + "/api/trips/accept-share",
                                 headers={"Authorization": "Bearer " + other_token},
                                 json={"share_token": response.json()["share_token"]}, timeout=5)
        response.raise_for_status()
        outsider_second.connect(base, auth={"token": other_token}, transports=["websocket"], wait_timeout=5)
        for connection in (outsider, outsider_second):
            assert connection.call("join_trip", {"trip_id": trip_id}, timeout=5)["ok"]
        removed = threading.Event()
        outsider_second.on("itinerary_updated", lambda _data: removed.set())
        response = requests.delete(base + f"/api/trips/{trip_id}",
                                   headers={"Authorization": "Bearer " + other_token}, timeout=5)
        response.raise_for_status()
        received.clear()
        response = requests.post(base + "/api/items", headers=headers,
                                 json={"trip_id": trip_id, "content": "after exit"}, timeout=5)
        response.raise_for_status()
        assert received.wait(5)
        assert not leaked.wait(0.5) and not removed.wait(0.5)

        short_token = short_lived_token(token, env)
        short.connect(base, auth={"token": short_token}, transports=["websocket"], wait_timeout=5)
        assert short.call("join_trip", {"trip_id": trip_id}, timeout=5)["ok"]
        short_received = threading.Event()
        short.on("itinerary_updated", lambda _data: short_received.set())
        deadline = time.monotonic() + 6
        while short.connected and time.monotonic() < deadline:
            time.sleep(0.05)
        assert not short.connected
        received.clear()
        response = requests.post(base + "/api/items", headers=headers,
                                 json={"trip_id": trip_id, "content": "after expiry"}, timeout=5)
        response.raise_for_status()
        assert received.wait(5) and not short_received.wait(0.5)
        print("PASS: real websocket transport and room event")
    finally:
        for connection in (short, outsider_second):
            if connection.connected:
                connection.disconnect()
        if outsider.connected:
            outsider.disconnect()
        if client.connected:
            client.disconnect()
        server.terminate()
        try:
            server.wait(timeout=10)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait(timeout=5)


if __name__ == "__main__":
    main()
