#!/bin/bash
# Only disposable native Linux test directories are used. The baseline must be a trusted checkout.
set -euo pipefail
if (( EUID != 0 || $# != 2 )); then
    echo 'Usage: sudo bash test-lifecycle-linux.sh REPOSITORY BASELINE_1591b9d' >&2
    exit 2
fi
repo=$(realpath -e "$1")
baseline=$(realpath -e "$2")
work=$(mktemp -d /root/travel-lifecycle-test.XXXXXXXX)
export TMPDIR="$work"
echo "Isolated lifecycle directory: $work"
cd "$repo"
python3 -m pytest -q tests/test_release_lifecycle.py --basetemp "$work/pytest"
python3 -B - "$repo" "$baseline" "$work" <<'PY'
import ctypes
import fcntl
import os
import shutil
import subprocess
import sys
from pathlib import Path

repo, baseline, work = map(Path, sys.argv[1:])
installed, staged = work / 'installed', work / 'staged'
for src, target in ((baseline, installed), (repo, staged)):
    target.mkdir(mode=0o755)
    for name in ('artifact_stream', 'deploy_pipeline', 'deployment_controller', 'deployment_health',
                 'deployment_transaction', 'receive_artifact', 'release_builder',
                 'release_build_worker', 'release_policy', 'release_tree'):
        shutil.copyfile(src / 'deploy/server' / (name + '.py'), target / (name + '.py'))
    for name in ('travel_backup_guard', 'travel_baseline'):
        shutil.copyfile(src / 'deploy/maintenance' / (name + '.py'), target / (name + '.py'))
for name in ('release_archive', 'release_capacity', 'release_lifecycle'):
    shutil.copyfile(repo / 'deploy/server' / (name + '.py'), staged / (name + '.py'))

def smoke(path, lifecycle):
    modules = 'deploy_pipeline, deployment_controller, release_builder, travel_backup_guard'
    if lifecycle:
        modules += ', release_lifecycle'
    subprocess.run(['/usr/bin/python3', '-E', '-s', '-B', '-c', 'import ' + modules],
                   cwd=path, check=True, timeout=15, capture_output=True)
    if lifecycle:
        subprocess.run(['/usr/bin/python3', '-E', '-s', '-B', 'release_lifecycle.py', '--help'],
                       cwd=path, check=True, timeout=15, capture_output=True)

def exchange():
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.renameat2(-100, os.fsencode(installed), -100, os.fsencode(staged), 2):
        raise OSError(ctypes.get_errno(), 'test exchange failed')
    fd = os.open(work, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)

with (work / '.lifecycle.lock').open('xb') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    smoke(installed, False)
    smoke(staged, True)
    exchange()
    smoke(installed, True)
    exchange()
    smoke(installed, False)
    # Simulate an incomplete candidate only inside the disposable directory.
    (staged / 'release_capacity.py').rename(work / 'held-capacity.py')
    exchange()
    try:
        smoke(installed, True)
    except subprocess.CalledProcessError:
        exchange()
        smoke(installed, False)
    else:
        raise AssertionError('incomplete candidate unexpectedly loaded')
    assert not (installed / 'release_lifecycle.py').exists()
print('TOOL_SWITCH_RECOVERY_OK')
PY
echo 'LIFECYCLE_TEST_OK'
