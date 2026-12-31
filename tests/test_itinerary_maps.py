import io
import os
import socket
import ssl
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from unittest.mock import MagicMock, Mock

import pytest
from conftest import TEST_ORIGIN, AuthenticatedTestClient
from sqlalchemy import inspect, text
from sqlalchemy.engine import make_url
from test_trip_content_access import create_trip, register_and_login, share_trip

from app import create_app, db, initialize_local_database
from scripts.migrate_pending_map import migrate_pending_map

SHORT = 'https://maps.app.goo.gl/Test123'
FULL = 'https://www.google.com/maps/place/Tokyo+Tower/@35,139,15z'


@pytest.fixture
def pending_item(client):
    owner = register_and_login(client, 'owner@example.test')
    trip = create_trip(client, owner)
    response = client.post('/api/items', headers=owner, json={'trip_id': trip, 'content': SHORT, 'map_url': SHORT})
    assert response.status_code == 201
    return owner, trip, '/api/items/' + response.json['id'], response.json['pending_map_token']


@pytest.fixture
def itinerary(pending_item):
    return pending_item[:3]


@pytest.fixture
def redirects(monkeypatch):
    dns = Mock(return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('8.8.8.8', 443))])
    monkeypatch.setattr(socket, 'getaddrinfo', dns)
    connect = MagicMock()
    connect.return_value.__enter__.return_value = connect.return_value
    monkeypatch.setattr(socket, 'socket', connect)
    tls = Mock()
    monkeypatch.setattr(ssl, 'create_default_context', Mock(return_value=tls))

    def reply(target):
        return io.BytesIO(f'HTTP/1.1 302 Found\r\nLocation: {target}\r\n\r\n'.encode())

    tls.wrap_socket.return_value.makefile.side_effect = [reply(FULL)]
    return dns, connect, tls, reply


def test_short_map_resolves_without_writing_until_confirmed(client, itinerary, redirects):
    owner, trip, item = itinerary
    response = client.post(item + '/resolve-map', headers=owner, json={'url': SHORT})
    assert response.status_code == 200 and response.json['url'] == FULL
    dns, connect, tls, _ = redirects
    dns.assert_called_once()
    connect.return_value.connect.assert_called_once_with(('8.8.8.8', 443))
    assert tls.wrap_socket.call_args.kwargs['server_hostname'] == 'maps.app.goo.gl'
    assert client.get(f'/api/items?trip_id={trip}', headers=owner).json[0]['content'] == SHORT
    assert client.put(item, headers=owner, json={'expected_map_url': SHORT, 'content': 'Tokyo Tower'}).status_code == 200
    saved = client.get(f'/api/items?trip_id={trip}', headers=owner).json[0]
    assert saved['content'] == 'Tokyo Tower' and saved['map_url'] == SHORT and saved['category'] == '景點'


@pytest.mark.parametrize('url', ['https://127.0.0.1/', 'https://maps.app.goo.gl.example.org/x',
                                'https://maps.app.goo.gl@localhost/x', 'https://maps.app.goo.gl:8080/x',
                                'http://maps.app.goo.gl/x', 'https://www.google.com/url?q=https://example.org'])
def test_unsafe_redirect_is_never_requested(client, itinerary, redirects, url):
    owner, _, item = itinerary
    dns, _, tls, reply = redirects
    tls.wrap_socket.return_value.makefile.side_effect = [reply(url)]
    assert client.post(item + '/resolve-map', headers=owner, json={'url': SHORT}).status_code == 422
    dns.assert_called_once()


@pytest.mark.parametrize('ip', ['127.0.0.1', '10.0.0.2', '169.254.169.254', '::1', '::ffff:192.168.0.1'])
def test_non_public_addresses_are_rejected(client, itinerary, redirects, ip):
    owner, _, item = itinerary
    dns, connect, _, _ = redirects
    dns.return_value = [(socket.AF_INET, socket.SOCK_STREAM, 6, '', (ip, 443))]
    assert client.post(item + '/resolve-map', headers=owner, json={'url': SHORT}).status_code == 422
    connect.assert_not_called()


