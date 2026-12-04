"""Manually query Gemini and optionally test a non-sensitive receipt image."""
import argparse
import io
import os
import sys
from pathlib import Path

import httpx
from dotenv import dotenv_values
from google import genai
from google.genai import errors, types

ROOT = Path(__file__).resolve().parent.parent


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--image', type=Path, help='An image with no personal information')
    parser.add_argument('--expected-total', type=float, help='Known total on the test receipt')
    args = parser.parse_args()
    values = dotenv_values(ROOT / '.env.local', interpolate=False)
    key = values.get('GEMINI_API_KEY')
    if not key:
        print('GEMINI_API_KEY is missing in .env.local')
        return 1
    model = values.get('GEMINI_RECEIPT_MODEL') or 'gemini-3.5-flash-lite'
    try:
        with genai.Client(api_key=key, http_options=types.HttpOptions(timeout=30000)) as client:
            names = {item.name.removeprefix('models/') for item in client.models.list()}
            for name in ('gemini-1.5-flash', model):
                print(f'{name}: {"available" if name in names else "not listed"}')
            if args.image:
                # A local request context exercises the production scan function without
                # accessing a database; authentication remains covered by automated tests.
                os.environ.update({'PYTHON_DOTENV_DISABLED': '1', 'DATABASE_URL': 'sqlite://',
                                   'JWT_SECRET_KEY': 'local-verification-only-key',
                                   'SECRET_KEY': 'local-verification-only-key',
                                   'GEMINI_API_KEY': key, 'GEMINI_RECEIPT_MODEL': model,
                                   'SOCKETIO_ASYNC_MODE': 'threading'})
                sys.path.insert(0, str(ROOT))
                from app import app, scan_receipt
                with app.test_request_context('/api/scan-receipt', method='POST',
                                              data={'receipt_image': (io.BytesIO(args.image.read_bytes()),
                                                                      args.image.name)}):
                    response, status = scan_receipt.__wrapped__()
                    print(f'Application receipt scan: HTTP {status}')
                    if status != 200:
                        print(f"Application error: {response.get_json().get('error', 'unknown')}")
                        return 1
                    result = response.get_json()
                    if args.expected_total is not None:
                        matches = result['receipt_details']['total'] == args.expected_total
                        print(f'Expected total: {"matched" if matches else "did not match"}')
                        if not matches:
                            return 1
                    print('Image input and full application schema: succeeded')
    except errors.APIError as exc:
        print(f'Gemini API error status: {exc.code}')
        return 1
    except (httpx.RequestError, OSError, ValueError, TypeError):
        print('Verification failed: network, image or response error.')
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
