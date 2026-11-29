"""POSIX, non-root simulations of deployment floor paths."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

if os.name == 'posix':
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'deploy' / 'server'))
    import deployment_controller as controller
    import deployment_transaction as transaction
    import release_policy as policy


@unittest.skipUnless(os.name == 'posix', 'controller requires POSIX')
class FloorTest(unittest.TestCase):
    def test_policy_revision_and_marker_are_required(self):
        revision, digest = 'a' * 40, 'b' * 64
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            config = root / 'config'
            config.mkdir(mode=0o700)
            policy_file = config / 'release-policy.json'
            release = root / 'releases' / revision
            data = {policy_file: json.dumps({'version': 1, 'approved': {revision: digest}}).encode(),
                    release / 'REVISION': (revision + '\n').encode(),
                    release / '.release-ready': f'REVISION={revision}\nSHA256={digest}\n'.encode()}
            def read(path, *_args, **_kwargs):
                if path not in data:
                    raise FileNotFoundError('missing policy')
                return data[path]
            with (patch.object(policy, 'POLICY_PATH', policy_file), patch.object(policy, 'ROOT', root),
                  patch.object(policy, 'trusted_path'),
                  patch.object(policy, 'read_root_file', side_effect=read)):
                policy.check_revision(revision)
                data[policy_file] = b'invalid'
                with self.assertRaises(policy.PolicyError):
                    policy.check_revision(revision)
                del data[policy_file]
                with self.assertRaises(FileNotFoundError):
                    policy.check_revision(revision)

    def test_recovery_rejects_unapproved_old_and_keeps_transaction(self):
        old, new = 'a' * 40, 'b' * 40
        with tempfile.TemporaryDirectory() as directory:
            store = transaction.StateStore(directory)
            store.save({'current': old, 'previous': None, 'transaction': {'old': old, 'new': new}})
            with (patch.object(controller, 'current_revision', return_value=new),
                  patch.object(controller, 'no_service_jobs', return_value=True),
                  patch.object(controller, 'validate_release'),
                  patch.object(controller.release_policy, 'check_revision', side_effect=policy.PolicyError('denied')),
                  patch.object(controller, 'stop_and_confirm') as stop,
                  patch.object(controller, 'switch') as switch):
                with self.assertRaises(transaction.TransactionError):
                    controller.recover_if_needed(store)
                stop.assert_called_once()
                switch.assert_not_called()
                self.assertIsNotNone(store.load()['transaction'])

    def test_denied_switch_keeps_current_and_pending_state(self):
        old, candidate = 'a' * 40, 'b' * 40
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            current = root / 'current'
            current.symlink_to('releases/' + candidate)
            store = transaction.StateStore(root)
            state = {'current': old, 'previous': None, 'transaction': {'old': old, 'new': candidate}}
            store.save(state)
            with (patch.object(controller, 'CURRENT', current),
                  patch.object(controller.release_policy, 'check_revision', side_effect=policy.PolicyError('denied')),
                  patch.object(controller, 'stop_and_confirm') as stop,
                  self.assertRaisesRegex(OSError, 'release policy denied switch')):
                controller.switch(old)
            stop.assert_called_once()
            self.assertEqual(os.readlink(current), 'releases/' + candidate)
            self.assertEqual(store.load(), state)

    def test_guard_dropin_is_fixed(self):
        dropin = Path(__file__).resolve().parents[1] / 'deploy' / 'server' / 'travel-release-policy.conf'
        data = dropin.read_bytes()
        self.assertIn(b'ExecStartPre=+/usr/bin/python3 -I -B ', data)
        self.assertIn(b'release_policy.py --check-current', data)

    def test_pending_transaction_needs_live_restart_permit(self):
        revision = 'b' * 40
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            state_file = root / 'state'
            permit_file = root / 'permit'
            state = {'current': 'a' * 40, 'previous': None,
                     'transaction': {'old': 'a' * 40, 'new': revision, 'restart_uncertain': True}}
            data = {state_file: json.dumps(state).encode()}
            def read(path, *_args, **_kwargs):
                if path not in data:
                    raise FileNotFoundError('missing')
                return data[path]
            with (patch.object(policy, 'STATE_PATH', state_file), patch.object(policy, 'PERMIT_PATH', permit_file),
                  patch.object(policy, 'trusted_path'), patch.object(policy, 'read_root_file', side_effect=read),
                  patch.object(policy, 'process_start', return_value=123)):
                with self.assertRaises(FileNotFoundError):
                    policy.check_transaction(revision)
                data[permit_file] = json.dumps({'revision': revision, 'pid': 42, 'start': 123}).encode()
                policy.check_transaction(revision)
                data[permit_file] = json.dumps({'revision': revision, 'pid': 42, 'start': 124}).encode()
                with self.assertRaises(policy.PolicyError):
                    policy.check_transaction(revision)

    def test_forward_repair_stops_before_clearing_uncertainty(self):
        old, new, repair = 'a' * 40, 'b' * 40, 'c' * 40
        with tempfile.TemporaryDirectory() as directory:
            store = transaction.StateStore(directory)
            store.save({'current': old, 'previous': None,
                        'transaction': {'old': old, 'new': new, 'restart_uncertain': True}})
            steps = []
            def stopped():
                self.assertTrue(store.load()['transaction']['restart_uncertain'])
                steps.append('stop')
            def forward(state_store, revision, *_args, **_kwargs):
                self.assertEqual(revision, repair)
                self.assertFalse(state_store.load()['transaction']['restart_uncertain'])
                steps.append('forward')
            with (patch.object(controller, 'open_store', return_value=store),
                  patch.object(controller, 'current_revision', return_value=new),
                  patch.object(controller, 'stop_and_confirm', side_effect=stopped),
                  patch.object(controller, 'validate_release'), patch.object(controller, 'require_loaded_guard'),
                  patch.object(transaction, 'forward', side_effect=forward)):
                controller.forward_repair(repair)
            self.assertEqual(steps, ['stop', 'forward'])
            self.assertIsNotNone(store.load()['transaction'])


if __name__ == '__main__':
    unittest.main()
