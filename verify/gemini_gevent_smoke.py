"""Manual gevent/real Gemini SDK smoke test; all service traffic stays local.

Run on Linux with the project's production and development dependencies installed.
The mock server, worker settings and database are disposable and test-only.
"""

import io
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import requests
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
ORIGIN = 'http://localhost:5173'
RECEIPT = {
    'amount': '120.50', 'category': '購物', 'date': '2026-01-01',
    'receipt_details': {'store_name': '測試商店', 'items': [{'name': '測試商品', 'qty': 1, 'price': 125.5}],
                        'subtotal': 125.5, 'discount': -5, 'total': 120.5},
}


class MockHandler(BaseHTTPRequestHandler):
    mode = 'success'
    count = 0
    lock = threading.Lock()

    def log_message(self, *_args):
        pass

    def reply(self, status, payload):
        body = json.dumps(payload).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        if self.path != '/status':
            self.reply(404, {})
            return
        with self.lock:
            self.reply(200, {'count': self.count})

    def do_POST(self):
        if self.path == '/configure':
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            if body.get('mode') not in ('success', 'delay', 'timeout', 'error'):
                self.reply(400, {})
                return
            with self.lock:
                type(self).mode = body['mode']
                type(self).count = 0
            self.reply(200, {'ok': True})
            return
        if not self.path.endswith(':generateContent'):
            self.reply(404, {})
            return
        self.rfile.read(int(self.headers.get('Content-Length', '0')))
        with self.lock:
            type(self).count += 1
            mode = self.mode
        if mode == 'delay':
            time.sleep(4)
        elif mode == 'timeout':
            time.sleep(34)
        elif mode == 'error':
            self.reply(429, {'error': {'code': 429, 'message': 'mock quota', 'status': 'RESOURCE_EXHAUSTED'}})
            return
        self.reply(200, {'candidates': [{'content': {'role': 'model', 'parts': [{'text': json.dumps(RECEIPT)}]},
                                        'finishReason': 'STOP'}]})


def port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def check(response, status, action, field=None):
    if response.status_code != status:
        raise RuntimeError(f'{action}: HTTP {response.status_code}, expected {status}; response redacted')
    try:
        data = response.json()
    except ValueError:
        raise RuntimeError(f'{action}: HTTP {status}, invalid JSON; response redacted') from None
    if field is not None:
        if not isinstance(data, dict) or field not in data:
            raise RuntimeError(f'{action}: HTTP {status}, missing {field}; response redacted')
        return data[field]
    return data


def wait_ready(session, url, process):
    for _ in range(150):
        if process.poll() is not None:
            raise RuntimeError('test process exited during startup')
        try:
            if session.get(url, timeout=.3).status_code == 200:
                return
        except requests.RequestException:
            pass
        time.sleep(.1)
    raise RuntimeError('test process did not become ready')


def stop(process):
    if process and process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=6)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)


