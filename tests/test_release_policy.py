import json
import stat
from pathlib import Path
from types import SimpleNamespace

import pytest

from deploy.server.release_policy import (
    PolicyError,
    parse_policy,
    require_approved,
    trusted_path,
)

REVISION = 'a' * 40
DIGEST = 'b' * 64


def policy(approved=None):
    return json.dumps({'version': 1, 'approved': approved or {REVISION: DIGEST}}).encode('ascii')


def test_exact_revision_and_artifact_digest_required():
    require_approved(policy(), REVISION, DIGEST)
    with pytest.raises(PolicyError, match='not approved'):
        require_approved(policy(), REVISION, 'c' * 64)
    with pytest.raises(PolicyError, match='not approved'):
        require_approved(policy(), '0' * 40, DIGEST)


@pytest.mark.parametrize('data', [b'', b'{}', b'not-json', b'{"version":1,"approved":{}}',
                                 b'{"version":true,"approved":{}}',
                                 b'{"version":1,"version":1,"approved":{}}',
                                 b'{"version":1,"approved":{"x":"y"}}',
                                 b' ' * 65537])
def test_invalid_policy_fails_closed(data):
    with pytest.raises(PolicyError):
        parse_policy(data)


@pytest.mark.parametrize('file_mode,uid,links', [(stat.S_IFLNK | 0o777, 0, 1),
                                                 (stat.S_IFREG | 0o644, 0, 1),
                                                 (stat.S_IFREG | 0o600, 1000, 1),
                                                 (stat.S_IFREG | 0o600, 0, 2)])
def test_untrusted_policy_permissions_fail_closed(monkeypatch, file_mode, uid, links):
    target = Path('/etc/travel-deploy/release-policy.json')
    def fake_lstat(path):
        if path == target:
            return SimpleNamespace(st_mode=file_mode, st_uid=uid, st_nlink=links)
        return SimpleNamespace(st_mode=stat.S_IFDIR | 0o755, st_uid=0, st_nlink=1)
    monkeypatch.setattr(Path, 'lstat', fake_lstat)
    with pytest.raises(PolicyError):
        trusted_path(target, private=True)
