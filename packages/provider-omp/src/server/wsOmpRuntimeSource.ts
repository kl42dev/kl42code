export const WS_OMP_RUNTIME_SOURCE = String.raw`
import errno,fcntl,hashlib,json,os,platform,re,stat,struct,subprocess,sys,tarfile,tempfile
from contextlib import ExitStack, contextmanager
from pathlib import Path
REPOSITORY='klukacin/t3code-ws-releases'
CHANNELS = {18: 'ws-omp-channel.json', 19: 'ws-omp-channel-19.json'}
VERSION=re.compile(r'^\d+\.\d+\.\d+-ws\.[1-9]\d*\.[1-9]\d*$')
TAG=re.compile(r'^\d+\.\d+\.\d+-nightly\.\d{8}\.ws-\d{6}\.[1-9]\d*$')
SHA=re.compile(r'^[0-9a-f]{64}$')
COMMIT=re.compile(r'^[0-9a-f]{40}$')

class MixedMajorError(RuntimeError):
    pass


def major(record):
    return int(record['version'].split('.', 1)[0])


def read_json(path):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return None


def digest(path):
    h=hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda:f.read(1024*1024),b''): h.update(chunk)
    return h.hexdigest()

def download(tag,name,directory):
    try: result=subprocess.run(['gh','release','download',tag,'--repo',REPOSITORY,'--pattern',name,'--dir',str(directory)],capture_output=True)
    except FileNotFoundError: raise RuntimeError('Install GitHub CLI and authenticate it for '+REPOSITORY+' on this host.')
    if result.returncode:
        error = result.stderr.lower()
        if b'no assets match' in error or b'no assets to download' in error:
            if name == CHANNELS[19]:
                raise RuntimeError('The private OMP 19 channel is not published yet.')
            raise RuntimeError('Private WS OMP asset is unavailable: ' + name)
        raise RuntimeError('Private WS OMP download failed. Authenticate gh for '+REPOSITORY+' on this host; no upstream fallback is allowed.')

def validate(channel, channel_major=18):
    if channel.get('schemaVersion')!=1 or not VERSION.fullmatch(channel.get('version','')) or not TAG.fullmatch(channel.get('releaseTag','')):
        raise ValueError('Invalid WS OMP channel')
    if major(channel) != channel_major:
        raise ValueError(f'Invalid major for the private OMP {channel_major} channel')
    if not all(COMMIT.fullmatch(channel.get(k,'')) for k in ['ompCommit','t3Commit']): raise ValueError('Missing source provenance')
    names=set(); platforms=set()
    for item in channel['archives']:
        name=item['file']; key=item['platform']
        if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]*\.tar\.gz',name) or name in names or key in platforms: raise ValueError('Invalid or duplicate archive')
        if key not in ['darwin-arm64','linux-x64'] or not SHA.fullmatch(item['sha256']) or type(item['bytes']) is not int or item['bytes']<=0: raise ValueError('Invalid archive metadata')
        names.add(name);platforms.add(key)
    return channel

def channel(channel_major):
    with tempfile.TemporaryDirectory(prefix='ws-omp-channel-') as tmp:
        name = CHANNELS[channel_major]
        download('ws-channel', name, Path(tmp))
        release = validate(json.loads((Path(tmp) / name).read_text()), channel_major)
    supported = {
        ('Darwin', 'arm64'): 'darwin-arm64',
        ('Linux', 'x86_64'): 'linux-x64',
    }
    key = supported.get((platform.system(), platform.machine()))
    artifact = next((a for a in release['archives'] if a['platform'] == key), None)
    if artifact is None:
        raise RuntimeError('No private WS OMP artifact for this platform')
    return release, artifact


def validate_receipt(record):
    if (not VERSION.fullmatch(record.get('version', '')) or major(record) not in CHANNELS
            or not TAG.fullmatch(record.get('releaseTag', ''))
            or not all(COMMIT.fullmatch(record.get(k, '')) for k in ('ompCommit', 't3Commit'))
            or not all(SHA.fullmatch(record.get(k, '')) for k in ('sha256', 'binarySha256'))):
        raise ValueError('Invalid WS OMP activation receipt')
    return record


def receipt(path):
    record = read_json(path)
    return None if record is None else validate_receipt(record)


def activation(root, channel_major):
    if channel_major == 18:
        active = receipt(root / 'active.json')
        previous = receipt(root / 'previous.json')
        if any(record is not None and major(record) != 18 for record in (active, previous)):
            raise ValueError('Invalid major in the legacy WS OMP activation')
        return active, previous
    state = read_json(root / 'active-bridge.json')
    if state is None:
        return None, None
    active = validate_receipt(state['active'])
    previous = state['previous']
    return active, None if previous is None else validate_receipt(previous)


def canonical_receipt(record):
    if record is None:
        return None
    return {
        'binarySha256': record['binarySha256'],
        'ompCommit': record['ompCommit'],
        'releaseTag': record['releaseTag'],
        'sha256': record['sha256'],
        't3Commit': record['t3Commit'],
        'version': record['version'],
    }


def receipt_identity(root, channel_major):
    launcher_present = (root / ('omp-bridge' if channel_major == 19 else 'omp')).exists()
    try:
        active, previous = activation(root, channel_major)
        payload = {
            'active': canonical_receipt(active),
            'channelMajor': str(channel_major),
            'launcherPresent': launcher_present,
            'previous': canonical_receipt(previous),
        }
    except (ValueError, KeyError, TypeError, json.JSONDecodeError):
        h = hashlib.sha256()
        names = ('active-bridge.json',) if channel_major == 19 else ('active.json', 'previous.json')
        for name in names:
            p = root / name
            h.update(name.encode('utf-8') + b'\0')
            if p.exists():
                h.update(p.read_bytes())
            h.update(b'\0')
        payload = {
            'channelMajor': str(channel_major),
            'corruptDigest': h.hexdigest(),
            'launcherPresent': launcher_present,
        }
    return hashlib.sha256(
        json.dumps(payload, sort_keys=True, separators=(',', ':')).encode('utf-8')
    ).hexdigest()


def verify_expected_receipt(root, channel_major, expected_receipt):
    if expected_receipt is None:
        return
    if receipt_identity(root, channel_major) != expected_receipt:
        raise RuntimeError('WS OMP runtime receipt changed; refresh and retry.')


def runtime(root,record):
    destination = root / 'versions' / record['version']
    if receipt(destination / 'receipt.json') != record:
        raise ValueError('WS OMP activation no longer matches its installed receipt')
    path=destination/'dist'/'omp'
    if not path.is_file() or digest(path)!=record['binarySha256']: raise ValueError('WS OMP executable no longer matches its receipt')
    return path


def write_json(path,value):
    with tempfile.NamedTemporaryFile(mode='w',dir=path.parent,delete=False) as f:
        temporary=Path(f.name);json.dump(value,f);f.flush();os.fsync(f.fileno())
    temporary.replace(path)

def smoke(binary, version):
    with tempfile.TemporaryDirectory(prefix='ws-omp-smoke-') as tmp:
        env={'PATH':os.environ.get('PATH','/usr/bin:/bin'),'HOME':tmp,'PI_CODING_AGENT_DIR':tmp+'/agent','XDG_CONFIG_HOME':tmp+'/config','XDG_DATA_HOME':tmp+'/data','XDG_CACHE_HOME':tmp+'/cache','XDG_STATE_HOME':tmp+'/state','OMP_DAEMON_DIR':tmp+'/daemon','CI':'true','PI_NO_TITLE':'1','ANTHROPIC_API_KEY':'fixture-not-a-real-key'}
        detected = subprocess.run([str(binary), '--version'], env=env, cwd=tmp,
                                  capture_output=True, text=True, timeout=10, check=True)
        raw_version = detected.stdout.strip().removeprefix('omp/')
        if raw_version not in (version, version.split('-ws.', 1)[0]):
            raise RuntimeError('WS OMP executable version does not match its channel')
        process=subprocess.Popen([str(binary),'--mode','rpc','--no-session','--no-extensions','--no-skills','--model','anthropic/claude-haiku-4-5'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,cwd=tmp,env=env)
        import selectors,time
        selector=selectors.DefaultSelector();selector.register(process.stdout,selectors.EVENT_READ)
        deadline=time.monotonic()+30;ready=False;verified=False;pending=b''
        try:
            while not verified:
                remaining=deadline-time.monotonic()
                if remaining<=0 or not selector.select(remaining): raise RuntimeError('WS OMP capability probe timed out')
                chunk=os.read(process.stdout.fileno(),65536)
                if not chunk: raise RuntimeError('WS OMP exited before capability response')
                pending+=chunk
                if len(pending)>1024*1024: raise RuntimeError('WS OMP capability response exceeded limit')
                while b'\n' in pending:
                    line,pending=pending.split(b'\n',1)
                    try: frame=json.loads(line)
                    except ValueError: continue
                    if frame.get('type')=='ready' and not ready:
                        ready=True;process.stdin.write(b'{"id":"capabilities","type":"get_state"}\n');process.stdin.flush()
                    if frame.get('id')=='capabilities':
                        caps=frame.get('data',{}).get('capabilities',{})
                        if not ready or frame.get('success') is not True or caps.get('nativePlanReview')!=1 or caps.get('childApprovals')!=1: raise RuntimeError('WS OMP capabilities were not verified')
                        verified=True
            process.stdin.close();process.wait(timeout=10)
            if process.returncode!=0: raise RuntimeError('WS OMP capability probe failed')
        finally:
            selector.close();process.stdout.close()
            if not process.stdin.closed: process.stdin.close()
            if process.poll() is None: process.kill();process.wait()

def stage_release(root, channel_major):
    release, artifact = channel(channel_major)
    versions = root / 'versions'
    versions.mkdir(parents=True, exist_ok=True)
    version = release['version']
    destination = versions / version
    release_record = {key: release[key] for key in ('version', 'releaseTag', 'ompCommit', 't3Commit')}
    release_record['sha256'] = artifact['sha256']
    if destination.exists():
        record = receipt(destination / 'receipt.json')
        if record is None or any(record.get(key) != value for key, value in release_record.items()):
            raise RuntimeError('Published WS OMP version changed; refusing overwrite')
        return record, runtime(root, record)
    else:
        with tempfile.TemporaryDirectory(prefix='.staging-',dir=versions) as tmp:
            stage=Path(tmp);download(release['releaseTag'],artifact['file'],stage);archive=stage/artifact['file']
            if archive.stat().st_size!=artifact['bytes'] or digest(archive)!=artifact['sha256']: raise RuntimeError('WS OMP archive checksum mismatch')
            dist=stage/'dist';dist.mkdir()
            with tarfile.open(archive) as tar:
                for member in tar.getmembers():
                    if not (member.isfile() or member.isdir()): raise ValueError('WS OMP archive contains a link or special file')
                tar.extractall(dist,filter='data')
            binary=dist/'omp'
            if not binary.is_file() or not os.access(binary,os.X_OK): raise ValueError('WS OMP archive has no executable')
            smoke(binary, version)
            record = {**release_record, 'binarySha256': digest(binary)}
            write_json(stage / 'receipt.json', record)
            archive.unlink()
            stage.rename(destination)
    return record, None


@contextmanager
def activation_lock(root):
    with (root / 'launch.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def try_lock_runtime(handle):
    try:
        fcntl.lockf(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as error:
        if error.errno not in (errno.EACCES, errno.EAGAIN):
            raise
        return False
    return True


def native_lock_held(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return False
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid():
            raise ValueError('Unexpected OMP lock file')
        if sys.platform == 'linux':
            layout = struct.Struct('@hhqqi4x')
            query = layout.pack(fcntl.F_RDLCK, os.SEEK_SET, 0, 0, 0)
            command, index = fcntl.F_OFD_GETLK, 0
        else:
            layout = struct.Struct('@qqihh')
            query = layout.pack(0, 0, 0, fcntl.F_RDLCK, os.SEEK_SET)
            command, index = fcntl.F_GETLK, 3
        kind = layout.unpack(fcntl.fcntl(fd, command, query))[index]
        if kind not in (fcntl.F_UNLCK, fcntl.F_RDLCK, fcntl.F_WRLCK):
            raise ValueError('Unexpected OMP lock status')
        return kind != fcntl.F_UNLCK
    finally:
        os.close(fd)


def owner_files(directory):
    try:
        st = directory.lstat()
    except FileNotFoundError:
        return ()
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.geteuid() or st.st_mode & 0o077:
        raise ValueError('Unexpected OMP session lease directory')
    return directory.iterdir()


def daemon_busy(directory):
    if native_lock_held(directory / 'daemon.lock'):
        return True
    handover = read_json(directory / 'handover.json')
    if handover is None:
        return False
    pid = handover['pid']
    if type(pid) is not int or pid <= 0:
        raise ValueError('Unexpected OMP daemon handover')
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


def lsof_inspection_failed(stderr, binaries):
    # lsof can report a mount lookup failure outside the inspected executables.
    mount_warning = re.compile(
        rb"lsof: WARNING: can't stat\(\) [^\n]+? file system (/[^\n]*)\n"
        rb"[ \t]+Output information may be incomplete\.\n"
    )
    while stderr:
        warning = mount_warning.match(stderr)
        if warning is None:
            return True
        mount = Path(os.fsdecode(warning[1]))
        if any(Path(binary).is_relative_to(mount) for binary in binaries):
            return True
        stderr = stderr[warning.end():]
    return False


def untracked_runtime_running(root, runtime_major=None):
    # Old launchers and detached daemons can run without the launcher's lifetime lock.
    version = '*' if runtime_major is None else f'{runtime_major}.*-ws.*'
    binaries = {str(path.resolve()) for path in (root / 'versions').glob(f'{version}/dist/omp')}
    if not binaries:
        return False
    if sys.platform == 'darwin':
        result = subprocess.run(['/usr/sbin/lsof', '-nP', '-t', '+w', '-a', '-d', 'txt', '--',
                                 *sorted(binaries)], capture_output=True, timeout=10)
        if result.returncode not in (0, 1) or lsof_inspection_failed(result.stderr, binaries):
            raise RuntimeError('Could not inspect running WS OMP executables')
        return bool(result.stdout)
    for entry in Path('/proc').iterdir():
        if not entry.name.isdecimal():
            continue
        try:
            if (entry.stat().st_uid == os.geteuid()
                    and os.readlink(entry / 'exe').removesuffix(' (deleted)') in binaries):
                return True
        except (FileNotFoundError, ProcessLookupError):
            pass
        except PermissionError:
            try:
                if (entry / 'comm').read_text().strip() == 'omp':
                    raise RuntimeError('Could not inspect a running OMP executable') from None
            except FileNotFoundError:
                pass
    return False


def runtime_state_dirs():
    config_dir = (os.environ.get('PI_CONFIG_DIR') or '.omp').lstrip('/')
    state = {Path.home() / config_dir / 'run'}
    if xdg := os.environ.get('XDG_STATE_HOME'):
        state.add(Path(xdg) / 'omp' / 'run')
    return state


def daemon_running():
    daemons = {path / 'daemon' for path in runtime_state_dirs()}
    if override := os.environ.get('OMP_DAEMON_DIR'):
        daemons.add(Path(override))
    return any(daemon_busy(directory) for directory in daemons)


def verify_native_idle(root):
    if os.environ.get('OMP_DAEMON_TCP'):
        raise RuntimeError('Could not verify that the configured OMP TCP daemon is idle.')
    owners = {path / 'session-owners' for path in runtime_state_dirs()}
    if override := os.environ.get('PI_TEST_SESSION_OWNERS_DIR'):
        owners.add(Path(override))
    try:
        # On Linux the legacy socket name is a hash, including when there is no sidecar.
        old_lease = sys.platform == 'linux' and any(
            line.rsplit(maxsplit=1)[-1].startswith('@omp-file-lock-')
            for line in Path('/proc/net/unix').read_text().splitlines() if line
        )
        busy = (old_lease or untracked_runtime_running(root)
                or any(native_lock_held(path) for directory in owners for path in owner_files(directory))
                or daemon_running())
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError) as error:
        raise RuntimeError('Could not verify that OMP session and daemon ownership is idle.') from error
    if busy:
        raise RuntimeError('WS OMP runtime is still in use. Close its sessions and let its daemon exit before retrying.')


def write_launcher(root, name, source):
    launcher = root / name
    temporary = root / (name + '.new')
    temporary.write_text('#!' + sys.executable + '\n' + source)
    temporary.chmod(0o755)
    temporary.replace(launcher)


def activate(root, channel_major, candidate, active, previous, source):
    # The caller holds launch.lock through the installed executable's probe and activation.
    initial_bridge = channel_major == 19 and active is None
    crossing = initial_bridge or (active is not None and major(active) != major(candidate))
    if crossing:
        with (root / 'run-18.lock').open('a+') as old, (root / 'run-19.lock').open('a+') as new:
            if not (try_lock_runtime(old) and try_lock_runtime(new)):
                raise RuntimeError('WS OMP runtime is still in use. Close its sessions and let its daemon exit before retrying.')
            verify_native_idle(root)
    if channel_major == 19:
        if initial_bridge:
            previous, _ = activation(root, 18)
            if previous is not None:
                runtime(root, previous)
                write_launcher(root, 'omp', source)
        write_launcher(root, 'omp-bridge', source)
        write_json(root / 'active-bridge.json', {'active': candidate, 'previous': previous})
    else:
        write_launcher(root, 'omp', source)
        if previous is not None:
            write_json(root / 'previous.json', previous)
        write_json(root / 'active.json', candidate)


def deactivate(root, channel_major, active, previous):
    if previous is not None:
        raise RuntimeError('WS OMP has a previous receipt; use rollback instead of deactivate.')
    launcher_name = 'omp-bridge' if channel_major == 19 else 'omp'
    receipt_name = 'active-bridge.json' if channel_major == 19 else 'active.json'
    if active is None and not (root / launcher_name).exists():
        return False
    with (root / 'run-18.lock').open('a+') as old, (root / 'run-19.lock').open('a+') as new:
        if not (try_lock_runtime(old) and try_lock_runtime(new)):
            raise RuntimeError('WS OMP runtime is still in use. Close its sessions and let its daemon exit before retrying.')
        verify_native_idle(root)
    for name in (receipt_name, launcher_name):
        try:
            (root / name).unlink()
        except FileNotFoundError:
            pass
    return True


def launch(root, channel_major, args):
    with ExitStack() as lifetime:
        with activation_lock(root):
            active, _ = activation(root, channel_major)
            if active is None:
                raise RuntimeError('WS OMP is not installed; use the T3 provider Update action')
            if args in (['--version'], ['-v']):
                print(active['version'])
                return
            runtime_major = major(active)
            if (runtime_major == 19 and os.environ.get('T3CODE_OMP_FORM_BRIDGE') != '1'
                    and ('--mode=rpc-ui' in args
                         or any((flag, value) == ('--mode', 'rpc-ui') for flag, value in zip(args, args[1:])))):
                raise RuntimeError('WS OMP 19 rpc-ui requires a host with OMP form support.')
            other_major = 18 if runtime_major == 19 else 19
            with (root / f'run-{other_major}.lock').open('a+') as other:
                # OMP 19 can leave its per-user daemon running after the session exits.
                if (not try_lock_runtime(other) or untracked_runtime_running(root, other_major)
                        or (other_major == 19 and (root / 'active-bridge.json').is_file() and daemon_running())):
                    raise MixedMajorError(
                        'A different major version of WS OMP is still in use. Close its sessions and wait for its '
                        'daemon to exit, then retry. Use Update on each managed OMP instance you want to move to the same major.')
            own = lifetime.enter_context((root / f'run-{runtime_major}.lock').open('a+'))
            # The process keeps the record lock across exec. Forked children do not own it.
            fcntl.lockf(own, fcntl.LOCK_SH)
            os.set_inheritable(own.fileno(), True)
        binary = runtime(root, active)
        os.execv(str(binary), [str(binary), *args])

def main():
    if sys.version_info < (3,12):
        raise RuntimeError('WS OMP installer requires Python 3.12 or newer')
    args = sys.argv[1:]
    if '__file__' in globals():
        launcher = Path(__file__).resolve()
        root = launcher.parent
        channel_major = 19 if launcher.name == 'omp-bridge' else 18
    else:
        if args[:1] != ['--ws-root']:
            raise ValueError('WS OMP installer requires a runtime directory')
        root = Path(args[1]).resolve()
        args = args[2:]
        channel_major = 18
        if args[:1] == ['--ws-channel']:
            channel_major = int(args[1])
            if channel_major not in CHANNELS:
                raise ValueError('Unknown private WS OMP channel')
            args = args[2:]
    expected_receipt = None
    if args[:1] == ['--ws-expected-receipt']:
        if len(args) < 2 or not SHA.fullmatch(args[1]):
            raise ValueError('Invalid expected WS OMP receipt identity')
        expected_receipt = args[1]
        args = args[2:]
    if args == ['check']:
        release, _ = channel(channel_major)
        print(release['version'])
        return
    if args[:1] not in (['check'], ['update'], ['install'], ['rollback'], ['deactivate']):
        if expected_receipt is not None:
            raise ValueError('Unexpected --ws-expected-receipt on launch')
        launch(root, channel_major, args)
        return
    if len(args) != 1 and not (channel_major == 19 and args == ['rollback', '--legacy']):
        raise ValueError('WS OMP supports check, update, install, rollback and deactivate without upstream flags')
    root.mkdir(parents=True, exist_ok=True)
    with (root / 'update.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        verify_expected_receipt(root, channel_major, expected_receipt)
        active, previous = activation(root, channel_major)
        if args[0] == 'deactivate':
            with activation_lock(root):
                verify_expected_receipt(root, channel_major, expected_receipt)
                active, previous = activation(root, channel_major)
                removed = deactivate(root, channel_major, active, previous)
            print('WS OMP deactivated' if removed else 'WS OMP is already inactive', flush=True)
            return
        source = (launcher.read_text().split('\n', 1)[1] if '__file__' in globals()
                  else sys.orig_argv[sys.orig_argv.index('-c') + 1])
        if args[0] == 'rollback':
            target = activation(root, 18)[0] if args[1:] else previous
            if active is None or target is None:
                raise RuntimeError('No previous WS OMP receipt for rollback')
            binary = runtime(root, target)
            with activation_lock(root):
                verify_expected_receipt(root, channel_major, expected_receipt)
                active, previous = activation(root, channel_major)
                target = activation(root, 18)[0] if args[1:] else previous
                if active is None or target is None:
                    raise RuntimeError('No previous WS OMP receipt for rollback')
                binary = runtime(root, target)
                smoke(binary, target['version'])
                if target == active:
                    print('WS OMP ' + target['version'] + ' is already active')
                    return
                activate(root, channel_major, target, active, active, source)
            print('WS OMP rolled back to ' + target['version'])
            return
        candidate, installed_binary = stage_release(root, channel_major)
        with activation_lock(root):
            verify_expected_receipt(root, channel_major, expected_receipt)
            active, previous = activation(root, channel_major)
            if active is not None and active != candidate:
                previous = active
            if installed_binary is not None:
                smoke(installed_binary, candidate['version'])
            try:
                activate(root, channel_major, candidate, active, previous, source)
            except RuntimeError as error:
                raise RuntimeError(f"WS OMP {candidate['version']} was staged. {error}") from error
        print('WS OMP ' + candidate['version'] + ' verified and activated', flush=True)

if __name__=='__main__':
    try: main()
    except MixedMajorError as error:
        print(str(error), file=sys.stderr)
        sys.exit(os.EX_TEMPFAIL)
    except Exception as error: print(str(error),file=sys.stderr);sys.exit(1)
`;
