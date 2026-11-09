import importlib.util,json,hashlib,os,shutil,tarfile,tempfile,unittest,subprocess,sys
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1]
SOURCE=(ROOT/'packages/provider-omp/src/server/wsOmpRuntimeSource.ts').read_text().split('String.raw`',1)[1].rsplit('`;',1)[0]
scope={'__name__':'ws_test'}
exec(compile(SOURCE,'ws-omp-runtime','exec'),scope)

class RuntimeTests(unittest.TestCase):
 def test_install_failure_activation_and_rollback_provenance(self):
  with tempfile.TemporaryDirectory() as tmp:
   base=Path(tmp); root=base/'managed'; root.mkdir(); dist=base/'dist';dist.mkdir()
   binary=dist/'omp'; binary.write_text('#!/usr/bin/env python3\nimport json,sys\nprint(json.dumps({"type":"ready"}),flush=True)\nfor line in sys.stdin:\n print(json.dumps({"id":"capabilities","success":True,"data":{"capabilities":{"nativePlanReview":1,"childApprovals":1}}}),flush=True)\n');binary.chmod(0o755)
   archive=base/'omp.tar.gz'
   with tarfile.open(archive,'w:gz') as tar:tar.add(binary,arcname='omp')
   artifact={'platform':('darwin' if scope['platform'].system()=='Darwin' else 'linux')+'-'+('arm64' if scope['platform'].machine() in ['arm64','aarch64'] else 'x64'),'file':'omp.tar.gz','sha256':hashlib.sha256(archive.read_bytes()).hexdigest(),'bytes':archive.stat().st_size}
   channel={'schemaVersion':1,'version':'18.18.3-ws.900003.1','releaseTag':'0.1.8-nightly.20261109.ws-900003.1','ompCommit':'a'*40,'t3Commit':'b'*40,'archives':[artifact]}
   def download(tag,name,directory):
    self.assertIn(tag,['ws-channel',channel['releaseTag']])
    if name=='ws-omp-channel.json':(directory/name).write_text(json.dumps(channel))
    else:shutil.copyfile(archive,directory/name)
   original=scope['download'];scope['download']=download
   try:
    artifact['sha256']='0'*64
    with self.assertRaisesRegex(RuntimeError,'checksum'):scope['install'](root)
    self.assertFalse((root/'active.json').exists())
    artifact['sha256']=hashlib.sha256(archive.read_bytes()).hexdigest()
    scope['install'](root)
    first=json.loads((root/'active.json').read_text());self.assertEqual(first['ompCommit'],'a'*40)
    channel['version']='18.18.3-ws.900003.2';channel['releaseTag']='0.1.8-nightly.20261109.ws-900003.2'
    scope['install'](root)
    self.assertEqual(json.loads((root/'previous.json').read_text()),first)
    self.assertTrue(scope['runtime'](root,first).is_file())
    artifact['sha256']='1'*64
    with self.assertRaisesRegex(RuntimeError,'refusing overwrite'):scope['install'](root)
    self.assertEqual(json.loads((root/'active.json').read_text())['version'],'18.18.3-ws.900003.2')
   finally:scope['download']=original

 def test_launcher_keeps_home_arguments_and_uses_private_channel(self):
  with tempfile.TemporaryDirectory() as tmp:
   base=Path(tmp); root=base/'managed'; fixture=base/'fixture'; fixture.mkdir(); tools=base/'tools';tools.mkdir()
   raw=base/'omp'
   raw.write_text('#!'+sys.executable+'\nimport json,os,sys\nif "--mode" in sys.argv:\n print(json.dumps({"type":"ready"}),flush=True)\n for line in sys.stdin: print(json.dumps({"id":"capabilities","success":True,"data":{"capabilities":{"nativePlanReview":1,"childApprovals":1}}}),flush=True)\nelse: print(json.dumps({"args":sys.argv[1:],"home":os.environ["HOME"],"agent":os.environ.get("PI_CODING_AGENT_DIR"),"cwd":os.getcwd()}))\n');raw.chmod(0o755)
   archive=fixture/'omp.tar.gz'
   with tarfile.open(archive,'w:gz') as tar:tar.add(raw,arcname='omp')
   key=('darwin' if scope['platform'].system()=='Darwin' else 'linux')+'-'+('arm64' if scope['platform'].machine() in ['arm64','aarch64'] else 'x64')
   channel={'schemaVersion':1,'version':'18.18.3-ws.900003.1','releaseTag':'0.1.8-nightly.20261109.ws-900003.1','ompCommit':'a'*40,'t3Commit':'b'*40,'archives':[{'platform':key,'file':'omp.tar.gz','sha256':hashlib.sha256(archive.read_bytes()).hexdigest(),'bytes':archive.stat().st_size}]}
   (fixture/'ws-omp-channel.json').write_text(json.dumps(channel))
   gh=tools/'gh';gh.write_text('#!'+sys.executable+'\nimport sys,shutil,pathlib\na=sys.argv;assert a[a.index("--repo")+1]=="klukacin/t3code-ws-releases"\nname=a[a.index("--pattern")+1];dest=pathlib.Path(a[a.index("--dir")+1])/name\nshutil.copyfile('+repr(str(fixture))+'+"/"+name,dest)\n');gh.chmod(0o755)
   env={**os.environ,'PATH':str(tools)+os.pathsep+os.environ['PATH'],'HOME':str(base/'existing-home'),'PI_CODING_AGENT_DIR':str(base/'existing-agent')}
   subprocess.run([sys.executable,'-c',SOURCE,'--ws-root',str(root),'update'],env=env,cwd=base,check=True,capture_output=True)
   wrapper=root/'omp';version=subprocess.check_output([str(wrapper),'--version'],env=env,text=True).strip();self.assertEqual(version,channel['version'])
   observed=json.loads(subprocess.check_output([str(wrapper),'--session','existing.json'],env=env,cwd=base,text=True));self.assertEqual(observed,{'args':['--session','existing.json'],'home':env['HOME'],'agent':env['PI_CODING_AGENT_DIR'],'cwd':str(base.resolve())})
   self.assertFalse(Path(env['HOME']).exists());self.assertFalse(Path(env['PI_CODING_AGENT_DIR']).exists())
   subprocess.run([str(wrapper),'update'],env=env,cwd=base,check=True,capture_output=True)
   self.assertEqual(subprocess.check_output([str(wrapper),'--version'],env=env,text=True).strip(),channel['version'])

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
   failed=subprocess.run([sys.executable,str(ROOT/'scripts/ws-omp-build-overlay.py'),str(base)],capture_output=True)
   self.assertNotEqual(failed.returncode,0);self.assertEqual(target.read_text(),source)
   main.write_text('async function checkForNewVersion(currentVersion: string): Promise<string | undefined> {\n return fetchBuild();\n}')
   subprocess.run([sys.executable,str(ROOT/'scripts/ws-omp-build-overlay.py'),str(base)],capture_output=True,check=True)
   self.assertIn('return undefined; // WS launcher owns release checks.',main.read_text())


if __name__=='__main__':unittest.main()
