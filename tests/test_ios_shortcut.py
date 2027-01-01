import io
import json
import os
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Event
from unittest.mock import Mock
from urllib.parse import parse_qs, quote, urlencode, urlsplit

import pytest
from conftest import TEST_ORIGIN, AuthenticatedTestClient
from sqlalchemy import inspect, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import SQLAlchemyError
from test_trip_content_access import create_trip, register_and_login, share_trip

import app as travel
from app import (
    IOSShortcut,
    IOSShortcutRequest,
    ItineraryItem,
    create_app,
    db,
    initialize_local_database,
)
from scripts.migrate_pending_map import migrate_release

pytest_plugins = ('test_websocket_rooms', 'test_itinerary_maps')

ROOT = '/api/ios-shortcut'
SETTINGS = ROOT + '/settings'
ADD = ROOT + '/items'
SHORT = 'https://maps.app.goo.gl/Test123'
FULL = 'https://www.google.com/maps/place/Tokyo+Tower/@35,139,15z'
QUICK = {'mode': 'quick', 'input': '東京車站'}
ADDRESS = '1-1 Osakajo, Chuo Ward, Osaka, 540-0002日本'
OSAKA = '大阪城 ' + ADDRESS
OSAKA_URL = 'https://maps.google.com/?' + urlencode({'q': OSAKA, 'ftid': 'test', 'entry': 'share'})


def issue(client, login):
    response = client.post(SETTINGS, headers=login)
    assert response.status_code == 200 and response.cache_control.no_store
    return {'Authorization': 'Bearer ' + response.json['token']}


@pytest.fixture
def account(app, client):
    with app.app_context():
        migrate_release(db.engine)
    login = register_and_login(client, 'owner@example.test')
    trip = create_trip(client, login)
    return login, trip, issue(client, login)


def test_quick_requires_default_and_retries_are_atomic(app, client, account):
    login, trip, headers = account
    assert client.post(ADD, headers=headers, json=QUICK).status_code == 409
    assert client.put(SETTINGS, headers=login, json={'trip_id': trip}).json['available']
    assert client.post(ADD, headers=headers, json={**QUICK, 'trip_id': trip}).status_code == 422
    first = client.post(ADD, headers=headers, json=QUICK)
    repeat = client.post(ADD, headers=headers, json=QUICK)
    assert first.status_code == 201 and repeat.json['duplicate']
    assert first.json['item_id'] == repeat.json['item_id']
    with app.app_context():
        item = ItineraryItem.query.one()
        assert item.day_number == 0 and item.place_name == QUICK['input'] and item.trip_id == trip
        assert item.map_url.startswith('https://www.google.com/maps/search/')
        assert IOSShortcutRequest.query.count() == 1
    assert client.delete(f'/api/trips/{trip}', headers=login).status_code == 200
    assert client.get(SETTINGS, headers=login).json['trip_id'] is None
    assert client.post(ADD, headers=headers, json=QUICK).status_code == 409