def test_manual_change_deletion_and_viewer_prevent_background_write(client, itinerary, redirects):
    owner, trip, item = itinerary
    viewer = register_and_login(client, 'viewer@example.test')
    share_trip(client, owner, viewer, trip, 'viewer')
    update = {'expected_map_url': SHORT, 'content': 'Tokyo Tower'}
    assert client.post(item + '/resolve-map', headers=viewer, json={'url': SHORT}).status_code == 403
    assert client.put(item, headers=viewer, json=update).status_code == 403
    assert client.put(item, headers=owner, json={'map_url': '', 'content': '手動名稱'}).status_code == 200
    assert client.put(item, headers=owner, json=update).status_code == 409
    assert client.get(f'/api/items?trip_id={trip}', headers=owner).json[0]['content'] == '手動名稱'
    assert client.delete(item, headers=owner).status_code == 200
    assert client.put(item, headers=owner, json=update).status_code == 404
    redirects[0].assert_not_called()


def test_redirect_budget_and_timeout(client, itinerary, redirects):
    owner, _, item = itinerary
    dns, _, tls, reply = redirects
    tls.wrap_socket.return_value.makefile.side_effect = [reply(SHORT) for _ in range(3)]
    assert client.post(item + '/resolve-map', headers=owner, json={'url': SHORT}).status_code == 422
    assert dns.call_count == 3
    dns.side_effect = TimeoutError
    assert client.post(item + '/resolve-map', headers=owner, json={'url': SHORT}).status_code == 504


def test_long_url_round_trip_and_category_preservation(client, itinerary):
    owner, trip, item = itinerary
    url = 'https://www.google.com/maps/@35,139,15z/data=' + 'a' * 200
    created = client.post('/api/items', headers=owner, json={'trip_id': trip, 'content': url, 'map_url': url})
    assert created.status_code == 201
    assert client.put(item, headers=owner, json={'category': '交通'}).status_code == 200
    assert client.put(item, headers=owner, json={'content': '搭車', 'map_url': ''}).status_code == 200
    assert client.put('/api/items/reorder', headers=owner, json={
        'reordered_items': [{'id': item.split('/')[-1], 'day_number': 0, 'order_index': 0}],
    }).status_code == 200
    items = {row['id']: row for row in client.get(f'/api/items?trip_id={trip}', headers=owner).json}
    edited = items[item.split('/')[-1]]
    assert edited['category'] == '交通' and edited['map_url'] == '' and edited['day_number'] == 0
    unnamed = items[created.json['id']]
    assert unnamed['content'] == unnamed['map_url'] == url


def test_editor_downgrade_blocks_pending_map_and_sort(client, itinerary, redirects):
    owner, trip, item = itinerary
    editor = register_and_login(client, 'editor@example.test')
    share_trip(client, owner, editor, trip, 'editor')
    assert client.post(item + '/resolve-map', headers=editor, json={'url': SHORT}).status_code == 200
    members = f'/api/trips/{trip}/members'
    member_id = next(m['id'] for m in client.get(members, headers=owner).json['members'] if m['role'] == 'editor')
    assert client.patch(f'{members}/{member_id}', headers=owner, json={'role': 'viewer'}).status_code == 200
    assert client.put(item, headers=editor, json={'expected_map_url': SHORT, 'content': 'Tokyo Tower',
                                                 'map_url': FULL}).status_code == 403
    assert client.put('/api/items/reorder', headers=editor, json={
        'reordered_items': [{'id': item.split('/')[-1], 'day_number': 0, 'order_index': 0}],
    }).status_code == 403
    saved = client.get(f'/api/items?trip_id={trip}', headers=owner).json[0]
    assert saved['content'] == SHORT and saved['day_number'] == 1


