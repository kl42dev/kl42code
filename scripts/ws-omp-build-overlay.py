#!/usr/bin/env python3
"""Disable upstream self-update in a private, disposable OMP build checkout."""
import argparse
import hashlib
import json
from pathlib import Path


def overlay(source):
    guards = {
        'export async function canSelfUpdate(): Promise<boolean> {': '\n\treturn false; // WS runtime is maintained by its private launcher.',
        '): Promise<ReleaseInfo> {': '\n\tthrow new Error("WS OMP updates require the private WS launcher.");',
        'export async function runUpdateCommand(opts: UpdateOptions): Promise<UpdateOutcome> {': '\n\tthrow new Error("WS OMP updates require the private WS launcher.");',
    }
    for anchor, guard in guards.items():
        if source.count(anchor) != 1:
            raise ValueError('OMP update entry point changed; review overlay before building')
        if anchor + guard in source:
            raise ValueError('OMP build overlay already applied')
        source = source.replace(anchor, anchor + guard)
    return source


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    args = parser.parse_args()
    target = args.source / 'packages/coding-agent/src/cli/update-cli.ts'
    before = target.read_text()
    after = overlay(before)
    main_path = args.source / 'packages/coding-agent/src/main.ts'
    main_before = main_path.read_text()
    anchor = 'async function checkForNewVersion(currentVersion: string): Promise<string | undefined> {'
    if main_before.count(anchor) != 1 or anchor + '\n\treturn undefined;' in main_before:
        raise ValueError('OMP startup update entry point changed or already overlaid')
    main_after = main_before.replace(anchor, anchor + '\n\treturn undefined; // WS launcher owns release checks.')
    target.write_text(after)
    main_path.write_text(main_after)
    print(json.dumps({'file': str(target), 'beforeSha256': hashlib.sha256(before.encode()).hexdigest(),
                      'afterSha256': hashlib.sha256(after.encode()).hexdigest(),
                      'startupBeforeSha256': hashlib.sha256(main_before.encode()).hexdigest(),
                      'startupAfterSha256': hashlib.sha256(main_after.encode()).hexdigest()}))


if __name__ == '__main__':
    main()