@pytest.mark.parametrize(('source', 'expected'), [
    ('〒599-8238 大阪府堺市中区土師町５丁５７ ローソン 堺土師町店', 'ローソン 堺土師町店'),
    ('〒541-0059 大阪府大阪市中央区博労町１丁目９−４ ファミリーマート 博労町一丁目店',
     'ファミリーマート 博労町一丁目店'),
    ('〒601-8433 京都府京都市南区西九条東柳ノ内町１ リカーマウンテン近鉄十条店', 'リカーマウンテン近鉄十条店'),
    ('〒600-8216 京都府京都市下京区東塩小路町９０１', '〒600-8216 京都府京都市下京区東塩小路町９０１'),
    ('〒600-8216 京都府京都市下京区 7-ELEVEN 京都店', '〒600-8216 京都府京都市下京区 7-ELEVEN 京都店'),
    ('〒600-8216 京都府京都市下京区東塩小路町９０１ 京都駅ビル 2F',
     '〒600-8216 京都府京都市下京区東塩小路町９０１ 京都駅ビル 2F'),
    (OSAKA, '大阪城'),
    ('Zannen-ishi (The Regret Stone), ' + ADDRESS, 'Zannen-ishi (The Regret Stone)'),
    ('Cafe, 7-11 ' + ADDRESS, 'Cafe, 7-11'),
    ('Cafe 7-11 ' + ADDRESS, 'Cafe 7-11'),
    ('大阪城 ' + ADDRESS.replace('日本', ' Japan'), '大阪城'),
    ('大阪城 1-1', '大阪城 1-1'),
    ('八坂神社本殿625 Gionmachi Kitagawa, Higashiyama...', '八坂神社本殿'),
    ('京都車站 Higashishiokoji Kamadonocho, Shimogyo...', '京都車站'),
    ('八坂神社本殿625 Gionmachi Kitagawa, Higashiyama Ward, Kyoto, 605-0073日本', '八坂神社本殿'),
    ('京都車站 Higashishiokoji Kamadonocho, Shimogyo Ward, Kyoto, 日本', '京都車站'),
    ('京都車站Higashishiokoji Kamadonocho, Shimogyo Ward, Kyoto, Japan', '京都車站'),
    ('京都車站 Higashishiokoji Kamadonocho, Shimogyo Ward, Kyoto, 600-8216 Japan', '京都車站'),
    ('京都車站 Higashishiokoji Kamadonocho, Shimogyo Ward, Kyoto, 600-8216', '京都車站'),
    ('京都車站 Higashishiokoji Kamadonocho, Shimogyo Ward, Kyoto, 600-8216 日本', '京都車站'),
    ('東京駅 Café & Bar 123 Main St, Boston, MA 02110, USA', '東京駅 Café & Bar'),
    ('東京駅 Café 123 Main St, Boston, MA 02110, USA', '東京駅 Café'),
    ('Museum 123 Main St, Boston, MA 02110, USA', 'Museum'),
    ('Museum 12-3 Main St, Boston, MA 02110, USA', 'Museum'),
    ('Studio54 Main Street, New York, NY 10001, USA', 'Studio54 Main Street, New York, NY 10001, USA'),
    ('東京駅 2号館 Café 625 Gionmachi Kitagawa, Higashiyama Ward, Kyoto, Japan', '東京駅 2号館 Café'),
    ('第2館 7-11, Rue de la Paix, Paris, France', '第2館 7-11'),
    ('Art Café 21B Baker Street, London, UK', 'Art Café'),
    ('Café 3, 12 King Street, Toronto, ON M5H 1A1, Canada', 'Café 3'),
    ('京都車站 Higashishiokoji Kamadonocho, Shimogyo…', '京都車站'),
    ('大阪城' + ADDRESS, '大阪城'),
    ('第2館 Café & Bar（東京）12-3 Main Street, Boston, MA 02110, USA', '第2館 Café & Bar（東京）'),
    ('Studio 54 123 Main St, New York, NY 10001, USA', 'Studio 54'),
    ('台北101 7-11, 45 Shifu Road, Xinyi District, Taipei, Taiwan', '台北101 7-11'),
    ('Café L’Étoile 5 Rue de la Paix, 75002 Paris, France', 'Café L’Étoile'),
    ('臺北車站 3 Zhongxiao West Road, Zhongzheng District, Taipei, Taiwan', '臺北車站'),
    ('Museo del Prado 23 Calle de Felipe IV, Madrid, España', 'Museo del Prado'),
    ('Cafe 7-11, Main Street, Boston, MA 02110, USA', 'Cafe 7-11'),
    ('Café 7-11, New York, NY 10001, USA', 'Café 7-11, New York, NY 10001, USA'),
    ('Studio 54 Main Street, New York, NY 10001, USA', 'Studio 54 Main Street, New York, NY 10001, USA'),
    ('Gallery 5, 2nd Floor, London, UK', 'Gallery 5, 2nd Floor, London, UK'),
    ('東京駅 3F Café 7-11', '東京駅 3F Café 7-11'),
    ('国立美術館 Unter den Linden, Berlin, Germany', '国立美術館 Unter den Linden, Berlin, Germany'),
    ('美術館 Museum Road, London, UK', '美術館'),
    ('東京駅 Marunouchi, Chiyoda Ward, Tokyo, Japan', '東京駅'),
    ('Cafe 7-11, New York, NY, USA', 'Cafe 7-11, New York, NY, USA'),
    ('Studio 54, Broadway, New York', 'Studio 54, Broadway, New York'),
    ('第2館 3F & 4F, Tokyo, Japan', '第2館 3F & 4F, Tokyo, Japan'),
    ('八坂神社本殿625 Gionmachi Kitagawa', '八坂神社本殿625 Gionmachi Kitagawa'),
    ('京都車站 Higashishiokoji Kamadonocho, Shimogyo', '京都車站 Higashishiokoji Kamadonocho, Shimogyo'),
    ('Café 123 Main Street', 'Café 123 Main Street'),
    ('123 Main Street, Boston, MA 02110, USA', '123 Main Street, Boston, MA 02110, USA'),
    ('1-1 Osakajo, Chuo Ward, Osaka, 540-0002日本', '1-1 Osakajo, Chuo Ward, Osaka, 540-0002日本'),
    ('大阪城 1-1 Osakajo, Chuo Ward, Osaka, 日本', '大阪城'),
    ('大阪城 540-0002日本', '大阪城 540-0002日本'),
    (ADDRESS, ADDRESS),
    ('大阪城 ' + ADDRESS + ' 東門', '大阪城 ' + ADDRESS + ' 東門'),
])
def test_display_name_preserves_ambiguous_text_and_full_search(source, expected):
    name, url = travel.shortcut_place(source)
    assert name == expected
    assert parse_qs(urlsplit(url).query)['query'] == [source]
    url = 'https://maps.google.com/?' + urlencode({'q': source, 'ftid': 'test'})
    assert travel.shortcut_place(url) == (expected, url)


