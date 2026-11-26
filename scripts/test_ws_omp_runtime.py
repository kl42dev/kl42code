import fcntl
import hashlib
import importlib.util
import json
import os
import socket
import struct
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[1]
SOURCE=(ROOT/'packages/provider-omp/src/server/wsOmpRuntimeSource.ts').read_text().split('String.raw`',1)[1].rsplit('`;',1)[0]
scope={'__name__':'ws_test'}
exec(compile(SOURCE,'ws-omp-runtime','exec'),scope)


class ReleaseFixture:
    def __init__(self, base):
        self.base = base
        self.root = base / 'managed'
        self.assets = base / 'assets'
        self.assets.mkdir()
        self.home = base / 'home'
        self.home.mkdir()
        self.env = {
            'HOME': str(self.home),
            'PI_CODING_AGENT_DIR': str(base / 'agent'),
            'XDG_STATE_HOME': str(base / 'state'),
            'PATH': str(base) + os.pathsep + os.defpath,
        }
        gh = base / 'gh'
        gh.write_text('#!' + sys.executable + '''
import shutil, sys
from pathlib import Path
args = sys.argv[1:]
assert args[:2] == ['release', 'download']
assert args[3:5] == ['--repo', 'klukacin/t3code-ws-releases']
assert args[5] == '--pattern' and args[7] == '--dir'
tag, name = args[2], args[6]
assets = Path(__file__).parent / 'assets'
with (assets / 'requests').open('a') as requests:
    print(tag, name, file=requests)
try:
    shutil.copyfile(assets / tag / name, Path(args[8]) / name)
except FileNotFoundError:
    sys.exit('no assets match the file pattern')
''')
        gh.chmod(0o755)

    def publish(self, major, *, asset_major=None, version=None, executable_version=None, key=None, release_revision=None, observe_smoke=False):
        version = version or f'{major}.1.0-ws.900010.1'
        tag = f'0.1.12-nightly.20261121.ws-900010.{release_revision or major}'
        folder = self.assets / tag
        folder.mkdir(exist_ok=True)
        raw = self.base / 'binary'
        raw.write_text('#!' + sys.executable + f'''
import json, sys
args = sys.argv[1:]
if args == ['--version']:
    print('omp/{executable_version or version}')
elif '--no-session' in args:
    if {observe_smoke!r} and '--no-skills' in args:
        import fcntl
        with open({str(self.root / 'launch.lock')!r}, 'a') as gate:
            try:
                fcntl.flock(gate, fcntl.LOCK_EX | fcntl.LOCK_NB)
                admitted = True
            except BlockingIOError:
                admitted = False
        with open({str(self.base / 'smoke-admission.log')!r}, 'a') as trace:
            print({major}, admitted, file=trace)
    print(json.dumps({{"type": "ready"}}), flush=True)
    for line in sys.stdin:
        print(json.dumps({{"id": "capabilities", "success": True, "data": {{"capabilities": {{"nativePlanReview": 1, "childApprovals": 1}}}}}}), flush=True)
else:
    if '--session' in args:
        import os
        print(json.dumps({{"args": args, "home": os.environ["HOME"], "agent": os.environ["PI_CODING_AGENT_DIR"], "cwd": os.getcwd()}}))
    else:
        if '--detach' in args:
            import subprocess
            subprocess.Popen(
                [sys.executable, '-c', 'import socket, sys; s = socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); s.sendall(b"ready"); s.recv(1); s.sendall(b"done")', args[args.index('--detach') + 1]],
                close_fds=False, start_new_session=True, stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        print('started-{major}', flush=True)
        sys.stdin.read()
''')
        raw.chmod(0o755)
        archive = folder / f'omp-{version}.tar.gz'
        with tarfile.open(archive, 'w:gz') as tar:
            tar.add(raw, arcname='omp')
        channel = self.assets / 'ws-channel'
        channel.mkdir(exist_ok=True)
        name = 'ws-omp-channel.json' if (asset_major or major) == 18 else 'ws-omp-channel-19.json'
        key = key or ('darwin-arm64' if sys.platform == 'darwin' else 'linux-x64')
        (channel / name).write_text(json.dumps({
            'schemaVersion': 1, 'version': version, 'releaseTag': tag,
            'ompCommit': str(major) * 20, 't3Commit': 'a' * 40,
            'archives': [{'platform': key, 'file': archive.name,
                          'sha256': hashlib.sha256(archive.read_bytes()).hexdigest(),
                          'bytes': archive.stat().st_size}],
        }))
        return version

    def command(self, *args, channel=None, bridge=False, launcher=None, source=SOURCE):
        env = dict(self.env)
        if bridge:
            env['T3CODE_OMP_FORM_BRIDGE'] = '1'
        if launcher is not None:
            argv = [str(self.root / launcher), *args]
        else:
            argv = [sys.executable, '-c', source, '--ws-root', str(self.root)]
            if channel is not None:
                argv += ['--ws-channel', str(channel)]
            argv += args
        return subprocess.run(argv, cwd=self.base, env=env, input='', timeout=30,
                              text=True, capture_output=True)

    def hold(self, launcher, *args):
        return subprocess.Popen([str(self.root / launcher), '--mode', 'rpc-ui', *args],
                                cwd=self.base, env={**self.env, 'T3CODE_OMP_FORM_BRIDGE': '1'},
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)


class BridgeRuntimeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.fixture = ReleaseFixture(Path(temp.name))

    def succeeds(self, result):
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout.strip()

    def fails(self, result, message):
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn(message, result.stderr)

    def test_old_launcher_and_embedded_bridge_select_separate_private_channels(self):
        f = self.fixture
        old = f.publish(18)
        legacy_source = Path(os.environ['WS_OMP_LEGACY_FIXTURE']).read_text() if 'WS_OMP_LEGACY_FIXTURE' in os.environ else SOURCE
        self.succeeds(f.command('update', source=legacy_source))
        original = (f.root / 'active.json').read_bytes()
        self.fails(f.command('update', channel=19), 'OMP 19')
        self.assertEqual((f.root / 'active.json').read_bytes(), original)
        self.assertFalse((f.root / 'omp-bridge').exists())
        requests = f.assets / 'requests'
        self.assertEqual(requests.read_text().splitlines()[-1], 'ws-channel ws-omp-channel-19.json')
        new = f.publish(19)
        self.assertEqual(self.succeeds(f.command('check', source=legacy_source)), old)
        self.assertEqual(self.succeeds(f.command('check', channel=19)), new)
        self.succeeds(f.command('update', channel=19))
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp-bridge')), new)
        self.assertEqual(self.succeeds(f.command('check', launcher='omp-bridge')), new)
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp')), old)
        self.succeeds(f.command('update', source=legacy_source))
        self.assertEqual((f.root / 'active.json').read_bytes(), original)
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp-bridge')), new)
        self.fails(f.command('--mode', 'rpc-ui', launcher='omp-bridge'), 'form support')
        self.assertEqual(self.succeeds(f.command('--mode', 'rpc-ui', launcher='omp-bridge', bridge=True)), 'started-19')
        self.succeeds(f.command('rollback', launcher='omp-bridge'))
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp-bridge')), old)
        self.assertEqual(self.succeeds(f.command('--mode', 'rpc-ui', launcher='omp-bridge')), 'started-18')
        self.succeeds(f.command('update', launcher='omp-bridge'))
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp-bridge')), new)

    def test_channel_major_artifact_platform_and_binary_version_are_checked(self):
        f = self.fixture
        f.publish(19, asset_major=18)
        self.fails(f.command('update'), 'major')
        f.publish(18, asset_major=19)
        self.fails(f.command('update', channel=19), 'major')
        wrong_platform = 'linux-x64' if sys.platform == 'darwin' else 'darwin-arm64'
        f.publish(19, key=wrong_platform)
        self.fails(f.command('update', channel=19), 'artifact for this platform')
        f.publish(19, executable_version='18.1.0')
        self.fails(f.command('update', channel=19), 'executable version')
        self.assertFalse((f.root / 'active-bridge.json').exists())

    def test_archive_and_receipts_preserve_previous_version_on_failed_update(self):
        f = self.fixture
        old = f.publish(18)
        self.succeeds(f.command('update'))
        first = (f.root / 'active.json').read_bytes()
        self.assertEqual(json.loads(first)['ompCommit'], '18' * 20)
        new = f.publish(18, version='18.1.0-ws.900010.2', release_revision=20)
        archive = f.assets / '0.1.12-nightly.20261121.ws-900010.20' / f'omp-{new}.tar.gz'
        content = archive.read_bytes()
        archive.unlink()
        self.fails(f.command('update'), 'asset is unavailable')
        archive.write_bytes(content + b'drift')
        self.fails(f.command('update'), 'checksum')
        self.assertEqual((f.root / 'active.json').read_bytes(), first)
        archive.write_bytes(content)
        self.succeeds(f.command('update', launcher='omp'))
        self.assertEqual((f.root / 'previous.json').read_bytes(), first)
        manifest = f.assets / 'ws-channel/ws-omp-channel.json'
        metadata = json.loads(manifest.read_text())
        metadata['archives'][0]['sha256'] = '1' * 64
        manifest.write_text(json.dumps(metadata))
        self.fails(f.command('update', launcher='omp'), 'refusing overwrite')
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp')), new)
        self.succeeds(f.command('rollback', launcher='omp'))
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp')), old)

    def test_launcher_preserves_home_cwd_and_session_arguments(self):
        f = self.fixture
        f.publish(18)
        self.succeeds(f.command('update'))
        args = ['--session', 'existing.json']
        observed = json.loads(self.succeeds(f.command(*args, launcher='omp')))
        self.assertEqual(observed, {
            'args': args, 'home': f.env['HOME'], 'agent': f.env['PI_CODING_AGENT_DIR'],
            'cwd': str(f.base.resolve()),
        })
        self.assertEqual(list(f.home.iterdir()), [])
        self.assertFalse(Path(f.env['PI_CODING_AGENT_DIR']).exists())

    def test_installed_launcher_defers_rollback_until_runtime_exits(self):
        f = self.fixture
        f.publish(18)
        new = f.publish(19)
        self.succeeds(f.command('update'))
        self.succeeds(f.command('update', channel=19))
        rendezvous = f.base / 'ready.sock'
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
            listener.bind(str(rendezvous))
            listener.listen()
            listener.settimeout(10)
            with f.hold('omp-bridge', '--detach', str(rendezvous)) as running:
                try:
                    detached, _ = listener.accept()
                    with detached:
                        detached.settimeout(10)
                        self.assertEqual(detached.recv(5, socket.MSG_WAITALL), b'ready')
                        self.assertEqual(running.stdout.readline().strip(), 'started-19')
                        self.fails(f.command('rollback', launcher='omp-bridge'), 'still in use')
                        self.assertEqual(self.succeeds(f.command('--version', launcher='omp-bridge')), new)
                        running.communicate(timeout=20)
                        self.assertEqual(running.returncode, 0)
                        self.succeeds(f.command('rollback', launcher='omp-bridge'))
                        detached.sendall(b'x')
                        self.assertEqual(detached.recv(4, socket.MSG_WAITALL), b'done')
                finally:
                    if not running.stdin.closed:
                        running.communicate(timeout=20)

    def test_mixed_managed_instances_report_how_to_retry(self):
        f = self.fixture
        old = f.publish(18)
        new = f.publish(19)
        self.succeeds(f.command('update'))
        self.succeeds(f.command('update', channel=19))
        for major, holder, contender in [(18, 'omp', 'omp-bridge'), (19, 'omp-bridge', 'omp')]:
            with self.subTest(major=major), f.hold(holder) as running:
                try:
                    self.assertEqual(running.stdout.readline().strip(), f'started-{major}')
                    blocked = f.command('--mode', 'rpc-ui', launcher=contender, bridge=True)
                    self.fails(blocked, 'different major version')
                    self.assertIn('sessions and wait for its daemon to exit', blocked.stderr)
                    self.assertIn('Use Update on each managed OMP instance', blocked.stderr)
                    self.succeeds(f.command('--mode', 'rpc-ui', launcher=holder, bridge=True))
                finally:
                    running.communicate(timeout=20)
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp')), old)
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp-bridge')), new)

    def test_legacy_rollback_keeps_working_after_a_same_major_update(self):
        f = self.fixture
        old = f.publish(18)
        first = f.publish(19)
        self.succeeds(f.command('update'))
        self.succeeds(f.command('update', channel=19))
        second = f.publish(19, version='19.1.0-ws.900010.2', release_revision=21)
        self.succeeds(f.command('update', launcher='omp-bridge'))
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp-bridge')), second)
        self.succeeds(f.command('rollback', launcher='omp-bridge'))
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp-bridge')), first)
        self.succeeds(f.command('rollback', '--legacy', launcher='omp-bridge'))
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp-bridge')), old)
        receipts = (f.root / 'active-bridge.json').read_bytes()
        self.succeeds(f.command('rollback', '--legacy', launcher='omp-bridge'))
        self.assertEqual((f.root / 'active-bridge.json').read_bytes(), receipts)

    def test_installed_smoke_excludes_launch_admission_until_activation(self):
        f = self.fixture
        old = f.publish(18, observe_smoke=True)
        new = f.publish(19, observe_smoke=True)
        self.succeeds(f.command('update'))
        self.succeeds(f.command('update', channel=19))
        self.succeeds(f.command('rollback', '--legacy', launcher='omp-bridge'))
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp-bridge')), old)
        self.succeeds(f.command('update', launcher='omp-bridge'))
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp-bridge')), new)
        self.assertEqual((f.base / 'smoke-admission.log').read_text().splitlines(),
                         ['18 True', '19 True', '18 False', '19 False'])

    def test_detached_daemon_and_handover_defer_rollback(self):
        f = self.fixture
        f.publish(18)
        new = f.publish(19)
        self.succeeds(f.command('update'))
        self.succeeds(f.command('update', channel=19))
        daemon = f.base / 'custom-daemon'
        daemon.mkdir()
        f.env['OMP_DAEMON_DIR'] = str(daemon)
        with (daemon / 'daemon.lock').open('wb') as handle:
            hold_native_lock(handle)
            self.fails(f.command('rollback', launcher='omp-bridge'), 'still in use')
            self.fails(f.command('--mode', 'rpc-ui', launcher='omp'), 'different major version')
            self.succeeds(f.command('--mode', 'rpc-ui', launcher='omp-bridge', bridge=True))
        handover = daemon / 'handover.json'
        handover.write_text(json.dumps({'pid': os.getpid()}))
        self.fails(f.command('rollback', launcher='omp-bridge'), 'still in use')
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp-bridge')), new)
        handover.unlink()
        self.succeeds(f.command('rollback', launcher='omp-bridge'))

    def test_native_sidecar_and_unknown_ownership_defer_activation_and_rollback(self):
        f = self.fixture
        f.publish(18)
        new = f.publish(19)
        self.succeeds(f.command('update'))
        owners = f.home / '.omp/run/session-owners'
        owners.mkdir(mode=0o700, parents=True)
        with (owners / 'fixed-id').open('wb') as handle:
            hold_native_lock(handle)
            self.fails(f.command('update', channel=19), 'staged')
            self.assertTrue((f.root / 'versions' / new / 'receipt.json').is_file())
            self.assertFalse((f.root / 'active-bridge.json').exists())
        self.succeeds(f.command('update', channel=19))
        active = (f.root / 'active-bridge.json').read_bytes()
        with (owners / 'fixed-id').open('wb') as handle:
            hold_native_lock(handle)
            self.fails(f.command('rollback', launcher='omp-bridge'), 'still in use')
        (owners / 'fixed-id').unlink()
        (owners / 'fixed-id').symlink_to(f.base / 'unknown')
        self.fails(f.command('rollback', launcher='omp-bridge'), 'verify')
        self.assertEqual((f.root / 'active-bridge.json').read_bytes(), active)
        (owners / 'fixed-id').unlink()
        self.succeeds(f.command('rollback', launcher='omp-bridge'))

    def test_darwin_inspection_ignores_only_unrelated_mount_warnings(self):
        f = self.fixture
        binary = f.root / 'versions/18.1.0-ws.900010.1/dist/omp'
        binary.parent.mkdir(parents=True)
        binary.touch()

        def mount_warning(path):
            return (f"lsof: WARNING: can't stat() nfs file system {path}\n"
                    "      Output information may be incomplete.\n").encode()

        warning = mount_warning('/Volumes/Unreachable archive')
        for status, stdout, stderr, running in (
            (1, b'', warning, False),
            (0, b'1234\n', warning, True),
            (1, b'', mount_warning(f.root.resolve()), None),
            (1, b'', warning + b'lsof: status error on runtime: Permission denied\n', None),
            (2, b'', warning, None),
        ):
            with self.subTest(status=status, stderr=stderr, running=running):
                with patch.object(sys, 'platform', 'darwin'), patch.object(
                    subprocess, 'run', return_value=subprocess.CompletedProcess([], status, stdout, stderr),
                ):
                    if running is None:
                        with self.assertRaisesRegex(RuntimeError, 'Could not inspect'):
                            scope['untracked_runtime_running'](f.root, 18)
                    else:
                        self.assertIs(scope['untracked_runtime_running'](f.root, 18), running)

    def test_deactivate_reverses_first_activation_and_refuses_when_previous_or_busy(self):
        # Enforces: [R-STATUS-1] [R-STATUS-2]
        f = self.fixture
        v1 = f.publish(19, version='19.1.0-ws.900010.1', release_revision=30)
        # Idempotent when nothing is installed yet.
        self.assertIn('already inactive', self.succeeds(f.command('deactivate', channel=19)))

        # First install with no prior channel-18 receipt has previous=None and can be deactivated.
        self.succeeds(f.command('install', channel=19))
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp-bridge')), v1)
        self.assertIsNone(json.loads((f.root / 'active-bridge.json').read_text())['previous'])

        # Deactivate refuses while a runtime process holds run-19.lock.
        with f.hold('omp-bridge') as running:
            try:
                self.assertEqual(running.stdout.readline().strip(), 'started-19')
                self.fails(f.command('deactivate', channel=19), 'still in use')
                self.assertTrue((f.root / 'active-bridge.json').is_file())
                self.assertTrue((f.root / 'omp-bridge').is_file())
            finally:
                if running.stdin and not running.stdin.closed:
                    running.stdin.close()
                if running.stdout and not running.stdout.closed:
                    running.stdout.close()
                running.wait()
                if running.poll() is None:
                    os.kill(running.pid, 9)
                    running.wait()

        # Deactivate refuses while a native daemon lock is held.
        daemon = f.base / 'deactivate-daemon'
        daemon.mkdir()
        f.env['OMP_DAEMON_DIR'] = str(daemon)
        with (daemon / 'daemon.lock').open('wb') as handle:
            hold_native_lock(handle)
            self.fails(f.command('deactivate', channel=19), 'still in use')
        del f.env['OMP_DAEMON_DIR']

        # Deactivate succeeds once idle, removes receipt and launcher, preserves versions/ cache, and is idempotent.
        self.assertIn('deactivated', self.succeeds(f.command('deactivate', launcher='omp-bridge')))
        self.assertFalse((f.root / 'active-bridge.json').exists())
        self.assertFalse((f.root / 'omp-bridge').exists())
        self.assertTrue((f.root / 'versions' / v1 / 'receipt.json').is_file())
        self.assertIn('already inactive', self.succeeds(f.command('deactivate', channel=19)))

        # Re-installing after deactivate reuses the staged version without failing, then a second version records previous.
        self.succeeds(f.command('install', channel=19))
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp-bridge')), v1)
        v2 = f.publish(19, version='19.1.0-ws.900010.2', release_revision=31)
        self.succeeds(f.command('update', channel=19))
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp-bridge')), v2)

        # Once a previous receipt exists, deactivate refuses and points callers to rollback.
        self.fails(f.command('deactivate', channel=19), 'use rollback instead of deactivate')
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp-bridge')), v2)
        self.succeeds(f.command('rollback', channel=19))
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp-bridge')), v1)

    def test_expected_receipt_precondition_and_interrupted_deactivate_retry(self):
        # Enforces: [R-STATUS-1]
        f = self.fixture
        v1 = f.publish(19, version='19.1.0-ws.900010.1', release_revision=40)
        id_empty = scope['receipt_identity'](f.root, 19)
        self.assertRegex(id_empty, r'^[0-9a-f]{64}$')

        # Install checks --ws-expected-receipt under activation_lock.
        self.succeeds(f.command('--ws-expected-receipt', id_empty, 'install', channel=19))
        id_v1 = scope['receipt_identity'](f.root, 19)
        self.assertNotEqual(id_v1, id_empty)

        # Out-of-band / stale expected receipt MUST be rejected without mutating receipts.
        v2 = f.publish(19, version='19.1.0-ws.900010.2', release_revision=41)
        self.fails(
            f.command('--ws-expected-receipt', id_empty, 'update', channel=19),
            'receipt changed',
        )
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp-bridge')), v1)

        # Matching expected receipt allows update, then stale rollback is rejected while matching rollback succeeds.
        self.succeeds(f.command('--ws-expected-receipt', id_v1, 'update', channel=19))
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp-bridge')), v2)
        id_v2 = scope['receipt_identity'](f.root, 19)
        self.assertNotEqual(id_v2, id_v1)

        self.fails(
            f.command('--ws-expected-receipt', id_v1, 'rollback', channel=19),
            'receipt changed',
        )
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp-bridge')), v2)
        self.succeeds(f.command('--ws-expected-receipt', id_v2, 'rollback', channel=19))
        self.assertEqual(self.succeeds(f.command('--version', launcher='omp-bridge')), v1)

        # Simulate interrupted deactivation: remove active-bridge.json while leaving omp-bridge launcher behind.
        (f.root / 'active-bridge.json').unlink()
        self.assertTrue((f.root / 'omp-bridge').is_file())
        id_dangling = scope['receipt_identity'](f.root, 19)
        self.assertNotEqual(id_dangling, id_empty)
        self.fails(
            f.command('--ws-expected-receipt', id_empty, 'deactivate', channel=19),
            'receipt changed',
        )
        self.assertTrue((f.root / 'omp-bridge').is_file())
        self.assertIn(
            'deactivated',
            self.succeeds(f.command('--ws-expected-receipt', id_dangling, 'deactivate', channel=19)),
        )
        self.assertFalse((f.root / 'omp-bridge').exists())
        self.assertEqual(scope['receipt_identity'](f.root, 19), id_empty)

    @unittest.skipUnless(sys.platform == 'linux', 'legacy abstract Unix sockets are Linux-only')
    def test_legacy_abstract_socket_blocks_activation(self):
        f = self.fixture
        f.publish(18)
        f.publish(19)
        self.succeeds(f.command('update'))
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as owner:
            owner.bind('\0omp-file-lock-fd2369b07663f0a38acc02576d713a4a')
            self.fails(f.command('update', channel=19), 'still in use')
            self.assertFalse((f.root / 'active-bridge.json').exists())
        self.succeeds(f.command('update', channel=19))


