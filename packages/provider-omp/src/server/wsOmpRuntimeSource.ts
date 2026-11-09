export const WS_OMP_RUNTIME_SOURCE = String.raw`
import argparse,fcntl,hashlib,json,os,platform,re,shutil,subprocess,sys,tarfile,tempfile
from pathlib import Path
REPOSITORY='klukacin/t3code-ws-releases'
VERSION=re.compile(r'^\d+\.\d+\.\d+-ws\.[1-9]\d*\.[1-9]\d*$')
TAG=re.compile(r'^\d+\.\d+\.\d+-nightly\.\d{8}\.ws-\d{6}\.[1-9]\d*$')
SHA=re.compile(r'^[0-9a-f]{64}$')
COMMIT=re.compile(r'^[0-9a-f]{40}$')

def digest(path):
    h=hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda:f.read(1024*1024),b''): h.update(chunk)
    return h.hexdigest()

def download(tag,name,directory):
    try: result=subprocess.run(['gh','release','download',tag,'--repo',REPOSITORY,'--pattern',name,'--dir',str(directory)],capture_output=True)
    except FileNotFoundError: raise RuntimeError('Install GitHub CLI and authenticate it for '+REPOSITORY+' on this host.')
    if result.returncode: raise RuntimeError('Private WS OMP download failed. Authenticate gh for '+REPOSITORY+' on this host; no upstream fallback is allowed.')

def validate(channel):
    if channel.get('schemaVersion')!=1 or not VERSION.fullmatch(channel.get('version','')) or not TAG.fullmatch(channel.get('releaseTag','')):
        raise ValueError('Invalid WS OMP channel')
    if not all(COMMIT.fullmatch(channel.get(k,'')) for k in ['ompCommit','t3Commit']): raise ValueError('Missing source provenance')
    names=set(); platforms=set()
    for item in channel['archives']:
        name=item['file']; key=item['platform']
        if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]*\.tar\.gz',name) or name in names or key in platforms: raise ValueError('Invalid or duplicate archive')
        if key not in ['darwin-arm64','linux-x64'] or not SHA.fullmatch(item['sha256']) or type(item['bytes']) is not int or item['bytes']<=0: raise ValueError('Invalid archive metadata')
        names.add(name);platforms.add(key)
    return channel

def channel():
    with tempfile.TemporaryDirectory(prefix='ws-omp-channel-') as tmp:
        download('ws-channel','ws-omp-channel.json',Path(tmp))
        return validate(json.loads((Path(tmp)/'ws-omp-channel.json').read_text()))

def current(root):
    path=root/'active.json'
    if not path.exists(): return None
    record=json.loads(path.read_text())
    if not VERSION.fullmatch(record.get('version','')) or not SHA.fullmatch(record.get('sha256','')): raise ValueError('Invalid WS OMP activation')
    return record

def runtime(root,record):
    path=root/'versions'/record['version']/'dist'/'omp'
    if not path.is_file() or digest(path)!=record['binarySha256']: raise ValueError('WS OMP executable no longer matches its receipt')
    return path

def write_json(path,value):
    with tempfile.NamedTemporaryFile(mode='w',dir=path.parent,delete=False) as f:
        temporary=Path(f.name);json.dump(value,f);f.flush();os.fsync(f.fileno())
    temporary.replace(path)

def smoke(binary):
    with tempfile.TemporaryDirectory(prefix='ws-omp-smoke-') as tmp:
        env={'PATH':os.environ.get('PATH','/usr/bin:/bin'),'HOME':tmp,'PI_CODING_AGENT_DIR':tmp+'/agent','XDG_CONFIG_HOME':tmp+'/config','XDG_DATA_HOME':tmp+'/data','XDG_CACHE_HOME':tmp+'/cache','CI':'true','PI_NO_TITLE':'1','ANTHROPIC_API_KEY':'fixture-not-a-real-key'}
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

def install(root):
    release=channel()
    key=('darwin' if platform.system()=='Darwin' else 'linux')+'-'+('arm64' if platform.machine() in ['arm64','aarch64'] else 'x64')
    artifact=next((a for a in release['archives'] if a['platform']==key),None)
    if artifact is None: raise RuntimeError('No private WS OMP artifact for this platform')
    versions=root/'versions';versions.mkdir(parents=True,exist_ok=True)
    destination=versions/release['version']; previous=current(root)
    if destination.exists():
        receipt=json.loads((destination/'receipt.json').read_text())
        if receipt['sha256']!=artifact['sha256'] or any(receipt[k]!=release[k] for k in ['ompCommit','t3Commit']): raise RuntimeError('Published WS OMP version changed; refusing overwrite')
        smoke(runtime(root,receipt))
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
            smoke(binary)
            receipt={k:release[k] for k in ['version','releaseTag','ompCommit','t3Commit']}
            receipt.update(sha256=artifact['sha256'],binarySha256=digest(binary))
            write_json(stage/'receipt.json',receipt);archive.unlink();stage.rename(destination)
    if previous and previous['version']!=receipt['version']: write_json(root/'previous.json',previous)
    write_json(root/'active.json',receipt)
    print('WS OMP '+receipt['version']+' verified and activated',flush=True)

def main():
    if sys.version_info<(3,12): raise RuntimeError('WS OMP installer requires Python 3.12 or newer')
    if sys.argv[1:2]==['--ws-root']:
        root=Path(sys.argv[2]).resolve();args=sys.argv[3:]
    else: root=Path(__file__).resolve().parent;args=sys.argv[1:]
    if args[:1]==['check']:
        print(channel()['version']);return
    if args[:1] in [['update'],['install'],['rollback']]:
        if len(args)!=1: raise ValueError('WS OMP supports update, install, rollback without upstream flags')
        root.mkdir(parents=True,exist_ok=True)
        with (root/'update.lock').open('a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX)
            if args[0]=='rollback':
                old=json.loads((root/'previous.json').read_text());smoke(runtime(root,old));previous=current(root);write_json(root/'active.json',old)
                if previous: write_json(root/'previous.json',previous)
                print('WS OMP rolled back to '+old['version']);return
            install(root)
            source=Path(__file__).read_text() if '__file__' in globals() else sys.orig_argv[sys.orig_argv.index('-c')+1]
            if source.startswith('#!'): source=source.split('\n',1)[1]
            launcher=root/'omp';temporary=root/'omp.new';temporary.write_text('#!'+sys.executable+'\n'+source);temporary.chmod(0o755);temporary.replace(launcher)
        return
    record=current(root)
    if record is None: raise RuntimeError('WS OMP is not installed; use the T3 provider Update action')
    if args in [['--version'],['-v']]: print(record['version']);return
    binary=runtime(root,record)
    os.execv(str(binary),[str(binary),*args])

if __name__=='__main__':
    try: main()
    except Exception as error: print(str(error),file=sys.stderr);sys.exit(1)
`;