@pytest.mark.parametrize(('path', 'query', 'expected'), [
    ('/maps/place/Studio+54%2B%E6%9D%B1%E4%BA%AC', {'q': OSAKA}, 'Studio 54+東京'),
    ('/maps/place/@35,139,15z', {'q': '八坂神社本殿625 Gionmachi Kitagawa, Higashiyama...'}, '八坂神社本殿'),
    ('/maps/search/', {'query': '京都車站 Higashishiokoji Kamadonocho, Shimogyo...'}, '京都車站'),
    ('/maps/place/Cafe+7-11', {'q': '123 Main St, New York, NY 10001, USA'}, 'Cafe 7-11'),
    ('/maps', {'q': '35.0,139.0'}, '第2館 Café & Bar'),
    ('/maps', {'q': '123 Main St, Boston, MA 02110, USA'}, '第2館 Café & Bar'),
    ('/maps/place/7%2C11+Cafe', {}, '7,11 Cafe'),
    ('/maps', {'q': '35,139,15z'}, '第2館 Café & Bar'),
])
def test_name_source_priority_and_exact_url(path, query, expected):
    url = 'https://www.google.com' + path + '?' + urlencode(query) + '&entry=share#fragment'
    assert travel.shortcut_place(f'第2館 Café & Bar\n{url}') == (expected, url)


@pytest.mark.parametrize('url', [
    OSAKA_URL,
    'https://www.google.com/maps/place/' + quote(OSAKA) + '/@34,135,15z?entry=share#place',
    'https://www.google.com/maps/search/?' + urlencode({'api': 1, 'query': OSAKA}),
])
def test_share_cleans_only_display_name_and_keeps_exact_link(client, account, url):
    login, trip, headers = account
    payload = {'mode': 'selected', 'trip_id': trip, 'date': '2026-01-02', 'input': f'{OSAKA}\n{url}'}
    assert client.post(ADD, headers=headers, json=payload).status_code == 201
    assert client.post(ADD, headers=headers, json={**payload, 'input': url}).json['duplicate']
    rows = client.get(f'/api/items?trip_id={trip}', headers=login).json
    assert len(rows) == 1
    assert (rows[0]['content'], rows[0]['map_url']) == ('大阪城', url)


