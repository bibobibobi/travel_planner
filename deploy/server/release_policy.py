#!/usr/bin/python3
"""Root-controlled release approval checks and systemd startup guard."""
import json
import os
import re
import stat
import sys
from pathlib import Path

REVISION = re.compile(r'[0-9a-f]{40}\Z')
DIGEST = re.compile(r'[0-9a-f]{64}\Z')
MAX_POLICY_BYTES = 65536
MAX_APPROVED = 128
POLICY_PATH = Path('/etc/travel-deploy/release-policy.json')
ROOT = Path('/opt/travel-app')
STATE_PATH = ROOT / 'deployment-state' / 'deployment-state.json'
PERMIT_PATH = Path('/run/travel-deploy/restart-permit.json')


class PolicyError(ValueError):
    """The policy is missing, invalid, or does not authorize a release."""


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise PolicyError('duplicate policy key')
        result[key] = value
    return result


def parse_policy(data):
    if not isinstance(data, bytes) or not data or len(data) > MAX_POLICY_BYTES:
        raise PolicyError('invalid policy size')
    try:
        parsed = json.loads(data.decode('ascii'), object_pairs_hook=unique_object)
    except (UnicodeError, json.JSONDecodeError, RecursionError) as error:
        raise PolicyError('invalid policy encoding') from error
    if not isinstance(parsed, dict) or set(parsed) != {'version', 'approved'} or type(parsed['version']) is not int or parsed['version'] != 1:
        raise PolicyError('invalid policy version')
    approved = parsed['approved']
    if not isinstance(approved, dict) or not 1 <= len(approved) <= MAX_APPROVED:
        raise PolicyError('invalid approved releases')
    if any(not isinstance(revision, str) or not REVISION.fullmatch(revision)
           or not isinstance(digest, str) or not DIGEST.fullmatch(digest)
           for revision, digest in approved.items()):
        raise PolicyError('invalid release identity')
    return approved


def require_approved(data, revision, digest):
    approved = parse_policy(data)
    if (not isinstance(revision, str) or not REVISION.fullmatch(revision)
            or not isinstance(digest, str) or not DIGEST.fullmatch(digest)
            or approved.get(revision) != digest):
        raise PolicyError('release is not approved')


def trusted_path(path, *, directory=False, private=False):
    """Reject links and non-root-writable paths; ancestors must also be safe."""
    path = Path(path)
    for part in (path, *path.parents):
        info = part.lstat()
        is_dir = part != path or directory
        if not (stat.S_ISDIR(info.st_mode) if is_dir else stat.S_ISREG(info.st_mode)):
            raise PolicyError('unsafe policy path')
        if info.st_uid != 0 or info.st_mode & 0o022:
            raise PolicyError('unsafe policy ownership or permissions')
        if not is_dir and (info.st_nlink != 1 or (private and info.st_mode & 0o077)):
            raise PolicyError('unsafe policy file permissions')


def read_root_file(path, limit, *, private=False):
    trusted_path(path, private=private)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1
                or info.st_mode & (0o077 if private else 0o022)):
            raise PolicyError('unsafe policy file')
        with os.fdopen(fd, 'rb', closefd=False) as stream:
            data = stream.read(limit + 1)
        if len(data) > limit:
            raise PolicyError('policy file too large')
        return data
    finally:
        os.close(fd)


def check_revision(revision):
    if not isinstance(revision, str) or not REVISION.fullmatch(revision):
        raise PolicyError('invalid release revision')
    trusted_path(POLICY_PATH.parent, directory=True)
    if POLICY_PATH.parent.stat().st_mode & 0o077:
        raise PolicyError('policy directory must be root-only')
    data = read_root_file(POLICY_PATH, MAX_POLICY_BYTES, private=True)
    release = ROOT / 'releases' / revision
    trusted_path(release, directory=True)
    if read_root_file(release / 'REVISION', 128) != (revision + '\n').encode('ascii'):
        raise PolicyError('release revision mismatch')
    marker = read_root_file(release / '.release-ready', 256)
    match = re.fullmatch(rb'REVISION=([0-9a-f]{40})\nSHA256=([0-9a-f]{64})\n', marker)
    if not match or match.group(1).decode('ascii') != revision:
        raise PolicyError('invalid release marker')
    require_approved(data, revision, match.group(2).decode('ascii'))


