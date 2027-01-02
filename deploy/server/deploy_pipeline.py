#!/usr/bin/python3
"""Candidate single-lock receive/build/deploy pipeline; no arbitrary paths."""
import os
import subprocess
import sys

import deployment_controller as controller
import deployment_transaction as transaction
import receive_artifact as receiver
import release_builder as builder
import release_lifecycle as lifecycle
import release_tree


class PipelineError(RuntimeError):
    pass


def preflight(revision):
    if revision in lifecycle.archive_index():
        raise PipelineError('archived revision; restore before deployment')


def receive_release(fd, lock, *, prepare=False):
    received = receiver.accept(fd, lifecycle_fd=lock, allow_existing=True, preflight=preflight)
    revision, digest = received
    release = controller.RELEASES / revision
    existing = os.path.lexists(release)
    if existing:
        if controller.validate_release(revision) != digest:
            raise PipelineError('existing release digest mismatch')
        print('RELEASE_REUSED')
    if prepare:
        # Reserve the target before the builder can publish its tree.
        lifecycle.mark_prepared(revision, digest)
    if not existing:
        if builder.build(revision, digest, lifecycle_fd=lock) != received:
            raise PipelineError('builder result does not match received artifact')
        if controller.validate_release(revision) != digest:
            raise PipelineError('release marker does not match received artifact')
    return received


def run(fd):
    lock = receiver.take_lock()
    try:
        store = controller.open_store()
        if controller.recover_if_needed(store):
            raise PipelineError('pending transaction recovered; retry request')
        revision, _ = receive_release(fd, lock)
        state = store.load()
        if state['current'] == revision:
            if (controller.current_revision() != revision or not controller.no_service_jobs() or
                    not controller.health.healthy() or not controller.service_matches_current(revision) or
                    not controller.no_service_jobs()):
                raise PipelineError('already-current release is not healthy')
            lifecycle.clear_prepared(revision)
            print('ALREADY_DEPLOYED\nDEPLOY_OK')
            return
        controller.deploy(revision)
    finally:
        os.close(lock)


def prepare(fd, *, allow_pending=False):
    """Admin-only prebuild; never recover, switch, start or stop the service."""
    lock = receiver.take_lock()
    try:
        state = controller.open_store().load()
        pending = state['transaction']
        if pending is not None and not allow_pending:
            raise PipelineError('pending transaction prevents preparation')
        allowed_current = (state['current'],) if pending is None else (pending['old'], pending['new'], pending.get('forward'))
        if pending is not None and not controller.service_fully_stopped(controller.service_cgroup()):
            raise PipelineError('service must be confirmed stopped for repair preparation')
        if not controller.no_service_jobs() or controller.current_revision() not in allowed_current:
            raise PipelineError('current release or systemd state is uncertain')
        revision, digest = receive_release(fd, lock, prepare=True)
        if controller.open_store().load() != state or controller.current_revision() not in allowed_current or not controller.no_service_jobs():
            raise PipelineError('deployment state changed during preparation')
        print('PREPARE_OK')
        return revision, digest
    finally:
        os.close(lock)


def main():
    if os.geteuid() != 0 or sys.argv[1:] not in ([], ['--prepare'], ['--prepare-repair']):
        print('ERROR: invalid pipeline invocation', file=sys.stderr)
        return 1
    try:
        if sys.argv[1:] in (['--prepare'], ['--prepare-repair']):
            prepare(0, allow_pending=sys.argv[1:] == ['--prepare-repair'])
        else:
            run(0)
    except (PipelineError, controller.DeploymentError, controller.RestartUncertain,
            transaction.TransactionError, receiver.Rejected, receiver.ReceiveError,
            builder.BuildError, release_tree.UnsafeTree, OSError, ValueError, KeyError, TypeError,
            subprocess.SubprocessError) as error:
        print(f'ERROR: pipeline failed: {error}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