def test_retry_after_change_of_destination_or_item_deletion(client, account):
    login, trip, headers = account
    other = create_trip(client, login)
    client.put(SETTINGS, headers=login, json={'trip_id': trip})
    url = 'https://www.google.com/maps/place/台北，台灣/@25,121,15z'
    payload = {**QUICK, 'input': f'分享景點\n{url}'}
    response = client.post(ADD, headers=headers, json=payload)
    assert response.status_code == 201
    assert client.get(f'/api/items?trip_id={trip}', headers=login).json[0]['map_url'] == url
    client.put(SETTINGS, headers=login, json={'trip_id': other})
    assert client.post(ADD, headers=headers, json=payload).status_code == 409
    assert client.get(f'/api/items?trip_id={other}', headers=login).json == []
    client.put(SETTINGS, headers=login, json={'trip_id': trip})
    client.delete(f"/api/items/{response.json['item_id']}", headers=login)
    retry = client.post(ADD, headers=headers, json=payload)
    assert retry.status_code == 409 and not retry.json['ok']
    assert client.get(f'/api/items?trip_id={trip}', headers=login).json == []


@pytest.mark.parametrize('replacement', [
    {'content': '別的景點'},
    {'content': 'Tokyo Tower'},
    {'content': '別的景點', 'map_url': FULL},
    {'content': 'Tokyo Tower', 'map_url': FULL},
])
def test_legacy_sqlite_reused_id_is_not_a_successful_retry(app, client, replacement):
    with app.app_context():
        with db.engine.begin() as connection:
            connection.execute(text('DROP TABLE item'))
            connection.execute(text('CREATE TABLE item (id INTEGER PRIMARY KEY, trip_id INTEGER, '
                                    'day_number INTEGER, order_index INTEGER, place_name VARCHAR(100), '
                                    'start_time VARCHAR(10), memo TEXT, map_url TEXT, category VARCHAR(50))'))
        migrate_release(db.engine)
    owner = register_and_login(client, 'owner@example.test')
    editor = register_and_login(client, 'editor@example.test')
    trip = create_trip(client, owner)
    share_trip(client, owner, editor, trip, 'editor')
    headers = issue(client, editor)
    client.put(SETTINGS, headers=editor, json={'trip_id': trip})
    payload = {'mode': 'quick', 'input': FULL}
    original = client.post(ADD, headers=headers, json=payload)
    assert original.status_code == 201
    assert client.delete(f"/api/items/{original.json['item_id']}", headers=owner).status_code == 200
    other = client.post('/api/items', headers=owner, json={'trip_id': trip, 'day_number': 0, **replacement})
    assert other.json['id'] == str(original.json['item_id'])
    retry = client.post(ADD, headers=headers, json=payload)
    assert retry.status_code == 409 and not retry.json['ok']
    with app.app_context():
        assert IOSShortcutRequest.query.one().item_id == -original.json['item_id']
        assert ItineraryItem.query.one().place_name == replacement['content']


def test_retry_keeps_manual_changes_to_the_original_item(client, account):
    login, trip, headers = account
    client.put(SETTINGS, headers=login, json={'trip_id': trip})
    first = client.post(ADD, headers=headers, json=QUICK)
    assert first.status_code == 201
    edited = {'content': '手動更名', 'map_url': FULL, 'day_number': 2, 'memo': '已修改'}
    assert client.put(f"/api/items/{first.json['item_id']}", headers=login, json=edited).status_code == 200
    retry = client.post(ADD, headers=headers, json=QUICK)
    assert retry.status_code == 200 and retry.json['duplicate']
    assert retry.json['item_id'] == first.json['item_id']
    rows = client.get(f'/api/items?trip_id={trip}', headers=login).json
    assert len(rows) == 1
    assert all(rows[0][field] == value for field, value in edited.items())


def test_deleted_item_retry_expires_after_24_hours(client, account, monkeypatch):
    login, trip, headers = account
    client.put(SETTINGS, headers=login, json={'trip_id': trip})
    now = int(travel.time.time())
    clock = Mock(return_value=now)
    monkeypatch.setattr(travel, 'time', Mock(time=clock))
    first = client.post(ADD, headers=headers, json=QUICK)
    assert first.status_code == 201
    assert client.delete(f"/api/items/{first.json['item_id']}", headers=login).status_code == 200
    clock.return_value = now + 86399
    assert client.post(ADD, headers=headers, json=QUICK).status_code == 409
    clock.return_value = now + 86400
    assert client.post(ADD, headers=headers, json=QUICK).status_code == 201
    assert len(client.get(f'/api/items?trip_id={trip}', headers=login).json) == 1


