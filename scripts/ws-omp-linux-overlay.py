#!/usr/bin/env python3
"""Apply the pinned Darwin-to-Linux native build fix in a disposable OMP checkout."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess

PIN = '5d3e8741f444bdf36e385e6750516d02fde26b0f'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    args = parser.parse_args()
    patch = Path(__file__).resolve().parent / 'patches/ws-omp-darwin-linux-opus.patch'
    actual = subprocess.check_output(['git', '-C', str(args.source), 'rev-parse', 'HEAD'], text=True).strip()
    if actual != PIN:
        raise ValueError('OMP pin changed; review the Linux cross-build overlay first')
    command = ['git', '-C', str(args.source), 'apply']
    subprocess.run([*command, '--check', str(patch)], check=True)
    subprocess.run([*command, str(patch)], check=True)
    print(json.dumps({'ompCommit': actual, 'patchSha256': hashlib.sha256(patch.read_bytes()).hexdigest()}))


if __name__ == '__main__':
    main()
