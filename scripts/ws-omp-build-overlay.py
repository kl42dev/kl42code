#!/usr/bin/env python3
"""Disable upstream self-update in a private, disposable OMP build checkout."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess


def add_guard(source, anchor, guard, entry):
    if source.count(anchor) != 1:
        raise ValueError(f'OMP {entry} entry point changed; review overlay before building')
    if anchor + guard in source:
        raise ValueError('OMP build overlay already applied')
    return source.replace(anchor, anchor + guard)


REFUSE_UPDATE = '\n\tthrow new Error("WS OMP updates require the private WS launcher.");'


def overlay(source):
    guards = {
        'export async function canSelfUpdate(): Promise<boolean> {': '\n\treturn false; // WS runtime is maintained by its private launcher.',
        '): Promise<ReleaseInfo> {': REFUSE_UPDATE,
        'export async function runUpdateCommand(opts: UpdateOptions): Promise<UpdateOutcome> {': REFUSE_UPDATE,
    }
    for anchor, guard in guards.items():
        source = add_guard(source, anchor, guard, 'update')
    return source


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    args = parser.parse_args()
    agent = args.source / 'packages/coding-agent'
    target = agent / 'src/cli/update-cli.ts'
    before = target.read_text()
    after = overlay(before)
    main_path = agent / 'src/main.ts'
    main_before = main_path.read_text()
    main_after = add_guard(main_before,
                           'async function checkForNewVersion(currentVersion: string): Promise<string | undefined> {',
                           '\n\treturn undefined; // WS launcher owns release checks.', 'startup update')
    worker = agent / 'src/cli/auto-update.ts'
    worker_before = worker.read_text()
    worker_after = add_guard(worker_before, 'export async function runAutoUpdateWorker(): Promise<never> {',
                             REFUSE_UPDATE, 'background update')
    major = json.loads((agent / 'package.json').read_text())['version'].split('.', 1)[0]
    if major not in ('18', '19'):
        raise ValueError('Unsupported OMP major; review build overlay')
    provenance = {'file': str(target), 'beforeSha256': digest(before), 'afterSha256': digest(after),
                  'startupBeforeSha256': digest(main_before), 'startupAfterSha256': digest(main_after),
                  'workerBeforeSha256': digest(worker_before), 'workerAfterSha256': digest(worker_after)}
    if major == '19':
        patch = Path(__file__).resolve().parent / 'patches/ws-omp-linux-legacy-lock.patch'
        apply = ['git', '-C', str(args.source), 'apply']
        subprocess.run([*apply, '--check', str(patch)], check=True)
        subprocess.run([*apply, str(patch)], check=True)
        provenance['linuxLegacyLockPatchSha256'] = hashlib.sha256(patch.read_bytes()).hexdigest()
    target.write_text(after)
    main_path.write_text(main_after)
    worker.write_text(worker_after)
    print(json.dumps(provenance))


if __name__ == '__main__':
    main()
