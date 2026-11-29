"""Root-only, isolated policy fixture shared by the Linux integration tests."""
import json
import os
from pathlib import Path

import release_policy


def configure(controller, mount, root):
    assert os.geteuid() == 0 and mount.parent == Path('/run')
    assert mount.name.startswith(('travel-deploy-test.', 'travel-pipeline-test.'))
    policy_dir = root / 'floor-policy'
    runtime = root / 'floor-runtime'
    policy_dir.mkdir(mode=0o700)
    runtime.mkdir(mode=0o700)
    policy = policy_dir / 'release-policy.json'
    permit = runtime / 'restart-permit.json'
    guard = mount / 'tools/integration_guard.py'
    source = (mount / 'tools/release_policy.py').read_text(encoding='utf-8')
    for original, replacement in (("Path('/opt/travel-app')", repr(str(root))),
                                  ("Path('/etc/travel-deploy/release-policy.json')", repr(str(policy))),
                                  ("Path('/run/travel-deploy/restart-permit.json')", repr(str(permit)))):
        assert source.count(original) == 1
        source = source.replace(original, f'Path({replacement})')
    guard.write_text(source, encoding='utf-8')
    guard.chmod(0o644)
    dropin = mount / 'tools/integration-dropin.conf'
    dropin.write_bytes(b'[Service]\nExecStartPre=+/usr/bin/python3 -I -B /usr/local/lib/travel-deploy/release_policy.py --check-current\n')
    controller.GUARD_DROPIN = dropin
    controller.GUARD_COMMAND = str(guard)
    release_policy.ROOT = root
    release_policy.STATE_PATH = root / 'deployment-state/deployment-state.json'
    release_policy.POLICY_PATH = policy
    release_policy.PERMIT_PATH = permit
    return policy, guard


def approve(policy, releases):
    policy.write_text(json.dumps({'version': 1, 'approved': releases}) + '\n', encoding='ascii')
    policy.chmod(0o600)