def test_failed_delete_rolls_back_receipt_and_item(app, client, account, monkeypatch):
    login, trip, headers = account
    client.put(SETTINGS, headers=login, json={'trip_id': trip})
    first = client.post(ADD, headers=headers, json=QUICK)
    item_id = first.json['item_id']
    with monkeypatch.context() as patch:
        def fail_after_delete():
            db.session.flush()
            assert db.session.execute(text('SELECT item_id FROM ios_shortcut_request')).scalar_one() == -item_id
            raise SQLAlchemyError

        patch.setattr(db.session, 'commit', fail_after_delete)
        assert client.delete(f'/api/items/{item_id}', headers=login).status_code == 503
    retry = client.post(ADD, headers=headers, json=QUICK)
    assert retry.status_code == 200 and retry.json['item_id'] == item_id
    with app.app_context():
        assert ItineraryItem.query.one().id == IOSShortcutRequest.query.one().item_id == item_id


def test_failed_transaction_can_retry(app, client, account, monkeypatch):
    login, trip, headers = account
    client.put(SETTINGS, headers=login, json={'trip_id': trip})
    with monkeypatch.context() as patch:
        patch.setattr(db.session, 'commit', Mock(side_effect=SQLAlchemyError()))
        response = client.post(ADD, headers=headers, json=QUICK)
        assert response.status_code == 503 and not response.json['ok'] and response.json['message']
    assert client.post(ADD, headers=headers, json=QUICK).status_code == 201
    with app.app_context():
        assert ItineraryItem.query.count() == IOSShortcutRequest.query.count() == 1


def test_invalid_trip_dates_rejected_in_both_selected_steps(client, account):
    login, trip, headers = account
    client.put(f'/api/trips/{trip}', headers=login, json={'end_date': '2099-01-01'})
    assert client.get(f'{ROOT}/trips/{trip}/days', headers=headers).status_code == 422
    assert client.post(ADD, headers=headers, json={**QUICK, 'mode': 'selected', 'trip_id': trip,
                                                  'date': '2026-01-01'}).status_code == 422


def test_credential_is_scoped_rotated_and_revoked(app, client, account):
    login, trip, headers = account
    assert client.get(SETTINGS, headers=login).json == {'active': True, 'trip_id': None, 'available': False}
    with app.app_context():
        assert IOSShortcut.query.one().token_hash != headers['Authorization'][7:]
    for url in (SETTINGS, '/api/trips', '/api/items', '/api/expenses'):
        assert client.get(url, headers=headers).status_code in (401, 422)
    assert client.delete(SETTINGS, headers=headers).status_code in (401, 422)
    assert client.get(ROOT + '/trips', headers=login).status_code == 401
    new = issue(client, login)
    assert client.get(ROOT + '/trips', headers=headers).status_code == 401
    assert client.get(ROOT + '/trips', headers=new).status_code == 200
    assert not client.delete(SETTINGS, headers=login).json['active']
    assert client.post(ADD, headers=new, json=QUICK).status_code == 401
    assert client.get(f'{ROOT}/trips/{trip}/days', headers=new).status_code == 401


def test_selected_date_wishlist_and_request_conflict(client, account):
    login, trip, headers = account
    assert client.get(ROOT + '/trips', headers=headers).json['trips'][0].startswith(f'{trip}｜')
    days = client.get(f'{ROOT}/trips/{trip}/days', headers=headers).json['days']
    assert days == ['願望清單', '2026-01-01', '2026-01-02', '2026-01-03']
    payload = {'mode': 'selected', 'trip_id': str(trip), 'date': days[2], 'input': f'東京鐵塔\n{FULL}'}
    for date in ('2025-12-31', '2026-01-04', '2026-02-30', None, 1):
        assert client.post(ADD, headers=headers, json={**payload, 'date': date}).status_code == 422
    assert client.post(ADD, headers=headers, json=payload).status_code == 201
    assert client.post(ADD, headers=headers, json={**payload, 'input': '淺草', 'request_id': 'retry'}).status_code == 201
    assert client.post(ADD, headers=headers, json={**payload, 'request_id': 'retry'}).status_code == 409
    assert client.post(ADD, headers=headers, json={**payload, 'date': days[0]}).status_code == 201
    rows = client.get(f'/api/items?trip_id={trip}', headers=login).json
    assert [(r['content'], r['day_number'], r['order_index']) for r in rows] == [
        ('Tokyo Tower', 2, 0), ('Tokyo Tower', 0, 0), ('淺草', 2, 1)]


