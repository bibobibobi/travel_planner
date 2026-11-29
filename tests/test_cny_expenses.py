import json

import pytest
from sqlalchemy import create_engine, inspect, text
from test_trips import register_and_login

import app as app_module
from scripts.migrate_expense_rates import migrate_expense_rates


def test_cny_rate_live_cache_and_stale(monkeypatch):
    app_module.rate_cache.clear()
    now = [1000]
    monkeypatch.setattr(app_module.time, 'time', lambda: now[0])
    class Connection:
        def __init__(self, _host, **_kwargs): pass
        def request(self, method, url):
            assert method == 'GET' and 'base=CNY' in url and 'currencies=TWD' in url
        def getresponse(self):
            class Response:
                def read(self): return json.dumps({'success': True, 'rates': {'TWD': 4.95}}).encode()
            return Response()
    monkeypatch.setattr(app_module.http.client, 'HTTPSConnection', Connection)
    rate = app_module.get_twd_rate('CNY')
    assert rate == 4.95 and rate.source == 'live'
    assert app_module.get_twd_rate('CNY').source == 'cache'
    now[0] += 3601
    monkeypatch.setattr(app_module.http.client, 'HTTPSConnection', lambda *_a, **_k: (_ for _ in ()).throw(OSError()))
    assert app_module.get_twd_rate('CNY').source == 'stale_cache'
    app_module.rate_cache.clear()
    assert app_module.get_twd_rate('CNY').source == 'fallback'
    with pytest.raises(ValueError):
        app_module.get_twd_rate('XYZ')


def test_cny_expense_create_edit_and_preserve_history(client, monkeypatch):
    headers = register_and_login(client, 'cny@example.invalid')
    original_rate = app_module.get_twd_rate
    trip = client.post('/api/trips', headers=headers, json={'title': '旅遊',
                       'start_date': '2026-01-01', 'end_date': '2026-01-02'}).json['id']
    monkeypatch.setattr(app_module, 'get_twd_rate', lambda _: app_module.ExchangeRate(4.95, 'fallback'))
    assert client.post('/api/expenses', headers=headers, data={'trip_id': trip, 'amount': '100.5',
                       'currency': 'CNY', 'category': '飲食', 'day_number': '1'}).status_code == 201
    expense = client.get(f'/api/expenses?trip_id={trip}', headers=headers).json[0]
    assert (expense['currency'], expense['twd_amount'], expense['rate_source']) == ('CNY', 497, 'fallback')
    monkeypatch.setattr(app_module, 'get_twd_rate', lambda _: app_module.ExchangeRate(5.0, 'live'))
    assert client.put(f"/api/expenses/{expense['id']}", headers=headers,
                      json={**expense, 'description': '更新說明'}).status_code == 200
    unchanged = client.get(f'/api/expenses?trip_id={trip}', headers=headers).json[0]
    assert unchanged['twd_amount'] == 497 and unchanged['rate_source'] == 'fallback'
    assert client.put(f"/api/expenses/{expense['id']}", headers=headers,
                      json={'amount': 200, 'currency': 'CNY'}).status_code == 200
    edited = client.get(f'/api/expenses?trip_id={trip}', headers=headers).json[0]
    assert edited['twd_amount'] == 1000 and edited['rate_source'] == 'live'
    monkeypatch.setattr(app_module, 'get_twd_rate', original_rate)
    assert client.post('/api/expenses', headers=headers, data={'trip_id': trip, 'amount': '1',
                       'currency': 'XYZ', 'category': '其他'}).status_code == 400


def test_expense_migration_preserves_history_and_is_idempotent(tmp_path):
    engine = create_engine(f'sqlite:///{tmp_path / "expense.db"}')
    with engine.begin() as connection:
        connection.execute(text('CREATE TABLE expense (id INTEGER PRIMARY KEY, twd_amount FLOAT)'))
        connection.execute(text('INSERT INTO expense (id, twd_amount) VALUES (1, 1234)'))
    migrate_expense_rates(engine)
    migrate_expense_rates(engine)
    with engine.connect() as connection:
        assert connection.execute(text('SELECT twd_amount, rate_source FROM expense')).one() == (1234, None)
        assert connection.execute(text('SELECT version FROM expense_rate_schema_version')).scalar_one() == 1
        assert 'rate_source' in {column['name'] for column in inspect(connection).get_columns('expense')}


def test_expense_migration_rolls_back_on_version_mismatch(tmp_path):
    engine = create_engine(f'sqlite:///{tmp_path / "mismatch.db"}')
    with engine.begin() as connection:
        connection.execute(text('CREATE TABLE expense (id INTEGER PRIMARY KEY, twd_amount FLOAT)'))
        connection.execute(text('INSERT INTO expense (id, twd_amount) VALUES (1, 99)'))
        connection.execute(text('CREATE TABLE expense_rate_schema_version (version INTEGER PRIMARY KEY)'))
        connection.execute(text('INSERT INTO expense_rate_schema_version VALUES (2)'))
    with pytest.raises(ValueError, match='version'):
        migrate_expense_rates(engine)
    with engine.connect() as connection:
        assert 'rate_source' not in {column['name'] for column in inspect(connection).get_columns('expense')}
        assert connection.execute(text('SELECT twd_amount FROM expense')).scalar_one() == 99