def hold_native_lock(file):
    if sys.platform == 'linux':
        lock = struct.pack('@hhqqi4x', fcntl.F_WRLCK, os.SEEK_SET, 0, 0, 0)
        fcntl.fcntl(file, fcntl.F_OFD_SETLK, lock)
    else:
        fcntl.flock(file, fcntl.LOCK_EX)


class RuntimeTests(unittest.TestCase):
 def test_channel_rejects_path_escape_and_public_tags(self):
  channel={'schemaVersion':1,'version':'18.18.3-ws.900003.1','releaseTag':'v18.18.3','ompCommit':'a'*40,'t3Commit':'b'*40,'archives':[]}
  with self.assertRaises(ValueError):scope['validate'](channel)
  channel['releaseTag']='0.1.8-nightly.20261109.ws-900003.1'
  channel['archives']=[{'platform':'darwin-arm64','file':'../omp.tar.gz','sha256':'a'*64,'bytes':1}]
  with self.assertRaises(ValueError):scope['validate'](channel)

 def test_build_overlay_rejects_drift_and_double_apply(self):
  spec=importlib.util.spec_from_file_location('overlay',ROOT/'scripts/ws-omp-build-overlay.py');module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
  source='export async function canSelfUpdate(): Promise<boolean> {\n}\n): Promise<ReleaseInfo> {\n}\nexport async function runUpdateCommand(opts: UpdateOptions): Promise<UpdateOutcome> {\n}'
  patched=module.overlay(source)
  self.assertEqual(patched.count('throw new Error("WS OMP'),2)
  with self.assertRaises(ValueError):module.overlay(patched)
  with self.assertRaises(ValueError):module.overlay('changed')
  with tempfile.TemporaryDirectory() as tmp:
   base=Path(tmp); cli=base/'packages/coding-agent/src/cli';cli.mkdir(parents=True)
   target=cli/'update-cli.ts';target.write_text(source)
   main=cli.parent/'main.ts';main.write_text('changed')
   (cli.parent.parent/'package.json').write_text('{"version":"18.22.2"}')
   worker=cli/'auto-update.ts'
   original_worker='export async function runAutoUpdateWorker(): Promise<never> {\n startWorker();\n}'
   worker.write_text(original_worker)
   failed=subprocess.run([sys.executable,str(ROOT/'scripts/ws-omp-build-overlay.py'),str(base)],capture_output=True)
   self.assertNotEqual(failed.returncode,0);self.assertEqual(target.read_text(),source)
   self.assertEqual(worker.read_text(),original_worker)
   main.write_text('async function checkForNewVersion(currentVersion: string): Promise<string | undefined> {\n return fetchBuild();\n}')
   subprocess.run([sys.executable,str(ROOT/'scripts/ws-omp-build-overlay.py'),str(base)],capture_output=True,check=True)
   self.assertIn('return undefined; // WS launcher owns release checks.',main.read_text())
   self.assertIn('throw new Error("WS OMP updates require the private WS launcher.");',worker.read_text())


if __name__=='__main__':unittest.main()
