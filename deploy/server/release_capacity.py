"""Shared disk budgets for release preparation, monitoring and lifecycle operations."""
import os
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path

import release_tree

BUILD_BYTES = 600 * 1024 * 1024
RELEASE_BYTES = 3 * 1024 * 1024 * 1024
FREE_BYTES = 700 * 1024 * 1024


class BuildError(RuntimeError):
    pass


MIB = 1024**2
MARGIN = 64 * MIB
BUILD_RESERVE = 2 * BUILD_BYTES + MARGIN
# Stage, provisional tree, immutable copy, and room for temporary files.
HOST_RESERVE = 3 * BUILD_BYTES + MARGIN + 10 * MIB
INODE_RESERVE = 3 * release_tree.MAX_FILES + 4096
ARCHIVE = Path('/root/travel-release-archive')


def disk_bytes(path):
    """Measure disk usage with bounded retries for transient file removal."""
    command = ['/usr/bin/du', '-sx', '-B1', '--', str(path)]

    for attempt in range(3):
        proc = subprocess.run(
            command,
            check=False,
            capture_output=True,
            text=True,
            timeout=30,
            env={**os.environ, 'LC_ALL': 'C'},
        )

        if proc.returncode == 0:
            return int(proc.stdout.split(None, 1)[0])

        errors = [
            line for line in proc.stderr.splitlines()
            if line.strip()
        ]

        transient = bool(errors) and all(
            'cannot access' in line
            and line.endswith('No such file or directory')
            for line in errors
        )

        if transient and path.exists() and attempt < 2:
            print(
                f'[capacity] transient scan failure; '
                f'retry {attempt + 1}/2: {path}',
                file=sys.stderr,
                flush=True,
            )
            time.sleep(0.2)
            continue

        raise BuildError(
            f'disk usage check failed for {path}: '
            f'{proc.stderr.strip() or proc.returncode}'
        )

    raise BuildError(f'disk usage check failed for {path}')


@dataclass(frozen=True)
class Capacity:
    releases: int
    work: int
    archive: int
    free: int
    inodes: int

    @property
    def shortfall(self):
        return max(0, self.releases + BUILD_RESERVE - RELEASE_BYTES)

    def require_space(self, *, reserve=0, inodes=1):
        if self.free < FREE_BYTES + reserve:
            raise BuildError(f'insufficient disk space: need {FREE_BYTES + reserve - self.free} bytes more')
        if self.inodes < inodes:
            raise BuildError(f'insufficient free inodes: need {inodes - self.inodes} more')

    def require_build(self):
        self.require_space(reserve=HOST_RESERVE, inodes=INODE_RESERVE)
        if self.work > BUILD_BYTES:
            raise BuildError('build capacity exceeded')
        if self.shortfall:
            raise BuildError(f'releases capacity exceeded: need {self.shortfall} bytes more; run lifecycle plan')

    def require_restore(self, size):
        self.require_space(reserve=MARGIN, inodes=4096)
        if self.releases + size + MARGIN > RELEASE_BYTES:
            raise BuildError('insufficient releases capacity for restore; run lifecycle plan')


def check_build_usage(root, releases, paths, *, copy_reserve=0, measure_bytes=disk_bytes):
    if shutil.disk_usage(root).free < FREE_BYTES + copy_reserve:
        raise BuildError('insufficient disk space')
    if measure_bytes(releases) > RELEASE_BYTES:
        raise BuildError('releases capacity exceeded')
    roots = []
    for path in sorted((Path(os.path.abspath(path)) for path in paths if path.exists()),
                       key=lambda item: len(item.parts)):
        if not any(path == parent or parent in path.parents for parent in roots):
            roots.append(path)
    if sum(measure_bytes(path) for path in roots) > BUILD_BYTES:
        raise BuildError('build capacity exceeded')
    if os.statvfs(root).f_favail < 1:
        raise BuildError('insufficient free inodes')


def measure(root, archive):
    paths = [root / 'releases', root / 'build-work']
    if os.path.lexists(archive):
        paths.append(archive)
    device = root.stat().st_dev
    for path in paths:
        if path.is_symlink() or not path.is_dir() or path.stat().st_dev != device:
            raise BuildError(f'unsafe or cross-filesystem capacity path: {path}')
    usage = [disk_bytes(path) for path in paths]
    return Capacity(usage[0], usage[1], usage[2] if len(usage) == 3 else 0,
                    shutil.disk_usage(root).free, os.statvfs(root).f_favail)