def main():
    if sys.platform == 'win32':
        raise RuntimeError('Gunicorn gevent smoke test requires Linux')
    with tempfile.TemporaryDirectory(prefix='travel-gemini-gevent-') as directory:
        temp = Path(directory)
        # Keep the unmodified app code and its default uploads directory inside
        # the temporary tree, including during schema initialization.
        for name in ('app.py', 'auth_backend.py'):
            shutil.copy2(ROOT / name, temp / name)
        mock_port, app_port = port(), port()
        if mock_port == app_port:
            raise RuntimeError('could not allocate distinct loopback ports')
        mock_url = f'http://127.0.0.1:{mock_port}'
        base = f'http://127.0.0.1:{app_port}'
        # Only this test worker is patched: reject any SDK HTTP request not
        # targeting the expected local server before transport is attempted.
        config = temp / 'gunicorn_config.py'
        config.write_text(f'''def post_worker_init(worker):
    import httpx
    original_send = httpx.Client.send
    original_transport = httpx.HTTPTransport.handle_request
    def validate(request):
        if request.url.scheme != "http" or request.url.host != "127.0.0.1" or request.url.port != {mock_port}:
            raise httpx.ConnectError("test transport blocked non-local destination", request=request)
    def local_only(self, request, *args, **kwargs):
        validate(request)
        return original_send(self, request, *args, **kwargs)
    def local_transport(self, request):
        validate(request)
        return original_transport(self, request)
    httpx.Client.send = local_only
    httpx.HTTPTransport.handle_request = local_transport
''', encoding='utf-8')
        wrapper = temp / 'smoke_wsgi.py'
        wrapper.write_text(f'from app import app\napp.config["UPLOAD_FOLDER"] = {str(temp / "uploads")!r}\n', encoding='utf-8')
        (temp / 'uploads').mkdir()
        env = {key: os.environ[key] for key in ('PATH', 'SYSTEMROOT', 'HOME', 'LANG', 'LC_ALL') if key in os.environ}
        env.update({'PYTHONPATH': os.pathsep.join((str(temp), str(ROOT))), 'PYTHON_DOTENV_DISABLED': '1',
                    'DATABASE_URL': 'sqlite:///' + (temp / 'test.db').as_posix(),
                    'JWT_SECRET_KEY': 'test-only-jwt-secret-at-least-32-bytes',
                    'SECRET_KEY': 'test-only-session-secret', 'INVITE_CODE': 'test-only-invite',
                    'ALLOWED_ORIGINS': ORIGIN, 'AUTH_COOKIE_SECURE': 'false', 'SOCKETIO_ASYNC_MODE': 'gevent',
                    'GEMINI_API_KEY': 'fake-local-only-key', 'GOOGLE_GEMINI_BASE_URL': mock_url,
                    'NO_PROXY': '127.0.0.1,localhost', 'no_proxy': '127.0.0.1,localhost'})
        subprocess.run([sys.executable, '-c', 'from app import app, initialize_local_database; initialize_local_database(app)'],
                       cwd=temp, env=env, check=True, stdout=subprocess.DEVNULL)
        mock = worker = None
        session = requests.Session()
        session.trust_env = False
        try:
            mock = subprocess.Popen([sys.executable, str(Path(__file__).resolve()), '--mock', str(mock_port)],
                                    cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            wait_ready(session, mock_url + '/status', mock)
            worker = subprocess.Popen([str(Path(sys.executable).parent / 'gunicorn'), '-c', str(config),
                                       '-k', 'websocket_worker.OriginCheckedGeventWorker', '-w', '1',
                                       '--timeout', '45', '-b', f'127.0.0.1:{app_port}', 'smoke_wsgi:app'],
                                      cwd=temp, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            wait_ready(session, base + '/api/health', worker)
            check(session.get(base + '/api/ready', timeout=5), 200, 'readiness')
            check(session.post(base + '/api/register', json={'email': 'smoke@example.invalid',
                  'password': 'test-password', 'invite_code': 'test-only-invite'}, timeout=5), 201, 'register')
            csrf = check(session.get(base + '/api/auth/csrf', headers={'Origin': ORIGIN}, timeout=5),
                         200, 'csrf', 'csrf_token')
            token = check(session.post(base + '/api/login', headers={'Origin': ORIGIN, 'X-CSRF-Token': csrf},
                          json={'email': 'smoke@example.invalid', 'password': 'test-password'}, timeout=5),
                          200, 'login', 'access_token')
            headers = {'Authorization': 'Bearer ' + token}
            image = io.BytesIO()
            Image.new('RGB', (2, 2), 'white').save(image, format='PNG')
            png = image.getvalue()

            def scan():
                with requests.Session() as client:
                    client.trust_env = False
                    return client.post(base + '/api/scan-receipt', headers=headers,
                                       files={'receipt_image': ('synthetic.png', png, 'image/png')}, timeout=42)

            for mode, expected in (('success', 200), ('delay', 200), ('error', 429), ('timeout', 504)):
                check(session.post(mock_url + '/configure', json={'mode': mode}, timeout=5), 200, 'configure mock')
                outcome = {}
                started = time.monotonic()

                def run_scan(outcome=outcome):
                    try:
                        outcome['response'] = scan()
                    except requests.RequestException:
                        outcome['error'] = 'scan request failed or exceeded 42 seconds'

                thread = threading.Thread(target=run_scan, daemon=True)
                thread.start()
                deadline = time.monotonic() + 10
                while time.monotonic() < deadline:
                    count = check(session.get(mock_url + '/status', timeout=2), 200, 'mock status', 'count')
                    if count:
                        break
                    if not thread.is_alive():
                        raise RuntimeError(f'{mode}: scan finished before reaching mock server')
                    time.sleep(.05)
                else:
                    raise RuntimeError(f'{mode}: mock request did not arrive')
                if mode in ('delay', 'timeout'):
                    if not thread.is_alive():
                        raise RuntimeError(f'{mode}: scan already finished before concurrency measurement')
                    measured = time.monotonic()
                    check(session.get(base + '/api/health', timeout=2), 200, f'{mode} concurrent health')
                    latency = time.monotonic() - measured
                    if latency >= 2 or not thread.is_alive():
                        raise RuntimeError(f'{mode}: health blocked or scan finished during measurement')
                    print(f'PASS: {mode} concurrent health {latency:.3f}s while scan pending', flush=True)
                thread.join(timeout=42)
                if thread.is_alive() or 'error' in outcome:
                    raise RuntimeError(f'{mode}: scan did not complete within deadline')
                result = check(outcome['response'], expected, mode)
                elapsed = time.monotonic() - started
                if expected == 200 and result != RECEIPT:
                    raise RuntimeError(f'{mode}: receipt response did not match expected synthetic data')
                count = check(session.get(mock_url + '/status', timeout=2), 200, 'mock status', 'count')
                if count != 1:
                    raise RuntimeError(f'{mode}: unexpected SDK request count {count}')
                if mode == 'timeout' and not 28 <= elapsed <= 40:
                    raise RuntimeError(f'timeout: unexpected elapsed time {elapsed:.3f}s')
                if worker.poll() is not None:
                    raise RuntimeError(f'{mode}: worker exited')
                check(session.get(base + '/api/health', timeout=2), 200, f'{mode} health after scan')
                print(f'PASS: {mode} HTTP {expected}, {elapsed:.3f}s, SDK requests={count}', flush=True)
            print('PASS: real SDK, local mock HTTP and gevent worker', flush=True)
        finally:
            session.close()
            stop(worker)
            stop(mock)


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == '--mock':
        ThreadingHTTPServer(('127.0.0.1', int(sys.argv[2])), MockHandler).serve_forever()
    else:
        main()
