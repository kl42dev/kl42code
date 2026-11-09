# WS development and releases

WS maintains an independent private development line. Upstream changes are selected and merged manually; they are not automatic releases into WS.

## Repository roles

- `https://github.com/klukacin/t3code-ws`: authoritative private WS source, with `main` as the integration branch and feature branches for work.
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

Fetch upstream into an isolated integration branch, select the upstream commit with the maintainer, review the difference, and merge or cherry-pick the selected changes. Preserve WS functionality and resolve conflicts there. Update the baseline record only when that integration actually lands. Run focused checks and `vp run check:changed` before pushing. Build and install are separate acceptance stages, and a passing PR does not establish deployment.

WS-only changes branch from private `main` and retain the baseline. Record the WS source commit, upstream commit, complete version, archive digests, and acceptance evidence with each release. Uncommitted build inputs require explicit dirty-source provenance; prefer committed source for future WS releases.

## Local build host

WS releases are built locally, without GitHub Actions. Studio is the dedicated build host; M5Air remains the supervising client and must not restart itself during an active agent turn. Use a version-specific build directory with a frozen source inventory and separate smoke-test homes. Studio has Xcode, Node 26, Rust, Python with safe tar extraction, and GitHub CLI. Pin the Node binary used for each release rather than inheriting a later Homebrew upgrade.

macOS artifacts use `Developer ID Application: WEB rjesenja d.o.o. (5X68L55TNU)`. Studio stores this identity in the separate `~/Library/Keychains/ws-build.keychain-db` keychain. Keep its unlock credential and any identity transfer files outside the repository; remove encrypted transfer files after verified import. Unlock the build keychain in the same SSH session that signs the artifact.

The upstream `--signed` recipe also requires its passkey provisioning configuration. WS builds without that profile package first, then use the repository's `@electron/osx-sign` dependency with the Developer ID identity, hardened runtime, and Electron entitlements. Verify the complete app with `codesign --verify --deep --strict` and check the expected TeamIdentifier before archiving or installing. Signing and Apple notarization are separate checks; a valid signature does not establish notarization or successful remote-environment connections.

## Private distribution

Artifact publication and automatic updater activation are separate. Private GitHub release URLs require authentication; a release page is not a generic Electron update feed. Keep credentials out of source, artifacts, manifests, and logs. Never route WS installations to the public upstream feed by default.

WS SSH launchers reuse an installed exact-version runtime first. A missing WS runtime is fetched with `gh release download` from `klukacin/t3code-ws-releases`, using the complete WS version as the release tag (without a `v` prefix). GitHub CLI must be installed and authenticated for that private repository on the remote host. Credentials stay on that host; they are not embedded in the launcher. A missing CLI, inaccessible release, or authentication failure stops with setup instructions rather than falling back to public upstream artifacts. Coordinated rollout can preinstall the exact runtime so SSH does not need to download it.

From a private source checkout, use `python3 scripts/ws-distribution.py check` to inspect the authenticated `ws-channel` pointer, or `python3 scripts/ws-distribution.py fetch` to download the current platform's archives into `~/.t3-ws-downloads/<version>`. `--platform darwin-arm64|linux-x64` selects another target. Downloads are checked against channel SHA-256 digests and sizes; existing mismatched files are not overwritten. These commands do not install or restart servers.

The channel downloader and SSH bootstrap are not an automatic desktop updater. Before enabling automatic WS updates, verify authenticated updater manifests and update/rollback with a candidate build. `docs/operations/ws-release.json` records version policy and provenance; it is not an implemented build input.

GitHub Actions in the private source repository remain disabled until the inherited schedules, publishing destinations, credentials, and WS release workflow are reviewed. In particular, upstream release schedules must not publish unintended WS builds.

Remote installations require an idle-work check and desktop launcher coordination. Upgrade the supervising environment last from a persisted external-terminal handoff. Never stop active agents or write directly to live T3 userdata to make a rollout pass.