def test_resolved_url_preserves_search_and_rejects_an_external_target(client, itinerary):
    owner, trip, item = itinerary
    payload = {'content': '京都', 'expected_map_url': SHORT, 'map_url': 'https://example.org/maps/search/Kyoto'}
    assert client.put(item, headers=owner, json=payload).status_code == 422
    payload['map_url'] = 'https://www.google.com/maps/search/?api=1&query=Kyoto'
    assert client.put(item, headers=owner, json=payload).status_code == 200
    saved = client.get(f'/api/items?trip_id={trip}', headers=owner).json[0]
    assert saved['map_url'] == payload['map_url']
    assert saved['content'] == '京都'


def test_reorder_rejects_missing_item_without_partial_write(client, itinerary):
    owner, trip, item = itinerary
    response = client.put('/api/items/reorder', headers=owner, json={
        'reordered_items': [
            {'id': item.split('/')[-1], 'day_number': 0, 'order_index': 0},
            {'id': '99999', 'day_number': 0, 'order_index': 1},
        ],
    })
    assert response.status_code == 409
    assert client.get(f'/api/items?trip_id={trip}', headers=owner).json[0]['day_number'] == 1


@pytest.mark.parametrize('manual', [
    {'memo': '保留備註'}, {'start_time': '12:30'}, {'content': SHORT, 'map_url': SHORT},
    {'content': '', 'map_url': SHORT}, {'category': '交通'},
])
@pytest.mark.parametrize('legacy', [True, False])
def test_editor_save_invalidates_pending_map(client, pending_item, redirects, manual, legacy):
    owner, trip, item, issued = pending_item
    editor = register_and_login(client, 'editor@example.test')
    share_trip(client, owner, editor, trip, 'editor')
    token = {} if legacy else {'pending_map_token': issued}
    lookup = {'url': SHORT, **token}
    update = {'expected_map_url': SHORT, 'content': 'Tokyo Tower', 'map_url': FULL, **token}
    assert client.post(item + '/resolve-map', headers=owner, json=lookup).status_code == 200
    assert client.put(item, headers=editor, json=manual).status_code == 200
    before = client.get(f'/api/items?trip_id={trip}', headers=owner).json
    assert client.put(item, headers=owner, json=update).status_code == 409
    assert client.post(item + '/resolve-map', headers=owner, json=lookup).status_code == 409
    assert client.get(f'/api/items?trip_id={trip}', headers=owner).json == before
    assert before[0]['content'] == before[0]['map_url'] == SHORT
    redirects[0].assert_called_once()


def test_token_is_per_item_and_single_use(client, itinerary, redirects):
    owner, trip, first = itinerary
    created = client.post('/api/items', headers=owner, json={'trip_id': trip, 'content': SHORT, 'map_url': SHORT})
    second = '/api/items/' + created.json['id']
    token = created.json['pending_map_token']
    assert len(token) == 32
    assert client.post(first + '/resolve-map', headers=owner, json={'url': SHORT, 'pending_map_token': token}).status_code == 409
    redirects[0].assert_not_called()
    update = {'expected_map_url': SHORT, 'content': 'Tokyo Tower', 'map_url': FULL, 'pending_map_token': token}
    assert client.put(first, headers=owner, json=update).status_code == 409
    assert client.put(second, headers=owner, json={**update, 'pending_map_token': None}).status_code == 409
    assert client.put(second, headers=owner, json={**update, 'content': ''}).status_code == 422
    assert client.put(second, headers=owner, json=update).status_code == 200
    assert client.put(second, headers=owner, json=update).status_code == 409
    rows = client.get(f'/api/items?trip_id={trip}', headers=owner).json
    assert all('pending_map_token' not in row for row in rows)
    assert next(row for row in rows if row['id'] == created.json['id'])['content'] == 'Tokyo Tower'


