#!/usr/bin/env python3
"""Fetch verified WS artifacts through an existing authenticated GitHub CLI session."""
import argparse
import hashlib
import json
import platform
import re
import subprocess
from pathlib import Path

REPOSITORY = 'klukacin/t3code-ws-releases'
VERSION = re.compile(r'^\d+\.\d+\.\d+-nightly\.\d{8}\.(?:ws-\d{6}\.[1-9]\d*|\d+)$')


def validate_channel(channel):
    if channel.get('schemaVersion') != 1 or not VERSION.fullmatch(channel.get('version', '')):
        raise ValueError('Unsupported WS channel manifest')
    names = set()
    for artifact in channel['archives']:
        name = artifact['file']
        if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]*', name) or name in names:
            raise ValueError('Unsafe or duplicate artifact name')
        names.add(name)
        if not re.fullmatch('[0-9a-f]{64}', artifact['sha256']) or artifact['bytes'] <= 0:
            raise ValueError('Invalid artifact checksum or size')
    return channel


def matches(path, artifact):
    if not path.is_file() or path.stat().st_size != artifact['bytes']:
        return False
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest() == artifact['sha256']


def download(tag, name, directory):
    subprocess.run(['gh', 'release', 'download', tag, '--repo', REPOSITORY,
                    '--pattern', name, '--dir', str(directory)], check=True)


def main():
    import tempfile
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['check', 'fetch'])
    parser.add_argument('--platform', choices=['darwin-arm64', 'linux-x64'])
    parser.add_argument('--directory', type=Path, default=Path.home() / '.t3-ws-downloads')
    args = parser.parse_args()
    detected = ('darwin' if platform.system() == 'Darwin' else 'linux') + '-' + (
        'arm64' if platform.machine() in ('arm64', 'aarch64') else 'x64')
    target = args.platform or detected
    with tempfile.TemporaryDirectory(prefix='t3-ws-channel-') as temp:
        download('ws-channel', 'channel.json', Path(temp))
        channel = validate_channel(json.loads((Path(temp) / 'channel.json').read_text()))
    selected = [a for a in channel['archives'] if a['platform'] == target]
    if not selected:
        raise SystemExit('No approved artifacts for ' + target)
    print(json.dumps({'version': channel['version'], 'platform': target,
                      'artifacts': [a['file'] for a in selected]}, indent=2), flush=True)
    if args.action == 'check':
        return
    destination = args.directory.expanduser().resolve() / channel['version']
    destination.mkdir(parents=True, exist_ok=True)
    for artifact in selected:
        path = destination / artifact['file']
        if path.exists():
            if not matches(path, artifact):
                raise SystemExit('Existing file differs; inspect it before retrying: ' + str(path))
        else:
            with tempfile.TemporaryDirectory(dir=destination, prefix='.download-') as temp:
                download(channel['version'], artifact['file'], Path(temp))
                candidate = Path(temp) / artifact['file']
                if not matches(candidate, artifact):
                    raise SystemExit('Artifact checksum mismatch: ' + artifact['file'])
                candidate.rename(path)
        print('Verified: ' + str(path), flush=True)
    (destination / 'channel.json').write_text(json.dumps(channel, indent=2) + '\n')
    print('Download complete. No running app or server was changed.')


if __name__ == '__main__':
    main()
