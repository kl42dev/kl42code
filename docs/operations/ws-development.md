# kl42 Code development and releases

## Repository roles and checkout

Clone the public source without initializing submodules.

```sh
git clone https://github.com/kl42dev/kl42code.git
cd kl42code
vp i
```

Standard development and CI can leave the optional private `omp` submodule empty. Building that runtime from source requires access to the pinned private repository. Avoid recursive submodule setup. The upstream gitlinks at `.repos/alchemy-effect/submodules/distilled` and `.repos/alchemy-effect/submodules/floci` have no mappings in the root `.gitmodules`.

Keep builds, signing keys and distribution credentials private. Set `KL42CODE_RELEASES_REPOSITORY` to the private artifact repository in `owner/repo` form. Preserve `klukacin/t3code-ws-releases` as the private rollback archive for WS `900011.x`. Never republish or relabel its artifacts.

## Manual upstream integration

Select changes from `pingdotgg/t3code` only with maintainer approval. Review each diff and cherry-pick with `git cherry-pick -x` on an isolated branch. Preserve local behavior during conflict resolution. Record the exact baseline and additional commits in `ws-release.json`. Feature work retains that baseline. Run focused tests and `vp run check:changed` before pushing.

Increment the revision for every build. Record the source commit, upstream baseline, toolchain, SHA-256 checksums and verification results alongside each private build.

## kl42 Code releases

`packages/shared/src/brand.ts` holds the kl42 Code identity. Upstream files only call it, so take
upstream's side of a conflict and re-apply the call. Package names, database names, MCP tool names,
`t3.json` and Git refs keep their T3 names on purpose.

- Set `T3CODE_BRAND=kl42` when building the web client, CLI archive and desktop app for kl42 Code.
  Leave it unset for WS. Rebuild the client when switching brands.
- Versions are `<base>-nightly.<date>.kl42-<series>.<revision>`. The series continues the WS one, so
  the first kl42 Code release needs a higher series than the last WS release.
- Archives are named `kl42code-<version>-<platform>`; the executable inside stays `t3`, which
  installed launchers run.
- `KL42CODE_RELEASES_REPOSITORY` names the private release repository. Without it, update, install
  and SSH launch stop instead of using the WS repository. A host that updates itself needs it in
  `service.env`.
- `KL42CODE_APPLE_TEAM_ID` is required to sign a kl42 Code archive with a Developer ID. The WS and
  upstream teams are refused. WS archives must be signed by the WS team.
- A WS build cannot update itself to a kl42 Code build: it does not recognize the version or the
  archive name. Install the first kl42 Code release with its own CLI on each host.
- A host keeps its installed T3 Code service and `~/.t3` until `kl42code migrate-from-t3 --apply`
  runs there. That command never stops the old service.

### Rolling back a host with multiple Linear accounts

Before reverting to a build that supports only one Linear account, disconnect the added accounts in Settings while still on the newer build, or restore the pre-upgrade database backup. Older builds ignore `account_id` and can read and write issues in the first account's workspace for projects bound to another account.

### Pi Durable host runtime

Pi Durable is omitted by default. Set `T3CODE_BUILD_REQUIRE_PI_DURABLE=1` to require it in a build.

To prepare the companion runtime for macOS arm64 or Linux x64, run
[`scripts/build-pi-durable-runtime.ts`](../../scripts/build-pi-durable-runtime.ts) from the same
frozen checkout using the standalone Node binary and license matching
[`runtime/pin.json`](../../packages/provider-pi-durable/runtime/pin.json). Verify the official Node
release checksum before extraction and pass the extracted `bin/node` digest via `--node-sha256`.

Linux x64 builds also need `patchelf` on `PATH` and a prepared Linux `libatomic` directory passed via
`--linux-libatomic-dir` (or `T3CODE_CLI_LINUX_LIBATOMIC_DIR` when cross-packaging CLI archives):

```sh
node scripts/build-cli-archive.ts prepare-linux-libatomic \
  --from <Linux-built archive or lib/ directory> \
  --output-dir <output-dir>/libatomic-linux-x64
```

Point `T3CODE_BUILD_PI_DURABLE_RUNTIME_DIR` at the prepared companion directory when building the
server package (`vp run --filter t3 build --target <target>`), CLI archive, or desktop artifact.