@pytest.mark.parametrize('bad', [None, {}, [], ' ', 'x' * 101, 'https://localhost/a',
                                 'https://maps.app.goo.gl.evil.test/a', 'http://maps.app.goo.gl/a',
                                 f'{SHORT} {FULL}', 'https://www.google.com/maps/place/bad%00name'])
def test_bad_input(client, account, bad):
    login, trip, headers = account
    client.put(SETTINGS, headers=login, json={'trip_id': trip})
    assert client.post(ADD, headers=headers, json={**QUICK, 'input': bad}).status_code == 422
    assert client.get(f'/api/items?trip_id={trip}', headers=login).json == []


def test_permissions_and_socket_scope(client, room_setup):
    trip = room_setup['trip']
    logins = room_setup['headers']
    sockets = room_setup['sockets']
    viewer = issue(client, logins['viewer'])
    editor = issue(client, logins['editor'])
    assert client.get(ROOT + '/trips', headers=viewer).status_code == 403
    assert client.put(SETTINGS, headers=logins['viewer'], json={'trip_id': trip}).status_code == 403
    assert client.put(SETTINGS, headers=logins['editor'], json={'trip_id': trip}).status_code == 200
    assert client.get(f'{ROOT}/trips/{trip}/days', headers=viewer).status_code == 403
    assert client.post(ADD, headers=viewer, json={**QUICK, 'mode': 'selected', 'trip_id': trip,
                                                  'date': '願望清單'}).status_code == 403
    for role in ('owner', 'editor', 'viewer'):
        sockets[role].emit('join_trip', {'trip_id': trip}, callback=True)
        sockets[role].get_received()
    assert client.post(ADD, headers=editor, json=QUICK).status_code == 201
    assert client.post(ADD, headers=editor, json=QUICK).json['duplicate']
    for role in ('owner', 'editor', 'viewer'):
        assert [event['name'] for event in sockets[role].get_received()] == ['itinerary_updated']
    assert sockets['other'].get_received() == []
    members = client.get(f'/api/trips/{trip}/members', headers=logins['owner']).json
    editor_id = next(m['id'] for m in members['members'] if m['role'] == 'editor')
    assert client.patch(f'/api/trips/{trip}/members/{editor_id}', headers=logins['owner'],
                        json={'role': 'viewer'}).status_code == 200
    assert client.post(ADD, headers=editor, json=QUICK).status_code == 403
    assert not client.get(SETTINGS, headers=logins['editor']).json['available']


