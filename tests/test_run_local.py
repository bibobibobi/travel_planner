import pytest

from scripts import run_local

SETTINGS = '\nLOCAL_SQLITE_TEST_DATABASE=true\nJWT_SECRET_KEY=test-secret\nSECRET_KEY=test-secret\nINVITE_CODE=test\nALLOWED_ORIGINS=http://localhost:5173\n'


def test_local_runner_accepts_workspace_test_sqlite(tmp_path, monkeypatch):
    monkeypatch.setattr(run_local, 'ROOT', tmp_path)
    env_file = tmp_path / '.env.local'
    env_file.write_text('DATABASE_URL=sqlite:///local_test.db\n' + SETTINGS, encoding='utf-8')
    assert run_local.local_configuration(env_file)['DATABASE_URL'] == 'sqlite:///local_test.db'


@pytest.mark.parametrize('url', ['postgresql://example.invalid/db', 'sqlite://',
                                 'sqlite:///production.db', 'sqlite:///production_test.db', 'sqlite:///../../outside_test.db',
                                 'sqlite:///file:test.db?uri=true'])
def test_local_runner_rejects_unconfirmed_target(tmp_path, monkeypatch, url):
    monkeypatch.setattr(run_local, 'ROOT', tmp_path)
    env_file = tmp_path / '.env.local'
    env_file.write_text(f'DATABASE_URL={url}\n' + SETTINGS, encoding='utf-8')
    with pytest.raises(ValueError):
        run_local.local_configuration(env_file)


def test_local_runner_rejects_missing_settings_and_remote_origin(tmp_path, monkeypatch):
    monkeypatch.setattr(run_local, 'ROOT', tmp_path)
    env_file = tmp_path / '.env.local'
    env_file.write_text('DATABASE_URL=sqlite:///local_test.db\nLOCAL_SQLITE_TEST_DATABASE=true\n', encoding='utf-8')
    with pytest.raises(ValueError, match='Required'):
        run_local.local_configuration(env_file)
    env_file.write_text('DATABASE_URL=sqlite:///local_test.db\n' + SETTINGS.replace('http://localhost:5173', 'https://example.com'), encoding='utf-8')
    with pytest.raises(ValueError, match='ALLOWED_ORIGINS'):
        run_local.local_configuration(env_file)


def test_local_runner_requires_explicit_test_database_confirmation(tmp_path, monkeypatch):
    monkeypatch.setattr(run_local, 'ROOT', tmp_path)
    env_file = tmp_path / '.env.local'
    env_file.write_text('DATABASE_URL=sqlite:///local_test.db\n' + SETTINGS.replace('LOCAL_SQLITE_TEST_DATABASE=true', ''), encoding='utf-8')
    with pytest.raises(ValueError, match='LOCAL_SQLITE_TEST_DATABASE'):
        run_local.local_configuration(env_file)
