"""Dependency-free Linux checks for the admin-only prepare path."""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

if os.name == 'posix':
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'deploy' / 'server'))
    import deploy_pipeline as pipeline


@unittest.skipUnless(os.name == 'posix', 'the deployment pipeline requires POSIX flock')
class PrepareTest(unittest.TestCase):
    def test_prepare_never_deploys_or_switches(self):
        revision, digest, old = 'a' * 40, 'b' * 64, 'c' * 40
        state = {'current': old, 'previous': None, 'transaction': None}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            fd = os.open(root, os.O_RDONLY)
            store = SimpleNamespace(load=lambda: state)
            with (patch.object(pipeline.receiver, 'take_lock', return_value=fd),
                  patch.object(pipeline.controller, 'open_store', return_value=store),
                  patch.object(pipeline.controller, 'current_revision', return_value=old),
                  patch.object(pipeline.controller, 'no_service_jobs', return_value=True),
                  patch.object(pipeline.controller, 'RELEASES', root),
                  patch.object(pipeline.controller, 'STATE', root),
                  patch.object(pipeline.lifecycle.capacity, 'ARCHIVE', root / 'archive'),
                  patch.object(pipeline.receiver, 'accept', return_value=(revision, digest)),
                  patch.object(pipeline.builder, 'build', return_value=(revision, digest)) as build,
                  patch.object(pipeline.controller, 'validate_release', return_value=digest),
                  patch.object(pipeline.controller, 'deploy') as deploy,
                  patch.object(pipeline.controller, 'switch') as switch,
                  patch.object(pipeline.controller, 'restart_and_check') as restart):
                self.assertEqual(pipeline.prepare(9), (revision, digest))
                build.assert_called_once_with(revision, digest, lifecycle_fd=fd)
                deploy.assert_not_called()
                switch.assert_not_called()
                restart.assert_not_called()
                with self.assertRaises(OSError):
                    os.fstat(fd)

    def test_pending_transaction_prevents_receiving(self):
        with tempfile.TemporaryDirectory() as directory:
            fd = os.open(directory, os.O_RDONLY)
            store = SimpleNamespace(load=lambda: {'current': 'a' * 40, 'transaction': {'old': 'a' * 40, 'new': 'b' * 40}})
            with (patch.object(pipeline.receiver, 'take_lock', return_value=fd),
                  patch.object(pipeline.controller, 'open_store', return_value=store),
                  patch.object(pipeline.receiver, 'accept') as accept):
                with self.assertRaisesRegex(pipeline.PipelineError, 'pending transaction'):
                    pipeline.prepare(9)
                accept.assert_not_called()


if __name__ == '__main__':
    unittest.main()