@pytest.mark.parametrize('legacy_schema', [False, True])
def test_deleted_item_callback_cannot_update_replacement(app, client, legacy_schema):
    if legacy_schema:
        with app.app_context():
            with db.engine.begin() as connection:
                connection.execute(text('DROP TABLE item'))
                connection.execute(text('CREATE TABLE item (id INTEGER PRIMARY KEY, trip_id INTEGER, '
                                        'day_number INTEGER, order_index INTEGER, place_name VARCHAR(100), '
                                        'start_time VARCHAR(10), memo TEXT, map_url TEXT, category VARCHAR(50))'))
            migrate_pending_map(db.engine)
    owner = register_and_login(client, 'owner@example.test')
    trip = create_trip(client, owner)
    payload = {'trip_id': trip, 'content': SHORT, 'map_url': SHORT}
    original = client.post('/api/items', headers=owner, json=payload).json
    path = '/api/items/' + original['id']
    assert client.delete(path, headers=owner).status_code == 200
    replacement = client.post('/api/items', headers=owner, json=payload).json
    assert (replacement['id'] == original['id']) == legacy_schema
    update = {'expected_map_url': SHORT, 'content': 'Tokyo Tower', 'map_url': FULL}
    for token in ({}, {'pending_map_token': original['pending_map_token']}):
        assert client.put(path, headers=owner, json={**update, **token}).status_code == (409 if legacy_schema else 404)
    new_path = '/api/items/' + replacement['id']
    assert client.put(new_path, headers=owner, json={**update, 'pending_map_token': replacement['pending_map_token']}).status_code == 200


@pytest.fixture
def pg_app(tmp_path):
    url = os.environ.get('MAP_TEST_POSTGRES_URL')
    if not url:
        pytest.skip('MAP_TEST_POSTGRES_URL requires a disposable local maptest database')
    parsed = make_url(url)
    if parsed.get_backend_name() != 'postgresql' or parsed.host not in ('localhost', '127.0.0.1') or parsed.database != 'maptest':
        raise ValueError('Only a local maptest database is permitted')
    app = create_app({'TESTING': True, 'SQLALCHEMY_DATABASE_URI': url, 'UPLOAD_FOLDER': str(tmp_path),
                      'AUTH_COOKIE_SECURE': False, 'ALLOWED_ORIGINS': TEST_ORIGIN})
    app.test_client_class = AuthenticatedTestClient
    with app.app_context():
        assert not inspect(db.engine).get_table_names()
    initialize_local_database(app)
    yield app
    with app.app_context():
        db.engine.dispose()


def test_postgres_concurrent_manual_and_background_save(pg_app, redirects):
    client = pg_app.test_client()
    owner = register_and_login(client, 'map-owner@example.test')
    editor = register_and_login(client, 'map-editor@example.test')
    trip = create_trip(client, owner)
    share_trip(client, owner, editor, trip, 'editor')
    created = client.post('/api/items', headers=owner, json={'trip_id': trip, 'content': SHORT, 'map_url': SHORT})
    item = '/api/items/' + created.json['id']
    token = created.json['pending_map_token']
    assert client.post(item + '/resolve-map', headers=owner, json={'url': SHORT}).status_code == 200
    barrier = Barrier(2)

    def save(headers, payload):
        worker = pg_app.test_client()
        barrier.wait(timeout=10)
        return worker.put(item, headers=headers, json=payload).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        background = pool.submit(save, owner, {'expected_map_url': SHORT, 'content': 'Tokyo Tower',
                                               'map_url': FULL, 'pending_map_token': token})
        manual = pool.submit(save, editor, {'content': SHORT, 'map_url': SHORT, 'memo': '手動儲存'})
        assert manual.result(timeout=10) == 200
        assert background.result(timeout=10) in (200, 409)
    saved = client.get(f'/api/items?trip_id={trip}', headers=owner).json[0]
    assert saved['content'] == saved['map_url'] == SHORT
    assert saved['memo'] == '手動儲存'