@pytest.mark.parametrize(('mode', 'outcome'), [
    ('quick', 'ok'), ('selected', 'ok'), ('quick', 'wrong_id'), ('quick', 'wrong_cid'),
    ('quick', 'missing_title'), ('quick', 'bad_page'), ('quick', 'redirect'), ('quick', 'timeout'),
    ('quick', 'oversize'), ('quick', 'invalid_id'), ('quick', 'private_dns'), ('quick', 'large_page'),
    ('quick', 'no_space'), ('quick', 'partial_title'), ('quick', 'overlap'), ('selected', 'maps_path'),
    ('manual', 'ok'),
])
def test_shortcut_id_only_redirect_keeps_original_and_notifies(client, room_setup, redirects, monkeypatch,
                                                            mode, outcome):
    trip = room_setup['trip']
    owner = room_setup['headers']['owner']
    socket = room_setup['sockets']['owner']
    assert socket.emit('join_trip', {'trip_id': trip}, callback=True)['ok']
    assert client.put(SETTINGS, headers=owner, json={'trip_id': trip}).status_code == 200
    headers = issue(client, owner)
    url = SHORT + '?g_st=com.apple.shortcuts'
    ftid = '0x600108b2e4824afd:0x27187211eb6285b9'
    title = '7-ELEVEN 京都八條通東店'
    address = ['１６-16 Higashikujo Nishiiwamotocho', 'Minami Ward, Kyoto, 601-8005', '日本']
    place = [ftid, title + ' ' + ', '.join(address),
             [34.9841951, 135.763164], '2817126988209358265']
    if outcome == 'no_space':
        title = '八坂神社本殿'
        address = ['625 Gionmachi Kitagawa', 'Higashiyama Ward, Kyoto, 605-0073', '日本']
        place[1] = title + ', '.join(address)
    if outcome == 'partial_title':
        title = '7-ELEVEN'
    if outcome == 'overlap':
        title = 'Cafe'
        address = ['16', '16 Main St']
        place[1] = 'Cafe 16, 16 Main St'
    if outcome == 'wrong_id':
        place[0] = '0x1:0x2'
    if outcome == 'wrong_cid':
        place[3] = '0'
    if outcome == 'missing_title':
        title = ''
    data = [None] * 21 + [[None, None, None, [place, title, address]]]
    page = f'<script>initEmbed({json.dumps(data, ensure_ascii=False)});</script>'.encode()
    if outcome == 'bad_page':
        page = b'<title>Google Maps</title>'
    if outcome == 'large_page':
        page += b' ' * 99000
    if outcome == 'oversize':
        page += b' ' * 262144
    dns, _, tls, reply = redirects
    response = io.BytesIO(b'HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n' + page)
    if outcome == 'redirect':
        response = reply('https://127.0.0.1/')
    if outcome == 'timeout':
        response.read = Mock(side_effect=TimeoutError)
    if outcome == 'invalid_id':
        ftid = '0x1:0x2%26host=evil'
    if outcome == 'private_dns':
        dns.side_effect = [dns.return_value, [(2, 1, 6, '', ('127.0.0.1', 443))]]
    base = 'https://www.google.com/maps' if outcome == 'maps_path' else 'https://maps.google.com'
    tls.wrap_socket.return_value.makefile.side_effect = [reply(f'{base}?ftid={ftid}&entry=gps'), response]
    if mode == 'manual':
        created = client.post('/api/items', headers=owner, json={'trip_id': trip, 'content': url, 'map_url': url})
        item = '/api/items/' + created.json['id']
        token = created.json['pending_map_token']
        result = client.post(item + '/resolve-map', headers=owner, json={'url': url, 'pending_map_token': token})
        assert result.json['name'] == title
        assert client.put(item, headers=owner, json={'content': result.json['name'], 'expected_map_url': url,
                                                     'pending_map_token': token}).status_code == 200
        rows = client.get(f'/api/items?trip_id={trip}', headers=owner).json
        assert [(r['content'], r['map_url']) for r in rows] == [(title, url)]
        return
    payload = {'mode': mode, 'input': url}
    if mode == 'selected':
        payload.update(trip_id=trip, date='2026-01-02')
    with ThreadPoolExecutor(1) as workers:
        monkeypatch.setattr(travel, 'map_workers', workers)
        assert client.post(ADD, headers=headers, json=payload).status_code == 201
    rows = client.get(f'/api/items?trip_id={trip}', headers=owner).json
    success = outcome in ('ok', 'large_page', 'no_space', 'maps_path')
    assert [(r['content'], r['map_url']) for r in rows] == [(title if success else url, url)]
    assert client.post(ADD, headers=headers, json=payload).json['duplicate']
    assert [event['name'] for event in socket.get_received()] == ['itinerary_updated'] * (2 if success else 1)
    assert dns.call_count == (1 if outcome == 'invalid_id' else 2)
    if outcome not in ('invalid_id', 'private_dns'):
        assert tls.wrap_socket.call_args.kwargs['server_hostname'] == 'www.google.com'


