# WS development and releases

WS maintains an independent private development line. Upstream changes are selected and merged manually; they are not automatic releases into WS.

## Repository roles

- `https://github.com/klukacin/t3code-ws`: authoritative private WS source, with `main` as the integration branch and feature branches for work.
- `klukacin/oh-my-pi-ws` is the authoritative private source for the OMP gitlink. [WS OMP source](https://github.com/klukacin/oh-my-pi-ws)
- `https://github.com/klukacin/t3code-ws-releases`: private immutable build artifacts, checksums, and release manifests.
- `https://github.com/klukacin/t3code`: public contribution fork. Transfer only changes deliberately selected for an upstream PR.
- `https://github.com/pingdotgg/t3code`: upstream reference, not the WS publication destination.

For a fresh WS clone, use the private source repository as `origin`, upstream as `upstream`, and the public contribution fork as `contribution`. Existing worktrees share Git configuration with their root: do not rename their remotes as a side effect of WS setup. Inspect the actual push URL every time. Upstream contributions start from the selected upstream base and contain only the intended public change, rather than a merge of the private WS branch.

## Version policy

The agreed format is `<base-version>-nightly.<baseline-date>.ws-<series>.<revision>`, for example `0.1.8-nightly.20261109.ws-900002.1`.

- The base version and date identify the selected baseline line. The exact upstream commit is authoritative and must be recorded in `docs/operations/ws-release.json` and every release manifest; the display version alone cannot identify all upstream source.
- `series` is a six-digit, monotonically increasing WS baseline series. `900002` is our existing local series, not an upstream build number. Keep it unchanged for WS-only work.
- `revision` is a positive integer. Each published WS feature/fix build increments it: `.1`, `.2`, `.3`. Never reuse a published version for different bytes.
- A maintainer-approved upstream integration records the new upstream commit and version/date, advances the WS series, and starts its revision at `1`. Do not lower the version line or date implicitly; a rollback is a separate explicit operation.
- Do not use SemVer `+metadata` as the WS update counter: it does not affect update ordering.

The previously distributed `0.1.8-nightly.20261109.900002` is a legacy immutable release. The new naming policy starts with a new build; do not rename or overwrite those archives or claim that the running installation already uses the new name.

## Manual upstream integration

Fetch upstream into an isolated integration branch, select the upstream commit with the maintainer, review the difference, and merge or cherry-pick the selected changes. Upstream wins by default: start each conflict from upstream's version, retire a WS patch once upstream does the same (name the replacing upstream commit in the changelog), and re-apply only what upstream lacks. Keep WS logic in WS-owned modules with thin call sites in upstream files, and do not reformat or reorder upstream code, so the next merge conflicts only at those hooks. Never drop a WS feature silently: it is kept, retired, or raised with the maintainer. Update the baseline record only when that integration actually lands. Run focused checks and `vp run check:changed` before pushing. Build and install are separate acceptance stages, and a passing PR does not establish deployment.

WS-only changes branch from private `main` and retain the baseline. Record the WS source commit, upstream commit, complete version, archive digests, and acceptance evidence with each release. Uncommitted build inputs require explicit dirty-source provenance; prefer committed source for future WS releases.

## Local build host

WS releases are built locally, without GitHub Actions. Studio is the dedicated build host; M5Air remains the supervising client and must not restart itself during an active agent turn. Use a version-specific build directory with a frozen source inventory and separate smoke-test homes. Studio has Xcode, Node 26, Rust, Python with safe tar extraction, and GitHub CLI. Pin the Node binary used for each release rather than inheriting a later Homebrew upgrade.

macOS artifacts use `Developer ID Application: WEB rjesenja d.o.o. (5X68L55TNU)`. Studio stores this identity in the separate `~/Library/Keychains/ws-build.keychain-db` keychain. Keep its unlock credential and any identity transfer files outside the repository; remove encrypted transfer files after verified import. Unlock the build keychain in the same SSH session that signs the artifact.

The upstream `--signed` recipe also requires its passkey provisioning configuration. WS builds without that profile package with `--target dir`, then sign with `node scripts/ws-sign-macos-app.ts --app <App.app> --identity <Developer ID name> --keychain <ws-build keychain>`. Do not substitute electron-builder's generic entitlements template: under the hardened runtime, an app without `com.apple.security.device.audio-input` and `com.apple.security.device.camera` is denied the microphone and camera with no prompt. The script fails unless the signed app has the WS TeamIdentifier, the hardened runtime and both device entitlements.

Set `T3CODE_CLI_MAC_SIGN_IDENTITY` for `scripts/build-cli-archive.ts`, preferably to the certificate's SHA-1 because the same identity can exist in more than one keychain. Otherwise the server archive is signed ad hoc. Check `codesign -dvv t3` reports `Identifier=t3`, the WS TeamIdentifier and the `runtime` flag. macOS keys Local Network and Files and Folders grants for the service on the launcher's path plus its signing requirement. The service runs from `<T3 home>/runtime/launcher/t3`, so a Developer ID signed server keeps one approval per Mac across updates; an ad hoc server loses them with every new build.

The Linux server archive is packaged on Studio from the cross-compiled `t3-linux-x64` executable. A Linux host reads libatomic and its Ubuntu package with `ldd` and `dpkg-query`; any other host needs `T3CODE_CLI_LINUX_LIBATOMIC_DIR` set to a bundle prepared from a Linux build, and stops naming that variable without one. Prepare it once per libatomic source and keep it with the build inputs:

```sh
node scripts/build-cli-archive.ts prepare-linux-libatomic \
  --from <Linux-built t3-…-linux-x64.tar.gz, or the directory holding its lib/> \
  --output-dir <build dir>/inputs/libatomic-linux-x64
```

The bundle holds `libatomic.so.1`, its `libatomic.so.1.LICENSE` (Ubuntu package, version and source link, then the vendored license text, as a native build writes it) and `provenance.json` (those values, the architecture, the source archive's name and SHA-256, and both files' SHA-256). Packaging rejects a bundle with missing, extra or linked entries, a library for another architecture, a different notice, or files that no longer match `provenance.json`. It copies the two files into the archive's `lib/` and logs the provenance. Record that log line in the release manifest.

Cross-packaging still sets `t3`'s RUNPATH to `$ORIGIN/lib`, which needs `patchelf` on the host (`brew install patchelf`). macOS `tar` lacks `--hard-dereference`, so packaging gives hardlinked files separate copies before archiving. The `ldd` check in `scripts/smoke-cli-archive.ts` runs only on Linux, so smoke-test a cross-packaged archive on a Linux host before publishing.

Signing and Apple notarization are separate checks; a valid signature does not establish notarization or successful remote-environment connections.

### Pi Durable host runtime

Pi Durable is omitted by default. When D3 enables the provider, set
`T3CODE_BUILD_REQUIRE_PI_DURABLE=1` in the WS build environment.

To include the companion in a macOS arm64 or Linux x64 build, point
`T3CODE_BUILD_PI_DURABLE_RUNTIME_DIR` at the matching runtime. Prepare it from
the same frozen checkout using
[`scripts/build-pi-durable-runtime.ts`](../../scripts/build-pi-durable-runtime.ts).
Use the regular Node binary and license from the Node release named in
[`runtime/pin.json`](../../packages/provider-pi-durable/runtime/pin.json).
Authenticate the Node release checksum file and verify the downloaded tarball
before extraction. Record the extracted `bin/node` SHA-256 and pass it as
`--node-sha256`. The helper build uses only local, frozen dependencies and the
supplied files. Linux x64 also requires `--linux-libatomic-dir` from the recipe
above and `patchelf` to set the helper's own RUNPATH.

On macOS, sign the companion first with
`node scripts/ws-sign-macos-app.ts runtime --runtime-dir <runtime> --identity <identity> --keychain <keychain>`.
This seals the manifest after signing the Node executable and native assets.
Keep that directory unchanged while building the CLI executable, CLI archive
and Desktop artifact. The server embeds the resulting manifest digest, the CLI
archive carries the companion beside `t3`, and Desktop carries it under
`Resources/pi-durable` outside asar. Sign the enclosing app after packaging.
The app signer verifies the companion again against the digest embedded in the
backend.

Use `--target` on the server package build so the companion matches the artifact.
It takes precedence over `T3CODE_BUILD_PI_DURABLE_TARGET`, which falls back to
the build host if unset. Use the matching prepared companion in each recipe.
Set `APP_VERSION="$version"` in the build environment for the CLI executable.

Use these commands for the native CLI and Desktop on macOS arm64.

```sh
export T3CODE_BUILD_PI_DURABLE_RUNTIME_DIR="$build_dir/inputs/pi-durable-darwin-arm64"
vp run --filter t3 build --target darwin-arm64
node apps/server/scripts/cli.ts build-exe
node scripts/build-cli-archive.ts --platform mac --arch arm64 \
  --version "$version" --output-dir "$build_dir/cli" --resource-monitor-dir "$resource_monitor_dir"
node scripts/build-desktop-artifact.ts --platform mac --arch arm64 --target dir \
  --build-version "$version" --output-dir "$build_dir/desktop"
```

Use these commands for the native CLI and Desktop on Linux x64.

```sh
export T3CODE_BUILD_PI_DURABLE_RUNTIME_DIR="$build_dir/inputs/pi-durable-linux-x64"
vp run --filter t3 build --target linux-x64
node apps/server/scripts/cli.ts build-exe
node scripts/build-cli-archive.ts --platform linux --arch x64 \
  --version "$version" --output-dir "$build_dir/cli" --resource-monitor-dir "$resource_monitor_dir"
node scripts/build-desktop-artifact.ts --platform linux --arch x64 --target AppImage \
  --build-version "$version" --output-dir "$build_dir/desktop"
```

To package the Linux x64 CLI on a Mac, use the companion, libatomic bundle,
and resource monitor prepared for Linux x64.

```sh
export T3CODE_BUILD_PI_DURABLE_RUNTIME_DIR="$build_dir/inputs/pi-durable-linux-x64"
export T3CODE_CLI_LINUX_LIBATOMIC_DIR="$build_dir/inputs/libatomic-linux-x64"
vp run --filter t3 build --target linux-x64
node apps/server/scripts/cli.ts build-exe --target linux-x64
node scripts/build-cli-archive.ts --platform linux --arch x64 \
  --version "$version" --output-dir "$build_dir/cli" --resource-monitor-dir "$resource_monitor_dir"
```

On Linux, the Darwin ARM64 CLI inputs can be cross-built with the companion
sealed on macOS. Finish packaging and signing on the Mac using the same
companion, the copied `apps/server/dist/client` and
`apps/server/dist-exe/t3-darwin-arm64`, and the Mac archive command above.

```sh
export T3CODE_BUILD_PI_DURABLE_RUNTIME_DIR="$build_dir/inputs/pi-durable-darwin-arm64"
vp run --filter t3 build --target darwin-arm64
node apps/server/scripts/cli.ts build-exe --target darwin-arm64
```

Pass the recorded digest to the native CLI gate as
`--pi-durable-sha256`. The native Desktop payload gate runs the same
[offline staged-host smoke](../../apps/server/src/provider/testFixtures/piDurableRuntime.smoke.ts).
Run it again against the delivered CLI and app resources to check executable
permissions, image worker/WASM lookup after source removal, and the staged
native signatures or Linux library resolution.

## Private distribution

Artifact publication and automatic updater activation are separate. Private GitHub release URLs require authentication; a release page is not a generic Electron update feed. Keep credentials out of source, artifacts, manifests, and logs. Never route WS installations to the public upstream feed by default.

WS SSH launchers and in-app server updates (**Update server** on web, desktop and mobile, `t3 update`, and `t3 service install`) reuse an installed exact-version runtime first. A missing WS runtime is fetched with `gh release download` from `klukacin/t3code-ws-releases`, using the complete WS version as the release tag (without a `v` prefix). A WS server routes every runtime download there, including a non-WS target version and with `T3CODE_RELEASE_BASE_URL` set; `t3 update` without a version takes the newest non-draft WS tag in that repository. GitHub CLI must be installed and authenticated for that private repository on the host that installs (the remote host for SSH and for a remote **Update server**). Credentials stay on that host; they are not embedded in the launcher. A missing CLI, inaccessible release, or authentication failure stops with setup instructions rather than falling back to public upstream artifacts. Coordinated rollout can preinstall the exact runtime so nothing needs to download it. Mobile's public release check refuses WS servers; use its exact-version install.

In-app updates work only for versions published to `klukacin/t3code-ws-releases`. Publish every WS release there with its full version as the tag, carrying `t3-<version>-<platform>.tar.gz` for each server platform (`darwin-arm64`, `linux-x64`) and a `SHA256SUMS` file listing each archive as `<sha256>  <file name>`. The updater verifies the downloaded archive against `SHA256SUMS` before installing it.

From a private source checkout, use `python3 scripts/ws-distribution.py check` to inspect the authenticated `ws-channel` pointer, or `python3 scripts/ws-distribution.py fetch` to download the current platform's archives into `~/.t3-ws-downloads/<version>`. `--platform darwin-arm64|linux-x64` selects another target. Downloads are checked against channel SHA-256 digests and sizes; existing mismatched files are not overwritten. These commands do not install or restart servers.

The channel downloader and SSH bootstrap are not an automatic desktop updater. Before enabling automatic WS updates, verify authenticated updater manifests and update/rollback with a candidate build. `docs/operations/ws-release.json` records version policy and provenance; it is not an implemented build input.

GitHub Actions in the private source repository remain disabled until the inherited schedules, publishing destinations, credentials, and WS release workflow are reviewed. In particular, upstream release schedules must not publish unintended WS builds.

Remote installations require an idle-work check and desktop launcher coordination. Upgrade the supervising environment last from a persisted external-terminal handoff. Never stop active agents or write directly to live T3 userdata to make a rollout pass.

## OMP source and builds

WS OMP installation and update use the existing provider's Update action. The
destination host needs Python 3.12+ and GitHub CLI authenticated for the private
artifact repository. First adoption changes only that instance's binary path;
open OMP sessions defer this step. Existing configuration, environment variables,
credentials and session directories are retained.

Keep the OMP 18 pointer at `ws-omp-channel.json` on the private `ws-channel`
release. T3 servers with OMP form support look for `ws-omp-channel-19.json` on
that same release and use `<T3 home>/runtime/ws-omp/omp-bridge`. Legacy servers
continue to use `<T3 home>/runtime/ws-omp/omp`. Each channel accepts its own OMP
major. An unpublished 19 pointer leaves the current provider selection available.

Both pointers use `schemaVersion: 1`, the fork `version` (for example
`19.1.0-ws.900010.1`), immutable `releaseTag`,
`ompCommit`, `t3Commit`, and `archives`. Each archive specifies `platform`
(`darwin-arm64` or `linux-x64`), `file`, `sha256`, and `bytes`. Archives contain the
dist files at their root, including executable `omp`; symlinks and special files
are rejected. Retain companion files and executable permissions. Apply
`scripts/ws-omp-build-overlay.py` only to a disposable exact-pin build checkout
before compilation and record its output. The overlay disables the raw
executable's public update paths and makes Linux OMP 19 reserve the legacy
socket for the lifetime of its OFD lock.

Wait for OMP sessions and the daemon to exit before switching majors. On a host
with multiple OMP instances, use **Settings → Providers → Update** on each
managed instance you want to move to 19 before opening new sessions. Review
custom executable paths separately. Either managed major can start once the
other is idle. A verified archive can be staged while activation is deferred.

To revert a bridge provider
to 18, run `<T3 home>/runtime/ws-omp/omp-bridge rollback --legacy` on the server
host. It uses the installed OMP 18 receipt, even after a second 19 update makes
the previous bridge receipt another 19 version. The plain `rollback` command
uses the previous bridge receipt. Verify OMP 18 before reverting the T3 server.
Direct host invocation of `<T3 home>/runtime/ws-omp/omp-bridge deactivate` (for
reversing a first activation with no previous receipt) stays an operator
primitive under the same local-host trust boundary as `rollback --legacy` until
Package C4: it enforces the root locks, native idle checks, and `previous is
None`, while only the T3 server's `ProviderMaintenanceRunner` knows whether an
ordinary OMP provider instance in `settings.json` still references the launcher
path.

For Linux native builds hosted on macOS, also apply
`scripts/ws-omp-linux-overlay.py` before Bazel runs. It verifies the OMP pin and
applies the private Opus cross-archiver patch; record its patch digest. The patch
uses the target Zig archiver instead of Apple `ar`, which otherwise produced an
empty Linux archive. Native execution on Linux remains a separate release smoke.

See [runtime ownership decision](../internals/ws-omp-runtime.md) and
[WS changelog](ws-changelog.md). T3 automatic update feeds remain a separate concern.

`omp/` pins the exact WS OMP source commit for builds. Authenticate Git for the
private source repository and run `vp run omp:install` in a clone or linked
worktree. The installer uses the indexed gitlink and `.gitmodules` URL. T3
dependency setup and standard CI checkouts can leave the submodule
uninitialized.

If automatic OMP checkout fails, run `vp run omp:install` from the affected
worktree to finish the checkout. If Git reports a file conflict, preserve the
affected local work and resolve the conflict before retrying.

For existing WS clones, automatic worktree setup reads the shared submodule
URL. After updating the main T3 checkout, inspect its cached URL.

```sh
git config --local --get-all submodule.omp.url
```

If the cached URL is `https://github.com/klukacin/oh-my-pi.git` or
`git@github.com:klukacin/oh-my-pi.git`, update it once.

```sh
git config --local submodule.omp.url https://github.com/klukacin/oh-my-pi-ws.git
```

Git registers an unset submodule URL from `.gitmodules` during
initialization. If `omp/.git` exists, inspect the submodule's own origin.

```sh
git -C omp config --local --get-all remote.origin.url
```

If it has a single origin URL matching either former WS URL above, migrate
that origin too. Fetch the indexed pin into the submodule's local cache while
keeping its current checkout in place.

```sh
git -C omp remote set-url origin https://github.com/klukacin/oh-my-pi-ws.git
git -C omp fetch --no-tags origin "$(git rev-parse :omp)"
```

Keep custom mirror URLs and make the pinned commit available on the mirror
for automatic worktree setup. `vp run omp:install` reuses local objects and
fetches a missing pin through the tracked private HTTPS URL. To fetch over
SSH or through a mirror, configure Git's `url.<ssh-or-mirror-url>.insteadOf`
rule for that HTTPS URL or prefetch the pin through the desired remote.

Use the Bun version required by `omp/packages/natives/package.json` and the
Rust toolchain in `omp/rust-toolchain.toml`. The native build also requires the
host platform's compiler tools. `vp run omp:build` builds the host native addon
and executable under `omp/packages/coding-agent/dist/`. To test a candidate,
explicitly select that executable in the OMP provider's binary path on an
isolated T3 environment. Record the T3 commit, OMP commit, toolchain versions
and executable digest with each build.

Use `maintenance/18.x` as the target for private OMP 18.x maintenance branches.
Integrate the maintainer-selected upstream tag with the WS source and run the
focused protocol and lifecycle regressions before building. Keep deployed source
and earlier release commits reachable in the private repository for rollback.
Use the matching T3 source and build inputs when rebuilding an older release.
After publication approval, publish the source branch to `klukacin/oh-my-pi-ws`
and verify the exact commit is fetchable before updating the gitlink in a private
`t3code-ws` PR. Release builds use the recorded gitlink. [OMP upstream](https://github.com/can1357/oh-my-pi)

Use the public contribution fork for explicitly approved upstream changes.
Start those contributions from the selected upstream base and target the
original repository. Keep upstream licenses in the submodule. Retire a WS
patch once its upstream equivalent is integrated. Binary publication and
channel activation follow the separate release process. [OMP contribution fork](https://github.com/klukacin/oh-my-pi)

## Model gateway operations

The model gateway lets pinned Codex and Claude Code harnesses use Kimi and GLM
coding plans through a loopback listener inside the T3 server. It runs under the
server's own OS user with the same host trust boundary described in
[Security](../../SECURITY.md): an agent with full access on that machine can
reach the stored vendor keys.

Each environment stores at most one coding-plan key per vendor in
`<T3 home>/userdata/secrets/model-gateway-kimi.bin` and
`<T3 home>/userdata/secrets/model-gateway-glm.bin` (owner-only files managed by
`ServerSecretStore`, never written to `settings.json` or SQLite). Save, replace,
or clear keys only through **Settings → Providers** over loopback, direct TLS,
Tailscale Serve HTTPS, or T3 Connect; plaintext non-loopback connections are
refused for key writes. Keep a pre-gateway backup of `settings.json` before
rolling a server binary back to a release that predates gateway presets.

To verify readiness on an environment, open **Settings → Providers → Gateway
presets** for that environment. Each vendor row reports whether a key is set and
each preset reports whether it is ready or why it cannot launch (disabled,
missing key, missing or unpinned harness version, managed endpoint override, or
policy block).

Real-key qualification and the per-host inventory/cutover procedures live in the
maintainer's project notes at `notes/roadmap-accounts/g8-runbook/QUALIFICATION.md`
and `notes/roadmap-accounts/g8-runbook/CUTOVER.md`. Retiring the existing proxy
is a separate, later maintainer decision per host and at the shared proxy; it
remains blocked until real-key qualification passes and the remaining
prerequisites (images through the gateway, Claude inside Codex, and account
rotation) are built and qualified.