def check_current():
    trusted_path(ROOT, directory=True)
    current = ROOT / 'current'
    info = current.lstat()
    if not stat.S_ISLNK(info.st_mode) or info.st_uid != 0:
        raise PolicyError('untrusted current link')
    target = os.readlink(current)
    match = re.fullmatch(r'releases/([0-9a-f]{40})', target)
    if not match:
        raise PolicyError('invalid current link')
    revision = match.group(1)
    check_revision(revision)
    check_transaction(revision)


def process_start(pid):
    if type(pid) is not int or pid <= 1:
        raise PolicyError('invalid permit process')
    process = Path(f'/proc/{pid}')
    if process.stat().st_uid != 0:
        raise PolicyError('restart permit process is not root')
    data = (process / 'stat').read_text(encoding='ascii')
    return int(data[data.rfind(')') + 2:].split()[19])


def check_transaction(revision):
    if any(os.path.lexists(STATE_PATH.parent / name) for name in ('history-pending.json', 'lifecycle-pending.json')):
        raise PolicyError('pending release lifecycle transaction')
    try:
        state = json.loads(read_root_file(STATE_PATH, 65536, private=True).decode('ascii'), object_pairs_hook=unique_object)
        if not isinstance(state, dict) or set(state) != {'current', 'previous', 'transaction'}:
            raise PolicyError('invalid deployment state')
        if (not isinstance(state['current'], str) or not REVISION.fullmatch(state['current'])
                or (state['previous'] is not None and (not isinstance(state['previous'], str) or not REVISION.fullmatch(state['previous'])))):
            raise PolicyError('invalid deployment revision')
        pending = state['transaction']
        if pending is None:
            if state['current'] != revision:
                raise PolicyError('current release does not match state')
            return
        if (not isinstance(pending, dict)
                or set(pending) not in ({'old', 'new', 'restart_uncertain'}, {'old', 'new', 'forward', 'restart_uncertain'})
                or any(not isinstance(pending.get(key), str) or not REVISION.fullmatch(pending[key]) for key in ('old', 'new'))
                or pending['old'] == pending['new']
                or ('forward' in pending and (not isinstance(pending['forward'], str) or not REVISION.fullmatch(pending['forward'])))
                or pending.get('restart_uncertain') is not True
                or pending.get('old') != state['current']
                or revision not in (pending.get('old'), pending.get('new'), pending.get('forward'))):
            raise PolicyError('pending transaction has no active restart')
        trusted_path(PERMIT_PATH.parent, directory=True)
        if PERMIT_PATH.parent.stat().st_mode & 0o077:
            raise PolicyError('unsafe permit directory')
        permit = json.loads(read_root_file(PERMIT_PATH, 1024, private=True).decode('ascii'), object_pairs_hook=unique_object)
        if (not isinstance(permit, dict) or set(permit) != {'revision', 'pid', 'start'}
                or permit['revision'] != revision or type(permit['start']) is not int
                or process_start(permit['pid']) != permit['start']):
            raise PolicyError('invalid restart permit')
    except (UnicodeError, json.JSONDecodeError, KeyError, TypeError, IndexError, ProcessLookupError) as error:
        raise PolicyError('invalid transaction or restart permit') from error


def main():
    if os.geteuid() != 0 or sys.argv[1:] != ['--check-current']:
        return 1
    try:
        check_current()
    except (OSError, ValueError):
        print('ERROR: release policy denied startup', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