@pytest.mark.parametrize('action', ['resolve', 'address', 'coordinates', 'timeout', 'manual', 'delete', 'revoke', 'downgrade'])
def test_background_resolution(app, client, account, monkeypatch, action):
    owner, trip, _ = account
    editor = register_and_login(client, 'editor@example.test')
    share_trip(client, owner, editor, trip, 'editor')
    headers = issue(client, editor)
    client.put(SETTINGS, headers=editor, json={'trip_id': trip})
    started, release = Event(), Event()
    futures = []
    pool = ThreadPoolExecutor(max_workers=1)

    def expand(url, deadline):
        started.set()
        assert release.wait(5)
        if action == 'timeout':
            raise TimeoutError
        if action == 'coordinates':
            return 'https://maps.google.com/?q=35,139'
        return OSAKA_URL if action == 'address' else FULL

    def submit(*args, **kwargs):
        futures.append(pool.submit(*args, **kwargs))

    monkeypatch.setattr(travel, 'expand_map_url', expand)
    monkeypatch.setattr(travel, 'map_workers', Mock(submit=submit))
    try:
        response = client.post(ADD, headers=headers, json={**QUICK, 'input': f'{OSAKA}\n{SHORT}'})
        assert response.status_code == 201 and started.wait(2)
        item = f"/api/items/{response.json['item_id']}"
        if action == 'manual':
            assert client.put(item, headers=owner, json={'content': '手動修改'}).status_code == 200
        elif action == 'delete':
            assert client.delete(item, headers=owner).status_code == 200
        elif action == 'revoke':
            client.delete(SETTINGS, headers=editor)
        elif action == 'downgrade':
            members = client.get(f'/api/trips/{trip}/members', headers=owner).json
            editor_id = next(m['id'] for m in members['members'] if m['role'] == 'editor')
            client.patch(f'/api/trips/{trip}/members/{editor_id}', headers=owner, json={'role': 'viewer'})
    finally:
        release.set()
        pool.shutdown()
    futures[0].result()
    rows = client.get(f'/api/items?trip_id={trip}', headers=owner).json
    if action == 'delete':
        assert not rows
    elif action == 'resolve':
        assert (rows[0]['content'], rows[0]['map_url']) == ('Tokyo Tower', SHORT)
    elif action in ('address', 'coordinates'):
        assert (rows[0]['content'], rows[0]['map_url']) == ('大阪城', SHORT)
    else:
        assert rows[0]['map_url'] == SHORT
        assert rows[0]['content'] == ('手動修改' if action == 'manual' else SHORT)


@pytest.mark.parametrize('backend', ['sqlite', 'postgresql'])
def test_concurrent_retries(backend, tmp_path):
    url = f'sqlite:///{tmp_path}/shortcut.db'
    if backend == 'postgresql':
        url = os.environ.get('SHORTCUT_TEST_POSTGRES_URL')
        if not url:
            pytest.skip('Requires a disposable local shortcuttest database')
        parsed = make_url(url)
        if (parsed.get_backend_name() != 'postgresql' or parsed.host not in ('localhost', '127.0.0.1')
                or parsed.database != 'shortcuttest'):
            raise ValueError('Only a local shortcuttest database is permitted')
    app = create_app({'TESTING': True, 'SQLALCHEMY_DATABASE_URI': url, 'UPLOAD_FOLDER': str(tmp_path),
                      'AUTH_COOKIE_SECURE': False, 'ALLOWED_ORIGINS': TEST_ORIGIN})
    app.test_client_class = AuthenticatedTestClient
    with app.app_context():
        assert not inspect(db.engine).get_table_names()
    initialize_local_database(app)
    initialize_local_database(app)
    client = app.test_client()
    login = register_and_login(client, 'owner@example.test')
    trip = create_trip(client, login)
    headers = issue(client, login)
    client.put(SETTINGS, headers=login, json={'trip_id': trip})
    barrier = Barrier(4, timeout=5)

    def submit(_):
        barrier.wait()
        return app.test_client().post(ADD, headers=headers, json=QUICK).status_code

    with ThreadPoolExecutor(max_workers=4) as pool:
        assert sorted(pool.map(submit, range(4))) == [200, 200, 200, 201]
    with app.app_context():
        assert ItineraryItem.query.count() == IOSShortcutRequest.query.count() == 1
    item_id = client.post(ADD, headers=headers, json=QUICK).json['item_id']
    barrier = Barrier(4, timeout=5)

    def submit_or_delete(device):
        worker = app.test_client()
        barrier.wait()
        if device == 0:
            return worker.delete(f'/api/items/{item_id}', headers=login)
        return worker.post(ADD, headers=headers, json=QUICK)

    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(submit_or_delete, range(4)))
    assert results[0].status_code == 200
    for response in results[1:]:
        assert response.status_code in (200, 409)
        if response.status_code == 200:
            assert response.json['duplicate'] and response.json['item_id'] == item_id
    assert client.post(ADD, headers=headers, json=QUICK).status_code == 409
    with app.app_context():
        assert not ItineraryItem.query.count()
        assert IOSShortcutRequest.query.one().item_id == -item_id
        db.engine.dispose()
