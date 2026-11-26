# Managed WS OMP Gateway Pipe Contract (Protocol v1)

- **Contract Version:** `1.3` (Frozen — `protocolVersion: 1`, `profileFormatVersion: 1`, `capability: "managed-responses-gateway-v1"`)
- **Status:** Frozen normative specification for Package **C1a** (`klukacin/oh-my-pi-ws`, child) and Package **C1b / C2 / C3** (`klukacin/t3code-ws`, parent).
- **Audience:** A developer implementing the child executable in `klukacin/oh-my-pi-ws` without reading T3 Code's source, and the T3 Code server tests enforcing the parent side. Every wire enumeration, frame shape, field bound, payload format, deadline, control pairing, and state transition is defined normatively in this document and Appendix A.
- **Versioned Repo Copy & Shared Machine Fixtures:**
  - `packages/provider-omp/src/server/fixtures/gateway-pipe-contract.md` (this exact frozen document, read directly by `packages/provider-omp/src/server/gatewayProtocol.test.ts` on every test run).
  - `packages/provider-omp/src/server/fixtures/gateway-protocol.json` (frames, safe runtime statuses, positive/negative ordered transcripts, and the `contractRules` manifest verified against this document and the test files by `gatewayProtocol.test.ts`).

All keywords **MUST**, **MUST NOT**, **SHOULD**, and **MAY** are normative requirements. Any violation of a **MUST** / **MUST NOT** rule on the wire is a **protocol violation** that fails closed.

---

## 1. Frozen Protocol Constants & Deadlines (`R-DEADLINE-*`)

### 1.1 Protocol & Model Identity

| Constant                            | Normative Value                                                              |
| ----------------------------------- | ---------------------------------------------------------------------------- |
| `protocolVersion`                   | `1`                                                                          |
| `profileFormatVersion`              | `1`                                                                          |
| `capability`                        | `"managed-responses-gateway-v1"`                                             |
| `provider`                          | `"anthropic"`                                                                |
| `targetModel` (exact allowed model) | `"anthropic/claude-opus-5-5"`                                                |
| `codexAlias`                        | `"claude-opus-5-5"`                                                          |
| `cliVerb`                           | `["auth-gateway", "managed"]`                                                |
| `oauthCallbackPort`                 | `54545`                                                                      |
| `oauthCallbackPath`                 | `"/callback"`                                                                |
| `oauthRedirectUri`                  | `"http://localhost:54545/callback"`                                          |
| `oauthAuthorizeOrigin`              | `"https://claude.ai"`                                                        |
| `oauthAuthorizePath`                | `"/oauth/authorize"`                                                         |
| `privateProfileSubpath`             | `"model-gateway-private/claude-omp"` (under T3 `stateDir`, mode `0700`)      |
| `profileLeaseFile`                  | `<profileDir>/profile.lock` (mode `0600`, exclusive non-blocking `flock(2)`) |
| `childPidRecordFile`                | `<profileDir>/managed-child.pid.json` (mode `0600`, atomic write by parent)  |

### 1.2 Byte, Queue, and Concurrency Limits

| Constant                   | Value                        | What It Counts                                                                                                                                                                                                                                                                                                                    |
| -------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxControlFrameBytes`     | `65_536` (64 KiB)            | Exact UTF-8 byte length of any control frame line **excluding** the terminating `0x0a` (all frames except `exchange.start`, `exchange.json`, `exchange.sse`).                                                                                                                                                                     |
| `maxSseEventBytes`         | `262_144` (256 KiB)          | Exact UTF-8 byte length of one `exchange.sse` line **excluding** the terminating `0x0a`.                                                                                                                                                                                                                                          |
| `maxExchangeRequestBytes`  | `4_194_304` (4 MiB)          | Exact UTF-8 byte length of `JSON.stringify(exchange.start.body)`.                                                                                                                                                                                                                                                                 |
| `maxExchangeResponseBytes` | `4_194_304` (4 MiB)          | For `exchange.json`: UTF-8 byte length of `JSON.stringify(exchange.json.body)`. For `exchange.sse`: cumulative sum of UTF-8 line byte lengths (**excluding** terminating `0x0a`) across all `exchange.sse` frames for that `exchangeId`. (`exchange.headers` and `exchange.end` do NOT count against this cumulative SSE budget.) |
| `maxFrameBytes`            | `4_259_840` (4 MiB + 64 KiB) | Hard raw-line byte cap (**excluding** `0x0a`) enforced incrementally before buffering or `JSON.parse`. Applies to `exchange.start` and `exchange.json` total lines as well as every other frame.                                                                                                                                  |
| `maxJsonDepth`             | `64`                         | Maximum JSON object/array nesting depth in any frame.                                                                                                                                                                                                                                                                             |
| `maxJsonTokens`            | `100_000`                    | Maximum JSON structural/value tokens in any frame.                                                                                                                                                                                                                                                                                |
| `maxConcurrentExchanges`   | `4`                          | Maximum simultaneously active exchanges per child process, counting both active exchanges and parent-cancelled exchanges awaiting their child terminal frame (`R-EXCH-7`, `R-DEADLINE-12`).                                                                                                                                       |
| `maxPendingControls`       | `16`                         | Maximum simultaneously in-flight control requests per child process (§2.1).                                                                                                                                                                                                                                                       |
| `maxQueuedOutboundFrames`  | `64`                         | Maximum buffered parent-to-child frames awaiting stdin write.                                                                                                                                                                                                                                                                     |
| `maxAuthFlowEvents`        | `32`                         | Maximum buffered child-to-parent auth flow events per flow.                                                                                                                                                                                                                                                                       |
| `defaultInitialCredits`    | `16`                         | Default `exchange.start.initialCredits`.                                                                                                                                                                                                                                                                                          |
| `maxCredits`               | `256`                        | Maximum `initialCredits` and maximum single `exchange.pull.credits` (`1..256`).                                                                                                                                                                                                                                                   |

### 1.3 Deadlines and Defaults (Both Sides)

| Rule ID         | Deadline                    | Default                   | Valid Range                                                        | Owner       | Semantics                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------- | --------------------------- | ------------------------- | ------------------------------------------------------------------ | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `R-DEADLINE-1`  | `startupTimeoutMs`          | `15_000` ms               | `1_000..60_000` ms                                                 | Parent      | Starts before enqueuing `hello`; covers enqueue, child launch/profile open, and receiving valid `ready` or `startup_error`. On expiry, parent fails closed (`handshake-timeout`), breaks the channel, terminates the child, confirms OS exit, and removes `managed-child.pid.json`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `R-DEADLINE-2`  | `controlTimeoutMs`          | `15_000` ms               | `1_000..60_000` ms                                                 | Parent      | Starts before enqueuing `status.get`, `auth.start`, `auth.manual_input`, `auth.cancel`, or `auth.sign_out`; covers enqueue, pipe write, and receiving the matching control reply. **On expiry, parent removes `requestId` from `pendingControls` and fails that request with `request-timeout` WITHOUT breaking the channel.** If the child later emits a stale reply for that expired `requestId`, the parent rejects it as an unmatched `requestId` (`protocol-violation`), breaks the channel, and terminates the child. At the owner layer, a timed-out `local-callback` `auth.start` or `auth.cancel` explicitly terminates the child and confirms OS exit before releasing port `54545` (`R-AUTH-7`), and a timed-out `auth.sign_out` falls back to retiring the child and running local cleanup (`R-AUTH-8`).                                                                                                                                                                      |
| `R-DEADLINE-3`  | `drainTimeoutMs`            | `15_000` ms               | `1_000..60_000` ms                                                 | Parent      | **One single combined deadline** starting before enqueuing `drain` and covering `drain` send, `drain.ack` receipt, clean `stdout` EOF, `stdin` EOF, and confirmed OS process exit `0`. There is NO second separate timeout after `drain.ack`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `R-DEADLINE-4`  | `headerDeadlineMs`          | `30_000` ms               | `1_000..30_000` ms                                                 | Both        | Starts before enqueuing `exchange.start` (parent) / upon admitting `exchange.start` (child). Covers obtaining upstream HTTP headers, including at most one same-sign-in HTTP 401 refresh recovery and resend. On parent expiry, parent sends `exchange.cancel { reason: "timeout" }` (arming `cancelTerminalDeadlineMs`, `R-DEADLINE-12`) and fails the exchange with `OmpGatewayExchangeError { phase: "pre-headers", code: "header-timeout" }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `R-DEADLINE-5`  | `idleDeadlineMs`            | `120_000` ms              | `1_000..120_000` ms                                                | Both        | Post-header inactivity ceiling between `exchange.headers` and `exchange.json` (JSON mode) or between consecutive `exchange.sse` / `exchange.end` / `exchange.error` frames (SSE mode). **Paused while SSE `remainingCredits === 0`** (intentional consumer backpressure); active whenever `remainingCredits > 0` even if the parent's downstream consumer has not yet polled the stream.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `R-DEADLINE-6`  | `authNetworkDeadlineMs`     | `30_000` ms               | fixed `30_000` ms                                                  | Child (C1a) | Per OAuth token exchange or identity bootstrap HTTP call (including after-refresh bootstrap).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `R-DEADLINE-7`  | `interactiveAuthDeadlineMs` | `300_000` ms              | `1_000..300_000` ms                                                | Both        | Interactive OAuth wait passed in `auth.start.timeoutMs` (parent enforces the `1_000..300_000` ms range). Child sets `auth.authorize.expiresAt` to UTC `now + auth.start.timeoutMs` when arming this timer. On expiry, child closes any callback listener and emits `auth.failed { code: "timed-out", listenerClosed }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `R-DEADLINE-8`  | `parentLossExitDeadlineMs`  | `5_000` ms                | fixed `5_000` ms                                                   | Child (C1a) | Maximum time after observing parent `stdin` EOF, broken `stdout` pipe, or flushing `startup_error` for the child to stop work, close any callback listener, finish or abort in-flight store cleanup, release `profile.lock`, and exit by itself.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `R-DEADLINE-9`  | `stdoutWriteDeadlineMs`     | `15_000` ms               | fixed `15_000` ms                                                  | Child (C1a) | Maximum time a blocked `stdout` write may stall before the child declares parent-pipe loss and executes the parent-loss shutdown path (`R-DEADLINE-8`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `R-DEADLINE-10` | `terminationGraceMs`        | `1_000` ms                | fixed `1_000` ms                                                   | Parent      | Grace period between `SIGTERM` and `SIGKILL` during forced child termination (overridable via injected deadline in tests).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `R-DEADLINE-11` | `grantEstimatedTtlMs`       | `2_592_000_000` ms (30 d) | fixed                                                              | Both        | Approximate re-sign-in horizon added to `authorizedAt` to compute `estimatedExpiresAt`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `R-DEADLINE-12` | `cancelTerminalDeadlineMs`  | `15_000` ms               | `15_000..60_000` ms (production parent); fixed `15_000` ms (child) | Both        | Default equals `controlTimeoutMs` (`15_000` ms). Starts per cancelled exchange when the parent sends `exchange.cancel` for a non-terminated exchange; covers the child aborting upstream work and writing its single terminal frame (`exchange.error { code: "cancelled" }`, `exchange.json`, or `exchange.end`, `R-EXCH-7`). The child **MUST** write the terminal within `15_000` ms of reading `exchange.cancel`, independent of any parent configuration. A production parent **MUST NOT** configure `cancelTerminalDeadlineMs` below `15_000` ms; smaller values are for tests only. When no terminal arrives within `cancelTerminalDeadlineMs`, the parent **MUST** fail closed (`failProtocol()`), breaking the channel (`protocol-violation`) and terminating the child per `R-LIFE-1` / `R-LIFE-2` / `R-FRAME-9`; the cancelled exchange slot and owner `busy` state are released **ONLY** by that channel-break and child-exit path, never by silently forgetting the exchange. |

---

## 2. Framing, Encoding, and JSON Strictness (`R-FRAME-*`)

- **`R-FRAME-1` (Transport exclusivity):** Protocol frames travel exclusively over inherited `stdin` (parent -> child) and `stdout` (child -> parent). `stderr` is drained continuously by the parent strictly as an opaque byte counter for diagnostics and **MUST NEVER** carry protocol frames, credentials, raw upstream responses, or signed state (the parent ignores all `stderr` content and never parses it as protocol frames). Neither side opens a listening socket for inference or broker traffic.
- **`R-FRAME-2` (LF-only line framing):** Every frame is serialized as a single-line UTF-8 JSON object terminated by exactly one ASCII LF byte (`0x0a`).
  - Writers **MUST NOT** emit empty lines, CR (`0x0d`), CRLF (`0x0d 0x0a`), or a UTF-8 BOM (`0xef 0xbb 0xbf`).
  - Readers **MUST** reject:
    - Any empty line (`0` bytes before `0x0a`),
    - Any raw CR byte (`0x0d`) anywhere in the line (both bare CR and CRLF `\r\n`),
    - Any UTF-8 BOM (`0xef 0xbb 0xbf`) at the start of the stream or any line.
  - Unicode line separators `U+2028` and `U+2029` **MUST NOT** act as frame delimiters; literal UTF-8 `U+2028` and `U+2029` inside JSON strings remain part of the same single LF-delimited frame.
- **`R-FRAME-3` (Fatal UTF-8):** All line bytes are decoded as strict UTF-8 with fatal error handling and BOM preservation (`ignoreBOM: true`). Any ill-formed UTF-8 byte sequence is a protocol violation.
- **`R-FRAME-4` (Partial line at EOF):** Any non-empty buffered bytes remaining when `stdout` or `stdin` reaches EOF without a terminating `0x0a` is a protocol violation.
- **`R-FRAME-5` (Hard incremental line cap):** Both readers **MUST** count incoming bytes per line before `0x0a` (excluding `0x0a`). As soon as the un-terminated line exceeds `maxFrameBytes` (`4_259_840`), the reader **MUST** immediately fail with `frame-too-large` / `protocol-violation` without buffering additional bytes or calling `JSON.parse`.
- **`R-FRAME-6` (Duplicate JSON keys & structural bounds):** Before or during JSON parsing, both sides **MUST** validate that:
  - The top-level JSON value is an object (`{ ... }`).
  - No JSON object at any nesting depth contains duplicate member names after JSON string unescaping (for example, `{"a":1,"a":2}` and `{"a":1,"\u0061":2}` are both forbidden).
  - Nesting depth does not exceed `maxJsonDepth` (`64`) and total JSON tokens do not exceed `maxJsonTokens` (`100_000`).
- **`R-FRAME-7` (Strict schemas & per-kind byte limits):** Every frame is decoded with unknown/excess properties rejected (`onExcessProperty: "error"`). Unknown `type` values, excess properties, wrong types, or lines exceeding the frame kind's byte limit (`maxControlFrameBytes`, `maxSseEventBytes`, `maxFrameBytes`, `maxExchangeRequestBytes`, `maxExchangeResponseBytes`) are protocol violations.
- **`R-FRAME-8` (Serialized complete writes):** Writers **MUST** serialize writes so two frames never interleave bytes on `stdin` or `stdout` (including concurrent frames larger than `PIPE_BUF`).
- **`R-FRAME-9` (Fail-closed on invalid frame — both sides):** Upon any violation of `R-FRAME-2` through `R-FRAME-7` or any state-machine violation:
  - **Parent** **MUST** immediately break the channel, fail all pending control requests, active exchanges, and active auth flows with `protocol-violation`, close `stdin`, and terminate the child until OS exit is confirmed.
  - **Child** **MUST** immediately stop admitting new work, cancel active exchanges, close any bound callback listener, close `stdout` without partial trailing bytes, clean up and release `profile.lock`, and exit non-zero.
- **`R-FRAME-10` (Bounded queues, concurrency limits, and non-blocking teardown):**
  - Parent bounds `outgoing` to `maxQueuedOutboundFrames` (`64`), `pendingControls` to `maxPendingControls` (`16`), `activeExchanges + cancelledAwaitingTerminal` to `maxConcurrentExchanges` (`4`, failing excess calls with `exchange-limit-reached`), and per-flow auth events to `maxAuthFlowEvents` (`32`).
  - Slow `accountUpdates` subscribers **MUST NOT** stall the stdout frame reader (parent uses latest-state `SubscriptionRef` + bounded sliding `PubSub(64)`).
  - Cancellation and timeout teardown (`exchange.cancel`) **MUST NOT** block indefinitely when `outgoing` is full because the child stopped reading `stdin`; if non-blocking enqueue fails, parent immediately breaks the channel and terminates the child.

### 2.1 Control Request / Reply Pairing & Ordering

Control replies **MAY** arrive in any order relative to the order requests were sent. At most **`maxPendingControls` (`16`)** control requests may be pending simultaneously; additional control calls fail locally on the parent with `control-limit-reached`. Every control reply with an unmatched `requestId` or mismatched reply type / `flowId` is a **protocol violation** (`R-FRAME-9`, `R-DEADLINE-2`). After `drain`, the parent sends no new control frames and fails such calls locally with `channel-closed` (`R-DRAIN-1`).

| Parent Control Frame | Valid Child Reply Frame(s)        | Correlation Key                                                                                                              | Deadline / Notes                                                                                                  |
| -------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `hello`              | `ready` \| `startup_error`        | Handshake first frame (`childGeneration`)                                                                                    | Sent once before any other frame; `startupTimeoutMs` (`R-DEADLINE-1`, `R-LAUNCH-4`).                              |
| `status.get`         | `status.result`                   | `requestId`                                                                                                                  | Safe account snapshot read; `controlTimeoutMs` (`R-DEADLINE-2`).                                                  |
| `auth.start`         | `auth.authorize` \| `auth.failed` | `auth.authorize`: `requestId` + `flowId`; immediate `auth.failed` (e.g. `port-in-use`, `already-in-progress`): `flowId` only | `controlTimeoutMs` (`R-DEADLINE-2`, `R-AUTH-2`, `R-AUTH-4`).                                                      |
| `auth.manual_input`  | `auth.manual_input_result`        | `requestId` + `flowId`                                                                                                       | Child replies immediately after local validation, before network token exchange (`R-AUTH-5`, `R-DEADLINE-2`).     |
| `auth.cancel`        | `auth.cancel_result`              | `requestId` + `flowId`                                                                                                       | Atomic cancel-vs-commit latch (`R-AUTH-6`, `R-DEADLINE-2`).                                                       |
| `auth.sign_out`      | `auth.sign_out_result`            | `requestId`                                                                                                                  | Must return `account.state === "signed-out"` (`R-AUTH-8`, `R-ACCT-3`, `R-DEADLINE-2`).                            |
| `drain`              | `drain.ack`                       | `requestId`                                                                                                                  | Must be the final frame on `stdout`; single combined `drainTimeoutMs` (`R-DEADLINE-3`, `R-DRAIN-1`, `R-DRAIN-2`). |

_(Non-control parent frames — `exchange.start`, `exchange.pull`, `exchange.cancel` — correlate by `exchangeId` and do not consume `maxPendingControls` slots; they are bounded separately by `maxConcurrentExchanges = 4`. Unsolicited / asynchronous child frames — `account.updated`, `auth.callback_closed`, `auth.verifying`, `auth.completed`, and post-`auth.authorize` `auth.failed` — carry no `requestId`.)_

---

## 3. Launch, Environment, and First Frames (`R-LAUNCH-*`)

- **`R-LAUNCH-1` (Verified executable & CLI arguments):**
  - Parent selects and verifies the activation receipt, version-directory receipt, and SHA-256 digest of the target executable (`<root>/versions/<version>/dist/omp`) under the shared-root runtime lock, and spawns that verified executable directly (not an indirection wrapper that re-resolves receipts independently) with exact argv:
    ```text
    auth-gateway managed --protocol-version 1 --profile-dir <profileDir>
    ```
  - `cwd` is `<profileDir>` (owner-only directory, mode `0700`).
- **`R-LAUNCH-2` (Allowlisted environment):**
  - Parent constructs a clean environment with `extendEnv: false` containing only host locale/path variables (`PATH`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`, `TERM`; on Windows also `Path`, `SYSTEMROOT`, `SystemRoot`, `WINDIR`, `COMSPEC`, `PATHEXT`), isolated profile subdirectories (`HOME`, `TMPDIR`, `TEMP`, `TMP`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME`, `PI_CODING_AGENT_DIR`, `OMP_DAEMON_DIR` under `<profileDir>`), `CI=true`, and `PI_NO_TITLE=1`.
  - All proxy (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` and lowercase variants), TLS (`NODE_EXTRA_CA_CERTS`, `NODE_TLS_REJECT_UNAUTHORIZED`), base URL (`ANTHROPIC_BASE_URL`, `FOUNDRY_BASE_URL`), custom header (`ANTHROPIC_CUSTOM_HEADERS`), version override (`PI_AI_CLAUDE_CODE_VERSION`), and vendor credential (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`) environment variables are stripped.
  - Child **MUST** pin vendor egress strictly to `https://api.anthropic.com` with `redirect: "error"` and `maxRetries: 0`, ignoring any ambient proxy/TLS/base-URL/header/key overrides.
- **`R-LAUNCH-3` (Profile lease acquisition before store open):**
  - Before opening `<profileDir>/auth.sqlite` or mutating any file inside `<profileDir>`, the child **MUST** acquire an exclusive non-blocking `flock(2)` (`LOCK_EX | LOCK_NB`) on `<profileDir>/profile.lock` (opened with `O_CREAT | O_RDWR | O_NOFOLLOW`, verifying regular file owned by current EUID, mode `0600`).
  - If the lease is already held, the child **MUST** reply with `startup_error { childGeneration, code: "profile-lease-held" }`, flush and close `stdout`, and exit non-zero within `parentLossExitDeadlineMs` (`R-DEADLINE-8`) without touching `auth.sqlite`.
- **`R-LAUNCH-4` (`hello` -> `ready` | `startup_error` handshake):**
  - Parent sends `hello` as its first frame immediately after recording the child's OS identity (`R-LIFE-3`).
  - Child **MUST NOT** emit any frame on `stdout` before receiving `hello`.
  - Child **MUST** reply with either `ready` (echoing exact `protocolVersion: 1`, `profileFormatVersion: 1`, `capability: "managed-responses-gateway-v1"`, `childGeneration === hello.childGeneration`, `profileId === hello.profileId`, exact 1-element tuple `allowedModels: ["anthropic/claude-opus-5-5"]`, `runtimeVersion`, `ompCommit`, `t3Commit`, and a valid `account`) OR `startup_error { childGeneration: hello.childGeneration, code }`, then flush `stdout`, close `stdout`, and exit non-zero within `parentLossExitDeadlineMs` (`R-DEADLINE-8`).
  - Every subsequent frame in either direction **MUST** carry `childGeneration === hello.childGeneration`. Any mismatch is a protocol violation.
  - Emitting a second `ready` or `startup_error` after `ready` is a protocol violation.
- **`R-LAUNCH-5` (Unparseable / unsupported version before `childGeneration` is known):**
  - If the child rejects `--protocol-version <N>` at CLI argument parsing, OR receives a `hello` frame whose `childGeneration` cannot be parsed as a positive integer, the child **MUST** write **zero bytes** to `stdout`, close `stdout`, and exit non-zero (recommended exit code `64`).
  - If the child parses a valid positive integer `childGeneration` from `hello` and detects an unsupported `protocolVersion` or `profileFormatVersion`, it **MUST** emit `startup_error` (`unsupported-protocol-version` or `unsupported-profile-format`) with that `childGeneration`, flush `stdout`, close `stdout`, and exit non-zero within `parentLossExitDeadlineMs`.
- **`R-LAUNCH-6` (Parent startup error precedence):**
  - Parent drains `stdout` through first frame or EOF before concluding an early-exit error, so a flushed `startup_error` or malformed frame is never raced out by immediate child exit:
    1. Valid `startup_error` frame -> maps deterministically across all five `OmpGatewayStartupErrorCode` values:
       - `"unsupported-protocol-version"` -> `incompatible-protocol`
       - `"unsupported-profile-format"` -> `incompatible-profile-format`
       - `"profile-lease-held"` -> `profile-lease-held`
       - `"profile-corrupt"` -> `profile-corrupt`
       - `"startup-failed"` -> `spawn-failed`
    2. `ready` frame with mismatched `protocolVersion` or `capability` or `allowedModels` -> `incompatible-protocol`; mismatched `profileFormatVersion` -> `incompatible-profile-format`; mismatched `runtimeVersion`/`ompCommit`/`t3Commit` against expected receipt provenance -> `incompatible-provenance`.
    3. Malformed/invalid-schema/duplicate-key/wrong-generation/unexpected-type first frame -> `protocol-violation`.
    4. Clean `stdout` EOF with zero frames before `ready` and child exit -> `incompatible-protocol` (with observed OS `exitCode`).
    5. `startupTimeoutMs` elapsed before any of the above -> `handshake-timeout`.

---

## 4. Process Lifetime, Pipe EOF, and Owner-Loss Recovery (`R-LIFE-*`)

- **`R-LIFE-1` (Pipe EOF / broken pipe is fatal on both sides):**
  - **Child obligation (C1a):** On `stdin` EOF (outside or after `drain`) OR broken-pipe / stalled write on `stdout` (`R-DEADLINE-9`), the child **MUST** immediately stop admitting new work, abort active exchanges, close any bound OAuth callback listener, finish or abort store cleanup, close `auth.sqlite`, release `profile.lock`, and exit by itself within `parentLossExitDeadlineMs` (`5_000` ms).
  - **Parent obligation (T3):** Any `stdout` EOF outside the post-`drain.ack` clean-exit window, OR any `stdin` write failure (`EPIPE` / broken pipe), **MUST** fail the channel closed AND actively terminate the child process (`SIGTERM` -> `terminationGraceMs` -> `SIGKILL`) until OS exit is confirmed.
- **`R-LIFE-2` (Pipe failure is NOT an OS exit):**
  - A broken pipe, `stdin` write failure, or `stdout` EOF does **NOT** prove that the child OS process has exited.
  - Parent **MUST** keep `exited` unresolved, keep any bound callback port `54545` reservation held, keep `drain-deferred` fenced, keep `<profileDir>/managed-child.pid.json` intact, and refuse replacement or credential cleanup until the child's actual OS exit is confirmed (OS exit signal / process gone).
- **`R-LIFE-3` (Crash-safe child identity record):**
  - Immediately after spawn and **BEFORE** sending `hello`, parent observes the child's OS process identity (`pid`, `pgid`, and OS start identity: `linux:<boot_id>:<stat_starttime_ticks>` on Linux; `darwin:<UTC C-locale ps lstart>` on macOS) along with the owner's own `(ownerPid, ownerStartIdentity, hostname)` and writes `<profileDir>/managed-child.pid.json` atomically (`write + fsync + rename`, mode `0600`).
  - If the child is alive and its start identity cannot be observed, or if an invalid/symlinked record already sits at `managed-child.pid.json`, parent **MUST** fail closed, terminate the handle it just spawned, await OS exit, and fail spawn without sending `hello`.
  - Parent removes `<profileDir>/managed-child.pid.json` **ONLY** after confirming that exact process has exited (matching `pid` + `startIdentity`).
- **`R-LIFE-4` (Restart recovery, record hardening, three-state observation, and exact-identity termination):**
  - Before spawning a replacement child, before executing runtime maintenance activation, before fallback local credential deletion, and before removing a profile directory, parent **MUST** inspect `<profileDir>/managed-child.pid.json` (and all profile records under `<stateDir>/model-gateway-private/claude-omp/` before runtime maintenance).
  - **Record file hardening:** Parent opens `managed-child.pid.json` using `lstat` plus `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` and `fstat`, verifying a regular file (`S_ISREG`), owned by the current EUID, mode `0600`, and bounded size (`<= 16 KiB`). Any symlink (including a dangling symlink), non-regular file, wrong owner, or looser mode fails closed as `corrupt-record` without signaling or removing the path.
  - **Three-state process observation (`alive | not-found | unknown`):**
    - On macOS, `ps -ww -o pid=,pgid=,stat=,lstart= -p <pid>` (`LC_ALL=C TZ=UTC`) indicates `not-found` **ONLY** on exit code `1` with empty `stdout` and empty `stderr`. A spawn error, timeout, other exit code, non-empty `stderr`, or unparseable output is **`unknown`**.
    - On Linux, reading `/proc/<pid>/stat` indicates `not-found` **ONLY** on `ENOENT`. A missing/unreadable `/proc/sys/kernel/random/boot_id`, `EACCES`, other I/O error, or unparseable `stat` is **`unknown`**.
    - Whenever observing the foreign owner PID OR the recorded child PID (before signaling, during post-`SIGTERM` polling, before `SIGKILL`, or at final confirmation) returns **`unknown`**, parent **MUST** fail closed (`identity-unavailable`), **MUST** keep `managed-child.pid.json` intact, **MUST NOT** signal, **MUST NOT** spawn a replacement, **MUST NOT** delete credentials or run maintenance, and **MUST** surface an actionable blocker carrying the typed recovery reason and full record path `<stateDir>/model-gateway-private/claude-omp/<preset>/managed-child.pid.json`.
  - If a record is corrupt or from a different hostname, or if its recorded `ownerPid` + `ownerStartIdentity` belongs to another live owner process, parent **MUST** fail closed without signaling anything or touching credentials, carrying the typed recovery reason (`corrupt-record`, `foreign-host`, `owner-alive`, `still-alive`, `identity-unavailable`, `unsupported-platform`) and full record path through the owner error so Package C3 can guide recovery.
  - Signaling a recorded child is permitted **IF AND ONLY IF** the observed process at `record.pid` is `alive` (non-zombie), has `observed.startIdentity === record.startIdentity`, AND `observed.pgid === record.pgid`. Never kill by process name, executable path, or argv pattern.
  - If `record.pid` is `not-found`, zombie, or belongs to a recycled process with a different `startIdentity` or `pgid`, parent **MUST NOT** signal it; the recorded child is already gone and the stale record may be removed.
  - If the exact recorded child is still alive, parent sends `SIGTERM` to its recorded process group, awaits exit up to `terminationGraceMs`, re-verifies `startIdentity` + `pgid` before sending `SIGKILL`, and confirms via OS observation that the exact process is gone (`not-found`, zombie, or recycled) before removing the record or proceeding. If it cannot be confirmed gone, parent fails closed (`still-alive`).

---

## 5. Account State Machine & Monotonic Credential Generation (`R-ACCT-*`)

### 5.1 Primitive Formats

- `SafeId`: `/^[A-Za-z0-9._:-]{1,128}$/`
- `PositiveInt`: integer `>= 1`
- `NonNegativeInt`: integer `>= 0`
- `WsOmpVersion`: `/^\d+\.\d+\.\d+-ws\.[1-9]\d*\.[1-9]\d*$/`
- `GitCommitHex`: `/^[0-9a-f]{40}$/`
- `Sha256Hex`: `/^[0-9a-f]{64}$/`
- `IsoTimestamp`: `/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/` (must parse as a valid calendar timestamp)
- `AccountLabel`: `/^[^\x00-\x1f\x7f]{1,256}$/` (safe display label only; never tokens or raw secrets)
- `OAuthCode`: `/^[^\x00-\x20\x7f#]{1,4096}$/`
- `OAuthState`: `/^[^\x00-\x20\x7f#]{1,1024}$/`
- `SseEventName`: `/^[a-z0-9._-]{1,128}$/`

### 5.2 Legal `OmpGatewayAccountSnapshot` Combinations (`R-ACCT-1`)

- **`R-ACCT-1` (Legal `OmpGatewayAccountSnapshot` combinations):** Every `OmpGatewayAccountSnapshot` (in `ready`, `status.result`, `account.updated`, `auth.completed`, `auth.sign_out_result`, `exchange.error.account`) **MUST** obey this exact state table; any contradiction is `invalid-frame`:

| `state`             | `credentialGeneration` | `lineageTag`        | `accountLabel`         | `authorizedAt` / `estimatedExpiresAt`                                                                                      | `invalidatedReason`                    | `refresherActive` |
| ------------------- | ---------------------- | ------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | ----------------- |
| `"signed-out"`      | `>= 0`                 | `null`              | `null`                 | both `null`                                                                                                                | `null`                                 | `false`           |
| `"signed-in"`       | `>= 1`                 | `SafeId` (non-null) | `AccountLabel \| null` | if `authorizedAt` is `null`, `estimatedExpiresAt` MUST be `null`; else `estimatedExpiresAt` is `null` or `>= authorizedAt` | `null`                                 | `boolean`         |
| `"expired"`         | `>= 1`                 | `SafeId` (non-null) | `AccountLabel \| null` | same timestamp rule as `signed-in`                                                                                         | `null`                                 | `false`           |
| `"invalidated"`     | `>= 1`                 | `SafeId` (non-null) | `AccountLabel \| null` | same timestamp rule as `signed-in`                                                                                         | `OmpGatewayAuthFailureCode` (non-null) | `false`           |
| `"transient-error"` | `>= 1`                 | `SafeId` (non-null) | `AccountLabel \| null` | same timestamp rule as `signed-in`                                                                                         | `null`                                 | `boolean`         |

### 5.3 Authentication Gate, No-Gap Owner Reconciliation, Monotonic Transitions, and Mandatory `account.updated` (`R-ACCT-2`, `R-ACCT-3`, `R-ACCT-4`, `R-ACCT-5`)

- **`R-ACCT-2` (Authenticate before publishing & zero post-`ready` gap):**
  - Parent **MUST NOT** publish any account snapshot to `currentAccount`, `accountUpdates`, or owner account status until `ready` has passed all version, capability, profile, model, provenance, and `R-ACCT-1` checks.
  - `process.accountUpdates` atomically subscribes to the bounded update stream and prepends the child's current committed snapshot so subscribers never miss updates arriving between `ready` and subscription.
  - When attaching watchers for a newly committed child under `stateLock`, the owner **MUST** reconcile its account status with the child's current account state **before returning from child startup**, applying any post-`ready` transition and emitting its corresponding grant revocation (`account-invalidated`, `account-expired`, `account-signed-out`, or `credential-rotated`).
- **`R-ACCT-3` (Monotonic `credentialGeneration` & exhaustive equal-generation transition rule):**
  - `credentialGeneration` is the **sign-in / grant lifecycle counter** persisted in `<profileDir>/auth.sqlite` across child restarts (`0` on a fresh never-signed-in profile).
  - Transparent same-account access-token rotation (timed sweep or the single pre-header HTTP 401 recovery) keeps the **same** `lineageTag` and **same** `credentialGeneration`.
  - Every account-bearing frame is validated through one transition function `validateAccountTransition(prev, next, source)`:
    1. `isValidAccountSnapshot(next)` **MUST** be `true` (`R-ACCT-1`).
    2. `next.credentialGeneration < prev.credentialGeneration` -> **FORBIDDEN** (protocol violation).
    3. When `next.credentialGeneration === prev.credentialGeneration`:
       - `next.lineageTag` **MUST** equal `prev.lineageTag`.
       - **Exhaustive allowed state transitions at equal `credentialGeneration`:**
         - `next.state === prev.state` (idempotent repeats such as `status.result`, or metadata updates such as `refresherActive` / `accountLabel` / timestamp updates within the same state and lineage); OR
         - `prev.state === "signed-in"` -> `next.state === "transient-error"`; OR
         - `prev.state === "transient-error"` -> `next.state === "signed-in"`.
       - **Every other state change at equal `credentialGeneration` is FORBIDDEN** (including `expired -> invalidated`, `invalidated -> expired`, any transition into or out of `signed-out`, any transition into or out of `invalidated`, and any transition into or out of `expired`). All such transitions **MUST** strictly advance `credentialGeneration` (`next.credentialGeneration > prev.credentialGeneration`).
    4. When `next.credentialGeneration > prev.credentialGeneration`:
       - Any valid `R-ACCT-1` snapshot is allowed subject to the source-specific rules below. In particular, `status.result`, `account.updated`, and `exchange.error.account` MAY transition from `signed-out` or `invalidated` to `signed-in` when `credentialGeneration` strictly increases, allowing the parent to reconcile with the child's durable SQLite state (for example after an `auth.cancel` that arrived after commit per `R-AUTH-6`).
    5. Source-specific requirements:
       - `auth.completed`: `next.state` **MUST** be `"signed-in"`, `next.lineageTag !== null`, AND `next.credentialGeneration` **MUST** strictly exceed the generation in force when `auth.start` began (either strictly advancing `prev.credentialGeneration` directly, or matching the identical newly-advanced snapshot just published by the preceding `account.updated` per `R-ACCT-5`).
       - `auth.sign_out_result`: `next.state` **MUST** be `"signed-out"`, AND if `prev.state !== "signed-out"` then `next.credentialGeneration > prev.credentialGeneration`.
  - Any frame violating `R-ACCT-3` is rejected as a **protocol violation** and **NEVER** published.
- **`R-ACCT-4` (Correlation before publication):**
  - `auth.completed` **MUST** be correlated to an authorized, still-current (non-cancelled, non-settled) `flowId` **BEFORE** validating or publishing `frame.account`. A late `auth.completed` for a cancelled flow is discarded with zero account publication. An unknown `flowId` or second `auth.completed` for an already-completed flow is a protocol violation.
  - `exchange.error` **MUST** be correlated to a currently active, non-settled `exchangeId` **BEFORE** applying `frame.account`. An `exchange.error` on a parent-cancelled exchange is discarded with zero account publication. An `exchange.error` on an unknown or already-child-terminated exchange is a protocol violation.
- **`R-ACCT-5` (Mandatory `account.updated` emission on every account state change):**
  - **Child obligation (C1a):** Whenever the child commits **any** change to its account snapshot — including sign-in completion, grant invalidation (whether from an exchange or the background refresher), grant expiry, a refresh that changes `credentialGeneration` or `refresherActive`, a transient refresh failure or recovery (`signed-in <-> transient-error`), or sign-out — the child **MUST** emit `account.updated` promptly in commit order and **strictly before any frame that depends on the new state** (such as `auth.completed`, `auth.sign_out_result`, `exchange.error`, or a subsequent `status.result`).
  - **Parent acceptance:** Because the child emits `account.updated` before `auth.completed`, `auth.sign_out_result`, and `exchange.error` carrying the same newly committed snapshot, the parent accepts the dependent frame's matching snapshot without treating the repeat as a violation while still rejecting any `auth.completed` whose `credentialGeneration` did not strictly advance past the generation in force when `auth.start` began.

---

## 6. Interactive Sign-in & Sign-out (`R-AUTH-*`)

All auth frame schemas are defined in full in Appendix A.

- **`R-AUTH-1` (Unique `flowId` and single active flow):** Parent uses a unique `flowId` per child generation. At most one sign-in flow is active at a time. Starting a second concurrent flow fails with `auth.failed { code: "already-in-progress", listenerClosed: true }` (child) / `sign-in-in-progress` (owner).
- **`R-AUTH-2` (Mode, callback listener binding, and `expiresAt`):**
  - `mode: "local-callback"`:
    - `auth.start.callbackPort` **MUST** be `54545`.
    - Parent reserves port `54545` in `ModelGateway` (blocking preview/tunnel/scanner) **BEFORE** sending `auth.start`.
    - Child **MUST** bind port `54545` on **loopback interfaces only** (`127.0.0.1` and `[::1]` where available; never wildcard/non-loopback) for both `/callback` and any browser-only `/launch` path, with no random-port fallback.
    - Child emits `auth.authorize` **ONLY AFTER** binding succeeds, and **MUST** set `listenerBound: true`. Receiving `listenerBound: false` in `local-callback` mode is a protocol violation.
    - If binding fails (port occupied), child **MUST NOT** emit `auth.authorize`; it **MUST** reply immediately with `auth.failed { flowId, code: "port-in-use", listenerClosed: true }` (matched by `flowId` as the reply to `auth.start`).
  - `mode: "manual-only"`:
    - `auth.start.callbackPort` **MUST** be omitted.
    - Child **MUST NOT** bind any socket (`/callback` or `/launch`) and **MUST** set `auth.authorize.listenerBound: false`. Receiving `listenerBound: true` or any `auth.callback_closed` frame in `manual-only` mode is a protocol violation.
  - **`auth.authorize.expiresAt`:** In both modes, the child **MUST** set `auth.authorize.expiresAt` to the UTC `IsoTimestamp` equal to `now + auth.start.timeoutMs` at the moment the child arms the flow's interactive timeout (`R-DEADLINE-7`).
- **`R-AUTH-3` (Bounded `authorizationUrl`):**
  - Length `<= 8_192`, no ASCII control characters or whitespace (`[\x00-\x20\x7f]`).
  - Exact origin `https://claude.ai`, exact pathname `/oauth/authorize`, empty username/password/hash.
  - Query string has at most `16` parameters, each parameter name matching `/^[A-Za-z0-9_.-]{1,64}$/` and each value `<= 1_024` chars.
  - Exact singleton required params: `state` (`OAuthState`), `redirect_uri` (`"http://localhost:54545/callback"`), `code_challenge` (`/^[A-Za-z0-9._~-]{1,256}$/`), `code_challenge_method` (`"S256"`).
  - If `response_type` is present, it **MUST** appear once with value `"code"`.
  - Forbidden query params: `code_verifier`, `client_secret`, `access_token`, `refresh_token`.
- **`R-AUTH-4` (Phase ordering):**
  - Before `auth.authorize`: only `auth.authorize` or `auth.failed` (as immediate failure reply to `auth.start`) may arrive for `flowId`. `auth.verifying`, `auth.completed`, or `auth.callback_closed` before `auth.authorize` is a protocol violation.
  - After `auth.authorize`: `auth.verifying` may arrive **at most once** before a terminal (`auth.completed` or `auth.failed`). Duplicate `auth.verifying` or `auth.verifying` after terminal is a protocol violation.
- **`R-AUTH-5` (Manual input parsing, prompt acknowledgement, and race with local callback):**
  - Both parent and child enforce Design Addendum P3-1:
    - Full URL requires exact `http://localhost:54545/callback`, empty credentials/fragment, singleton `code` (`OAuthCode`, no `#` even after percent-decoding `%23`), and singleton `state` (`OAuthState`) matching flow state.
    - `code#state` rejects empty state (`code#`), extra `#`, or mismatched state.
    - Bare `code` passes `state: null` and binds via the flow's generated state and PKCE verifier at the vendor token endpoint.
  - **Child obligation (C1a):** Child **MUST** send `auth.manual_input_result` immediately after local flow/state validation and **BEFORE** performing network token exchange or identity bootstrap (so it completes well within `controlTimeoutMs = 15_000` ms).
  - **Legal `auth.manual_input_result` pairs (enforced by schema):**
    - `accepted: true` **MUST** omit `reason`.
    - `accepted: false` **MUST** include `reason` (`"flow-not-found" | "already-settled" | "invalid-code" | "state-mismatch"`).
  - **Child obligation (C1a):** In `local-callback` mode, manual input and the loopback `/callback` listener race against one atomic first-winner latch inside the child. Once one wins, the loser is rejected (`already-settled` / HTTP error) and cannot trigger a second token exchange.
- **`R-AUTH-6` (Legal `auth.cancel_result` pairs, unknown/settled flows, cancel-vs-commit latch, and parent undo rule):**
  - In `manual-only` mode (or when no callback listener was bound), `auth.cancel_result.listenerClosed` **MUST** be `true`.
  - When `listenerClosed: false`, child **MUST** emit `auth.callback_closed` once the socket closes.
  - **Unknown or already-settled `flowId` (C1a obligation):** If `auth.cancel` names a `flowId` that is unknown to the child OR has already settled (previously completed, failed, timed out, or already cancelled), the child **MUST** reply `auth.cancel_result { childGeneration, requestId, flowId, cancelled: false, listenerClosed }` where `listenerClosed` is `true` for any unknown, never-authorized, or `manual-only` flow (or when no callback listener remains bound), and `false` only if a previously bound `local-callback` listener for that flow is still closing asynchronously (in which case the child **MUST** emit `auth.callback_closed` once closed per `R-AUTH-7`).
  - **Child cancel-vs-commit latch (C1a obligation):** The child maintains one atomic settlement latch between committing a grant to `auth.sqlite` and handling `auth.cancel`:
    - If `auth.cancel` wins **before** the child commits the new grant to `auth.sqlite`: the child **MUST** abort any in-flight token exchange or identity bootstrap, **MUST NOT** persist the grant, **MUST NOT** emit `account.updated` or `auth.completed`, and **MUST** reply `auth.cancel_result { cancelled: true, listenerClosed }`.
    - If `auth.cancel` arrives **after** the child has already durably committed the new grant to `auth.sqlite` (and emitted or queued `account.updated` + `auth.completed`): the child **MUST NOT** roll back or silently delete the committed grant, and **MUST** reply `auth.cancel_result { cancelled: false, listenerClosed }`.
  - **Normative parent action on `auth.cancel_result` (T3 obligation):**
    - On `auth.cancel_result { cancelled: true }`: the owner reports the flow as `cancelled`.
    - On `auth.cancel_result { cancelled: false }` (the grant committed before cancel reached the child): the parent **MUST** honour the user's cancel by sending `auth.sign_out` for that grant and reporting the flow as `cancelled` **ONLY** when `auth.sign_out_result` confirms `account.state === "signed-out"` (updating owner account state to `signed-out`). If `auth.sign_out` cannot be confirmed (timeout, channel error, or protocol violation), the parent **MUST** reconcile its account state (`status.get` if the channel is still open, else latest published child snapshot) and report the truth (that the account remains `signed-in` and cancel could not be undone) through its account state, flow outcome (`completed` with the live snapshot when `signed-in`, or `failed` when unconfirmed), and a `cleanup-failed` error from `cancelSignIn` — **NEVER** reporting `"cancelled"` over a live or unconfirmed grant.
    - If `auth.cancel` itself fails (timeout or pipe error), the parent **MUST NOT** report `"cancelled"`; it settles the flow as `failed` and returns an error from `cancelSignIn`.
- **`R-AUTH-7` (Callback closure ordering & port `54545` lease lifetime):**
  - **Child (preferred order):** Close the port `54545` listener and emit `auth.callback_closed` **before** `auth.completed` (or set `listenerClosed: true` on `auth.failed` / `auth.cancel_result`). If the child closes the listener asynchronously after emitting `auth.completed`, or emits `auth.failed { listenerClosed: false }` / `auth.cancel_result { listenerClosed: false }`, it **MUST** emit `auth.callback_closed` as soon as the listener closes and before accepting a subsequent `local-callback` flow.
  - **Parent:** Tracks the port `54545` reservation **independently** of `activeSignIn` and auth flow settlement. Parent still processes `auth.callback_closed` arriving after `auth.completed`, `auth.failed { listenerClosed: false }`, or `auth.cancel_result { listenerClosed: false }`. Parent releases the port `54545` reservation **ONLY** when:
    1. `auth.start` was never sent on the wire, OR
    2. Child explicitly confirmed closure (`auth.callback_closed`, `auth.failed { listenerClosed: true }`, or `auth.cancel_result { listenerClosed: true }`), OR
    3. Child's actual **OS process exit** is confirmed (`R-LIFE-2`).
  - On `auth.start` or `auth.cancel` control timeout or pipe error after sending `auth.start` in `local-callback` mode, parent **MUST NOT** release the reservation until child termination and confirmed OS exit.
- **`R-AUTH-8` (Profile admission fences — including in-flight starts — active sign-in on `auth.sign_out`, and fallback cleanup):**
  - Owner persists a profile-bound admission fence (`disabled` / `signing-out` / `sign-out-pending-cleanup` / `removing` / `remove-pending-cleanup`) **BEFORE** revoking grants or mutating credentials, blocking new exchanges, managed runs, and sign-ins.
  - **In-flight start coverage:** The admission fence also covers any `startingChild` or `startingSignIn` claim already taken for that preset and not yet committed. `disableProfile`, `signOutProfile`, and `removeProfile` mark matching in-flight claims as fenced under `stateLock`; while a `startingChild` is still in flight for that preset, `signOutProfile` and `removeProfile` durably persist `sign-out-pending-cleanup` / `remove-pending-cleanup`, fence the in-flight start so it aborts, and return the distinct **`cleanup-pending`** result (meaning "accepted and fenced — `enableProfile` refuses with `profile-fenced`; call `signOutProfile` / `removeProfile` again once the in-flight start aborts to finish cleanup", distinct from `busy` where nothing changed). Both child commit and sign-in install commit re-check claim fencing and `assertProfileAdmissible` under `stateLock`, draining/terminating any uncommitted child (confirming OS exit and removing `managed-child.pid.json`), cancelling any uncommitted sign-in flow and releasing port `54545`, and refusing with `profile-fenced` so the owner never ends signed in on a fenced profile.
  - **Active sign-in when `auth.sign_out` arrives (C1a obligation):** If a sign-in flow is active inside the child when `auth.sign_out` arrives, the child **MUST** abort the uncommitted flow, close any bound callback listener, emit `auth.failed { childGeneration, flowId, code: "cancelled", listenerClosed: true }` **BEFORE** emitting `account.updated` and `auth.sign_out_result`, clear any stored grant in `auth.sqlite`, and emit `account.updated` followed by `auth.sign_out_result { account: signed-out }`. (If the sign-in had already committed to `auth.sqlite` before `auth.sign_out` arrived, `auth.sign_out` clears that committed grant at a strictly higher `credentialGeneration`, emitting `account.updated` then `auth.sign_out_result`.) When the stored account is already `signed-out`, the child replies with its current snapshot unchanged (same `credentialGeneration`) and emits no `account.updated`.
  - `auth.sign_out_result` is accepted **ONLY** if `account.state === "signed-out"` and `R-ACCT-3` passes (enforced at the pipe layer); otherwise it is a protocol violation.
  - Fallback local credential cleanup (when runtime is missing/incompatible or child sign-out fails) **MUST**: (1) confirm all in-memory and recorded child processes have exited (`R-LIFE-4`), (2) acquire the same exclusive OS lease on `<profileDir>/profile.lock` (`R-LAUNCH-3`), (3) propagate any file deletion error (never silently ignore unlink errors), and (4) leave the profile in a retryable fenced state (`sign-out-pending-cleanup` / `remove-pending-cleanup`) on any error.
  - Durable cleanup state persistence across server restarts is owned by Package **C3** via the `OmpGatewayProfileStateStore` seam; when that seam is absent, C1b refuses to report durable cleanup as complete (`cleanup-store-unavailable`).

---

## 7. Exchanges, Backpressure, Payload Format, and Terminal Semantics (`R-EXCH-*`)

All exchange frame schemas and all 19 `OmpGatewayExchangeErrorCode` triggers are defined in full in Appendix A.

- **`R-EXCH-1` (Unique `exchangeId` per child generation):** Parent **MUST** assign a unique `exchangeId` per `childGeneration` and **MUST NOT** reuse an `exchangeId` (even after completion or cancellation) on the same child generation.
- **`R-EXCH-2` (`exchange.start` body invariants):**
  - `body.model` **MUST** equal `"anthropic/claude-opus-5-5"` (exact match with `targetModel`).
  - `body.store` **MUST** equal `false`.
  - `body.stream` **MUST** equal `exchange.start.stream`.
  - `JSON.stringify(body)` UTF-8 bytes **MUST** be `<= maxExchangeRequestBytes` (`4_194_304`), and total line bytes `<= maxFrameBytes`.
- **`R-EXCH-3` (Success headers vs error frames):**
  - Every successful response **MUST** begin with exactly one `exchange.headers` frame with `status: 200`, `attestedModel: "anthropic/claude-opus-5-5"`, `credentialGeneration === exchange.start.credentialGeneration`, and `contentType` matching `exchange.start.stream` (`"text/event-stream"` if `true`, `"application/json"` if `false`).
  - Every non-200 HTTP error (4xx/5xx) before response body streaming **MUST** be sent as `exchange.error` with `phase: "pre-headers"` and optional `status: 400..599` (NEVER as `exchange.headers`).
  - Duplicate `exchange.headers`, or any payload (`exchange.json`, `exchange.sse`, `exchange.end`) before `exchange.headers`, or payload type mismatched with `contentType`, is a protocol violation.
- **`R-EXCH-4` (SSE sequencing, credits, and cumulative byte budget):**
  - `exchange.sse.seq` **MUST** start at `0` and increment by exactly `1` per frame.
  - Each `exchange.sse` consumes `1` credit from `initialCredits` + cumulative `exchange.pull.credits`. Emitting `exchange.sse` when `remainingCredits === 0` is a protocol violation.
  - Single `exchange.sse` line bytes (excluding `\n`) `<= maxSseEventBytes` (`262_144`).
  - Cumulative `exchange.sse` line bytes (excluding `\n`) for the exchange `<= maxExchangeResponseBytes` (`4_194_304`). Exceeding this budget breaks the channel with `protocol-violation`.
  - While `remainingCredits === 0`, the child pauses writing `exchange.sse` and pauses `idleDeadlineMs` until `exchange.pull` replenishes credits (or `exchange.cancel` arrives).
- **`R-EXCH-5` (Legal terminal `(status, stopReason)` pairings & `usage` invariants):**
  - `OmpGatewayTerminalOutcome`:
    - `status: "completed"` -> `stopReason` in `["end-turn", "tool-calls", "stop-sequence", "pause", "compaction"]`.
    - `status: "incomplete"` -> `stopReason` in `["max-output-tokens", "context-length", "pause", "compaction"]`.
    - `status: "cancelled"` -> `stopReason: "cancelled"`.
    - `status: "failed"` -> `stopReason: "error"`.
  - `OmpGatewayUsage` (optional; omit when upstream reported no usage, never fabricate zeroes):
    - Only `inputTokens`, `outputTokens`, `cachedInputTokens` (all `NonNegativeInt`). `reasoningTokens` and `cacheCreationTokens` are forbidden.
    - If `cachedInputTokens` is present, `inputTokens` **MUST** also be present and `cachedInputTokens <= inputTokens`.
  - **SSE stream-end mapping (`R-EXCH-8`):** The final Responses event (`response.completed`, `response.incomplete`, or `response.failed`) is sent as an `exchange.sse` frame and is followed by exactly one `exchange.end` whose `terminal` matches it (`completed` -> `completed`, `incomplete` -> `incomplete` with the mapped `stopReason`, `failed` -> `failed`/`error`). A failure that prevents a final Responses event is reported only as `exchange.error { phase: "streaming" }`, with no synthetic Responses `error` event.
- **`R-EXCH-6` (`exchange.error` phase consistency):**
  - Before `exchange.headers` arrives for `exchangeId`: `exchange.error.phase` **MUST** be `"pre-headers"`.
  - After `exchange.headers` arrives for `exchangeId`: `exchange.error.phase` **MUST** be `"streaming"`.
  - Any mismatch is a protocol violation.
- **`R-EXCH-7` (Late frames, bounded cancellation terminal & slot accounting, 5th exchange rejection, and post-terminal behavior):**
  - **Unknown `exchangeId`** (never started on this child generation): any child exchange frame is a **protocol violation**.
  - **Child-terminated `exchangeId`** (child already sent `exchange.json`, `exchange.end`, or `exchange.error`): any subsequent child exchange frame for that `exchangeId` is a **protocol violation**.
  - **Child obligation after `exchange.cancel`:** Upon receiving `exchange.cancel` for an active (non-terminated) `exchangeId`, the child **MUST** abort the upstream request and emit **exactly one terminal frame** (`exchange.error { phase: "pre-headers" | "streaming", code: "cancelled" }`, or its already-settled `exchange.json` / `exchange.end` if it finished first) within **`15_000` ms** of reading `exchange.cancel`, independent of any parent configuration (`R-DEADLINE-12`). The child holds that exchange's concurrency slot until that terminal frame is written.
  - **Parent-cancelled `exchangeId`, concurrency slot accounting, and fail-closed deadline:** Because pipes are full-duplex, after sending `exchange.cancel` before receiving a child terminal, the parent:
    1. Silently discards in-flight non-terminal frames for that `exchangeId` (after validating framing/schema, and without applying `exchange.error.account`) until the child emits a terminal frame (`exchange.json`, `exchange.end`, or `exchange.error`), after which any further frame for that `exchangeId` is a **protocol violation**;
    2. **Continues to count** that cancelled exchange toward `maxConcurrentExchanges` (`4`) (`activeExchanges.size + cancelledAwaitingTerminal.size`) and `activeExchangeCount` until that terminal frame arrives, failing excess `openExchange` calls locally with `exchange-limit-reached`; AND
    3. **Arms `cancelTerminalDeadlineMs` (`R-DEADLINE-12`)** per cancelled exchange; if the terminal frame does not arrive before that deadline expires, the parent **MUST** fail closed (`failProtocol()`), breaking the channel and terminating the child per `R-LIFE-1` / `R-LIFE-2` / `R-FRAME-9`. The slot and `busy` state are released **ONLY** by receiving the terminal frame or by that channel-break/child-termination path, never by forgetting the exchange.
  - **5th concurrent exchange received by child:** If the child nevertheless receives an `exchange.start` while `maxConcurrentExchanges` (`4`) exchanges are still unterminated, the child **MUST** immediately reject the excess exchange with `exchange.error { phase: "pre-headers", code: "rate-limited" }` (omitting `status` and `retryAfterSeconds`) without disturbing the 4 active exchanges.
  - **Child handling of late `exchange.pull` / `exchange.cancel`:** Child **MUST** ignore `exchange.pull` and `exchange.cancel` arriving for an `exchangeId` that has already terminated on the child side (while still validating framing, schema, and `childGeneration`).
  - Cancelling one `exchangeId` **MUST NOT** disturb other concurrent exchanges or control requests.
- **`R-EXCH-8` (Responses API exchange payload format & token-cap ownership):**
  - **`exchange.start.body`:** An **OpenAI Responses API (`POST /v1/responses`)** JSON request object routed inside the child through OMP's managed `/v1/responses` handler (resolving only `anthropic/claude-opus-5-5` against the bundled Anthropic Messages model and the managed Claude OAuth grant). In addition to `R-EXCH-2` (`model`, `store: false`, `stream`, UTF-8 byte cap), the child validates Responses fields through that handler, rejecting malformed/illegal request fields with `invalid-request` and unsupported input modalities/features (such as image inputs, hosted tools, `tool_choice: "required"` or named function choice, or non-leading `system`/`developer` items) with `unsupported-input`, and mapping explicit `parallel_tool_calls: false` with usable tools to Anthropic's `disable_parallel_tool_use: true`.
  - **`exchange.json.body`:** The OpenAI Responses API JSON response object produced by OMP's managed `/v1/responses` handler, unchanged in envelope shape (with `thinking` / `redactedThinking` blocks suppressed and credential reflection filtering applied, `JSON.stringify(body)` `<= maxExchangeResponseBytes`).
  - **`exchange.sse.{event, data}`:** Exactly **one** OpenAI Responses API SSE event per `exchange.sse` frame, where `event` (`SseEventName`) is the SSE `event:` name (for example `response.created`, `response.output_text.delta`, `response.completed`) and `data` (`JsonObject`) is that single event's JSON `data:` object from OMP's managed `/v1/responses` encoder, unchanged in shape (with `thinking` / `redactedThinking` items suppressed, contiguous zero-based output indices and sequence numbers, and credential reflection filtering applied). The final Responses event (`response.completed`, `response.incomplete`, or `response.failed`) is sent as an `exchange.sse` frame and is followed by exactly one `exchange.end` whose `terminal` matches it (`completed` -> `completed`, `incomplete` -> `incomplete` with the mapped `stopReason`, `failed` -> `failed`/`error`). A failure that prevents a final Responses event is reported only as `exchange.error { phase: "streaming" }`, with no synthetic Responses `error` event.
  - **Output-token ceiling (`16_384` tokens):** Neither the C1b pipe layer (`gatewayProtocol.ts` / `gatewayProcess.ts`) nor the C1a child enforces or clamps `body.max_output_tokens` to `16_384` on the wire today. Package **C2** (T3's Responses bridge, upstream of `openExchange`) owns the `16_384` output-token ceiling, clamping or defaulting `body.max_output_tokens <= 16_384` before calling `openExchange` and rejecting non-positive/non-integer values with `invalid-input`. The C1a child rejects non-positive/non-integer `body.max_output_tokens` with `invalid-request`, forwards valid positive integers unchanged without clamping to `16_384`, and surfaces any upstream 4xx limit rejection as `exchange.error { code: "upstream-rejected", status: 400..499 }`.
  - **Context-token cap (`200_000` tokens):** Enforced by **neither side** on the pipe. The `200_000`-token window is only advertised to Codex in T3/C2's local model catalog; neither the C1b pipe nor C1a runs a local tokenizer or rejects requests by token count. Wire input size is bounded only by `maxExchangeRequestBytes` (`4_194_304` UTF-8 bytes); any upstream context-length overflow is surfaced by the child as `exchange.error { code: "upstream-rejected", status: 400..499 }` (or `incomplete { stopReason: "context-length" }` if upstream truncates).

---

## 8. Graceful Drain & Runtime Maintenance Authorization (`R-DRAIN-*`, `R-STATUS-*`)

- **`R-DRAIN-1` (Canonical drain order, controls across drain, active exchange & sign-in termination, and no frames after `drain.ack`):**
  1. Parent stops admitting new exchanges (`draining`) and new control frames (`channel-closed`), starts the single `drainTimeoutMs` deadline (`R-DEADLINE-3`), and sends `drain { childGeneration, requestId, reason }`. After `drain`, the parent sends no new control frames and fails such calls locally with `channel-closed`.
  2. Child stops admitting new exchanges (answering any raced `exchange.start` with `exchange.error { phase: "pre-headers", code: "draining" }`), stops admitting sign-ins and background refresh sweeps, **aborts any active uncommitted sign-in flow (closing any bound callback listener and emitting `auth.failed { childGeneration, flowId, code: "cancelled", listenerClosed: true }` BEFORE `drain.ack`)**, **finishes or aborts every active exchange and emits a terminal frame (`exchange.error { phase, code: "draining" }`, `exchange.json`, or `exchange.end`) for each open `exchangeId`**, awaits any in-flight refresh persistence to finish, flushes and closes `auth.sqlite`, and releases `<profileDir>/profile.lock`. The child **MUST** reply to every control it read before `drain`, before writing `drain.ack`. A control read after `drain` **MUST** be answered before `drain.ack` if the child can, otherwise left unanswered (the parent fails it with `channel-closed`).
  3. Child writes and flushes `drain.ack { childGeneration, requestId, refreshPersisted, storeClosed, leaseReleased }\n` on `stdout`, and **MUST NOT write any further frame or trailing bytes on `stdout`** before closing `stdout` (clean EOF).
  4. **No frame after `drain.ack` (parent enforcement):** Any child frame received by the parent after a matched `drain.ack` (whether in the same `stdout` chunk or a later chunk) is a **protocol violation**: the parent **MUST** immediately fail the protocol (`failProtocol()`), **MUST NOT** dispatch or publish the post-ack frame, **MUST** fail `drain` with `drain-failed`, **MUST NOT** authorize replacement/activation, and **MUST** terminate the child.
  5. After receiving a valid `drain.ack` with all three claims `true` and zero active or cancelled-awaiting-terminal exchanges, parent closes child's `stdin` (clean EOF) and awaits clean `stdout` EOF and confirmed OS exit.
  6. Child exits with OS exit code `0` (either immediately after flushing `drain.ack` and closing `stdout`, or upon observing `stdin` EOF).
- **`R-DRAIN-2` (Strict authorization for replacement/activation):**
  - Replacement / runtime activation is authorized **IF AND ONLY IF**, all within the **one** `drainTimeoutMs` deadline:
    1. Valid `drain.ack` matched by `requestId` and `childGeneration`,
    2. `refreshPersisted === true`,
    3. `storeClosed === true`,
    4. `leaseReleased === true`,
    5. Zero active or cancelled-awaiting-terminal exchanges remain when `drain.ack` arrives (otherwise parent calls `failProtocol()` and fails drain with `drain-failed`),
    6. Clean `stdout` EOF with zero frames after `drain.ack`, zero trailing bytes, and no protocol violation, AND
    7. Confirmed OS process exit with `exitCode === 0`.
  - Any other outcome (`refreshPersisted: false`, `storeClosed: false`, `leaseReleased: false`, unterminated exchanges at `drain.ack`, any frame after `drain.ack`, trailing bytes, nonzero exit code, signal death, missing `drain.ack`, or deadline expiry) **MUST** fail drain, leave the installer/activation command **uncalled**, and keep managed admission fenced (`drain-deferred`) until the child's OS exit is confirmed and the active receipt is reconciled.
- **`R-STATUS-1` (Safe owner runtime status & receipt-bound precondition):**
  - `WsOmpRuntimeStatus` includes a deterministic, restart-safe `receiptIdentity` (64-hex SHA-256 of canonical `{ active, channelMajor, launcherPresent, previous }`, or raw invalid receipt digest when corrupt).
  - While `phase === "changing"`, `managedCapabilitySupported` **MUST** be `false`.
  - Maintenance preconditions (`install`, `update`, `rollback`, `deactivate`) bind to `expectedReceiptIdentity` and are checked **both** under the T3 owner/installation locks **and** inside the WS OMP launcher under `activation_lock(root)` (`--ws-expected-receipt`) immediately before any destructive switch.
  - Interrupted deactivation leaving either a dangling launcher (`launcherPresent: true` with missing receipt) or dangling receipt (`active !== null, previous === null`) remains retryable via owner `deactivate` (with `reason: "deactivation-incomplete"` when launcher-only).
- **`R-STATUS-2` (Host-only `deactivate` trust boundary — orchestrator decision):**
  - Invoking `<T3 home>/runtime/ws-omp/omp-bridge deactivate` (or the embedded Python script directly on the host) is an **operator primitive** under the same local-host trust model as `<T3 home>/runtime/ws-omp/omp-bridge rollback --legacy` until Package C4.
  - Only the T3 server's `ProviderMaintenanceRunner` knows whether an ordinary OMP provider instance references the launcher path (`shared-with-omp-instance`); direct host invocation enforces `update.lock`, `launch.lock`, `run-18.lock`/`run-19.lock`, `verify_native_idle(root)`, and `previous is None`, but cannot inspect T3's `settings.json` for ordinary instance references.

---

## 9. Rule-to-Test Enforcement Matrix & Child-Only Obligations

Both tables below are **kept equal to the fixture by the guard** (`packages/provider-omp/src/server/fixtures/gateway-protocol.json` `contractRules`) and verified on every test run by `verifies every contract rule maps to an existing enforcing test or child-only obligation` in `packages/provider-omp/src/server/gatewayProtocol.test.ts` (which reads this contract markdown file directly, asserts exact rule-ID set equality with `contractRules.allRules`, asserts exact §9.1 and §9.2 table equality including the §9.2 obligation text column, reads each named test file from disk, verifies the exact test exists, and asserts that the exact bracketed whole-rule tag `[R-...]` appears inside that test block).

### 9.1 Parent (T3) Enforcing Tests

| Rule ID         | Enforcing T3 Test File                                       | Enforcing Test Case                                                                                                                                                |
| --------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `R-DEADLINE-1`  | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `enforces startup and header deadlines, control timeout recovery, cumulative 4 MiB SSE budget, U+2028/U+2029 framing, and concurrent exchange slots across cancel` |
| `R-DEADLINE-2`  | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `enforces startup and header deadlines, control timeout recovery, cumulative 4 MiB SSE budget, U+2028/U+2029 framing, and concurrent exchange slots across cancel` |
| `R-DEADLINE-3`  | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `waits for an in-flight refresh save before drain acknowledgement and child exit, and reports drain timeout`                                                       |
| `R-DEADLINE-3`  | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `requires all three drain claims and exit code 0 within one combined deadline`                                                                                     |
| `R-DEADLINE-4`  | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `enforces startup and header deadlines, control timeout recovery, cumulative 4 MiB SSE budget, U+2028/U+2029 framing, and concurrent exchange slots across cancel` |
| `R-DEADLINE-5`  | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `pauses SSE idle deadline during intentional zero-credit backpressure and trips idle timeout when silent with open credits`                                        |
| `R-DEADLINE-7`  | `packages/provider-omp/src/server/gatewayProtocol.test.ts`   | `rejects oversized, non-UTF-8, BOM, raw CR, empty lines, duplicate keys, deep JSON, excess properties, and illegal combinations`                                   |
| `R-DEADLINE-10` | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `fails closed on one-sided pipe EOF or broken stdin, distinguishes pipe failure from OS exit, and recovers crashed-owner children by exact start identity`         |
| `R-DEADLINE-11` | `packages/provider-omp/src/server/gatewayProtocol.test.ts`   | `round-trips every shared parent, child, and safe owner runtime status fixture`                                                                                    |
| `R-DEADLINE-12` | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `enforces startup and header deadlines, control timeout recovery, cumulative 4 MiB SSE budget, U+2028/U+2029 framing, and concurrent exchange slots across cancel` |
| `R-FRAME-1`     | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `completes handshake, credit-governed SSE backpressure, concurrent cancellation, JSON, OAuth, and sign-out`                                                        |
| `R-FRAME-2`     | `packages/provider-omp/src/server/gatewayProtocol.test.ts`   | `rejects oversized, non-UTF-8, BOM, raw CR, empty lines, duplicate keys, deep JSON, excess properties, and illegal combinations`                                   |
| `R-FRAME-2`     | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `enforces positive and negative ordered protocol transcripts against the real launcher`                                                                            |
| `R-FRAME-2`     | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `enforces startup and header deadlines, control timeout recovery, cumulative 4 MiB SSE budget, U+2028/U+2029 framing, and concurrent exchange slots across cancel` |
| `R-FRAME-3`     | `packages/provider-omp/src/server/gatewayProtocol.test.ts`   | `rejects oversized, non-UTF-8, BOM, raw CR, empty lines, duplicate keys, deep JSON, excess properties, and illegal combinations`                                   |
| `R-FRAME-4`     | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `enforces positive and negative ordered protocol transcripts against the real launcher`                                                                            |
| `R-FRAME-4`     | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `requires all three drain claims and exit code 0 within one combined deadline`                                                                                     |
| `R-FRAME-5`     | `packages/provider-omp/src/server/gatewayProtocol.test.ts`   | `rejects oversized, non-UTF-8, BOM, raw CR, empty lines, duplicate keys, deep JSON, excess properties, and illegal combinations`                                   |
| `R-FRAME-5`     | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `rejects startup lease conflicts, provenance drift, oversized frames, credit overflow, and wrong child generations`                                                |
| `R-FRAME-6`     | `packages/provider-omp/src/server/gatewayProtocol.test.ts`   | `rejects oversized, non-UTF-8, BOM, raw CR, empty lines, duplicate keys, deep JSON, excess properties, and illegal combinations`                                   |
| `R-FRAME-6`     | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `enforces positive and negative ordered protocol transcripts against the real launcher`                                                                            |
| `R-FRAME-7`     | `packages/provider-omp/src/server/gatewayProtocol.test.ts`   | `rejects oversized, non-UTF-8, BOM, raw CR, empty lines, duplicate keys, deep JSON, excess properties, and illegal combinations`                                   |
| `R-FRAME-8`     | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `completes handshake, credit-governed SSE backpressure, concurrent cancellation, JSON, OAuth, and sign-out`                                                        |
| `R-FRAME-9`     | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `enforces positive and negative ordered protocol transcripts against the real launcher`                                                                            |
| `R-FRAME-9`     | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `rejects startup lease conflicts, provenance drift, oversized frames, credit overflow, and wrong child generations`                                                |
| `R-FRAME-10`    | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `bounds stalled stdin writes, slow account subscribers, auth queue limits, and exchange idle watchdogs`                                                            |
| `R-FRAME-10`    | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `enforces startup and header deadlines, control timeout recovery, cumulative 4 MiB SSE budget, U+2028/U+2029 framing, and concurrent exchange slots across cancel` |
| `R-LAUNCH-1`    | `packages/provider-omp/src/server/gatewayProtocol.test.ts`   | `round-trips every shared parent, child, and safe owner runtime status fixture`                                                                                    |
| `R-LAUNCH-1`    | `apps/server/src/gateway/OmpGatewaySignIn.test.ts`           | `serializes concurrent child startup and sign-in claims under owner lock and launches the verified binary directly`                                                |
| `R-LAUNCH-2`    | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `builds a strict allowlisted child environment and strips proxy, TLS, and credential overrides`                                                                    |
| `R-LAUNCH-3`    | `apps/server/src/gateway/OmpGatewaySignIn.test.ts`           | `fences sign-out and removal, enforces OS profile lease and cleanup error reporting, and requires the C3 state store seam`                                         |
| `R-LAUNCH-4`    | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `completes handshake, credit-governed SSE backpressure, concurrent cancellation, JSON, OAuth, and sign-out`                                                        |
| `R-LAUNCH-4`    | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `rejects startup lease conflicts, provenance drift, oversized frames, credit overflow, and wrong child generations`                                                |
| `R-LAUNCH-4`    | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `authenticates ready before publishing account state, enforces monotonic transitions, correlates auth/exchange updates, and preserves startup_error precedence`    |
| `R-LAUNCH-5`    | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `authenticates ready before publishing account state, enforces monotonic transitions, correlates auth/exchange updates, and preserves startup_error precedence`    |
| `R-LAUNCH-6`    | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `authenticates ready before publishing account state, enforces monotonic transitions, correlates auth/exchange updates, and preserves startup_error precedence`    |
| `R-LAUNCH-6`    | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `enforces startup and header deadlines, control timeout recovery, cumulative 4 MiB SSE budget, U+2028/U+2029 framing, and concurrent exchange slots across cancel` |
| `R-LIFE-1`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `fails closed on one-sided pipe EOF or broken stdin, distinguishes pipe failure from OS exit, and recovers crashed-owner children by exact start identity`         |
| `R-LIFE-2`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `fails closed on one-sided pipe EOF or broken stdin, distinguishes pipe failure from OS exit, and recovers crashed-owner children by exact start identity`         |
| `R-LIFE-3`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `fails closed on one-sided pipe EOF or broken stdin, distinguishes pipe failure from OS exit, and recovers crashed-owner children by exact start identity`         |
| `R-LIFE-3`      | `apps/server/src/gateway/OmpGatewaySignIn.test.ts`           | `recovers an orphaned child across owner restart by exact recorded start identity before replacement or local cleanup`                                             |
| `R-LIFE-4`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `fails closed on one-sided pipe EOF or broken stdin, distinguishes pipe failure from OS exit, and recovers crashed-owner children by exact start identity`         |
| `R-LIFE-4`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `treats failed or timed-out process observation as unknown and keeps the child identity record intact`                                                             |
| `R-LIFE-4`      | `apps/server/src/gateway/OmpGatewaySignIn.test.ts`           | `recovers an orphaned child across owner restart by exact recorded start identity before replacement or local cleanup`                                             |
| `R-ACCT-1`      | `packages/provider-omp/src/server/gatewayProtocol.test.ts`   | `rejects oversized, non-UTF-8, BOM, raw CR, empty lines, duplicate keys, deep JSON, excess properties, and illegal combinations`                                   |
| `R-ACCT-1`      | `packages/provider-omp/src/server/gatewayProtocol.test.ts`   | `enforces monotonic credentialGeneration and legal account state transitions`                                                                                      |
| `R-ACCT-2`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `authenticates ready before publishing account state, enforces monotonic transitions, correlates auth/exchange updates, and preserves startup_error precedence`    |
| `R-ACCT-2`      | `apps/server/src/gateway/OmpGatewaySignIn.test.ts`           | `reconciles owner account state and emits revocation when invalidation arrives between ready and subscription`                                                     |
| `R-ACCT-3`      | `packages/provider-omp/src/server/gatewayProtocol.test.ts`   | `enforces monotonic credentialGeneration and legal account state transitions`                                                                                      |
| `R-ACCT-3`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `authenticates ready before publishing account state, enforces monotonic transitions, correlates auth/exchange updates, and preserves startup_error precedence`    |
| `R-ACCT-4`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `authenticates ready before publishing account state, enforces monotonic transitions, correlates auth/exchange updates, and preserves startup_error precedence`    |
| `R-ACCT-4`      | `apps/server/src/gateway/OmpGatewaySignIn.test.ts`           | `runs manual-only OAuth with zero port reservation, enforces P3-1 input validation, keeps flow open on invalid input, and ignores late completions after cancel`   |
| `R-ACCT-5`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `authenticates ready before publishing account state, enforces monotonic transitions, correlates auth/exchange updates, and preserves startup_error precedence`    |
| `R-AUTH-1`      | `apps/server/src/gateway/OmpGatewaySignIn.test.ts`           | `serializes concurrent child startup and sign-in claims under owner lock and launches the verified binary directly`                                                |
| `R-AUTH-2`      | `packages/provider-omp/src/server/gatewayProtocol.test.ts`   | `rejects oversized, non-UTF-8, BOM, raw CR, empty lines, duplicate keys, deep JSON, excess properties, and illegal combinations`                                   |
| `R-AUTH-2`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `enforces listener mode invariants in both directions and delivers post-settlement auth.callback_closed events`                                                    |
| `R-AUTH-2`      | `apps/server/src/gateway/OmpGatewaySignIn.test.ts`           | `tracks port 54545 reservation across closure orderings, real bind conflicts, timeouts, manual-only quiescence, and listener mode checks`                          |
| `R-AUTH-3`      | `packages/provider-omp/src/server/gatewayProtocol.test.ts`   | `validates managed OAuth authorize URLs and enforces P3-1 manual callback parsing`                                                                                 |
| `R-AUTH-3`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `rejects startup lease conflicts, provenance drift, oversized frames, credit overflow, and wrong child generations`                                                |
| `R-AUTH-4`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `enforces listener mode invariants in both directions and delivers post-settlement auth.callback_closed events`                                                    |
| `R-AUTH-5`      | `packages/provider-omp/src/server/gatewayProtocol.test.ts`   | `rejects oversized, non-UTF-8, BOM, raw CR, empty lines, duplicate keys, deep JSON, excess properties, and illegal combinations`                                   |
| `R-AUTH-5`      | `packages/provider-omp/src/server/gatewayProtocol.test.ts`   | `validates managed OAuth authorize URLs and enforces P3-1 manual callback parsing`                                                                                 |
| `R-AUTH-5`      | `apps/server/src/gateway/OmpGatewaySignIn.test.ts`           | `runs manual-only OAuth with zero port reservation, enforces P3-1 input validation, keeps flow open on invalid input, and ignores late completions after cancel`   |
| `R-AUTH-6`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `enforces listener mode invariants in both directions and delivers post-settlement auth.callback_closed events`                                                    |
| `R-AUTH-6`      | `apps/server/src/gateway/OmpGatewaySignIn.test.ts`           | `runs manual-only OAuth with zero port reservation, enforces P3-1 input validation, keeps flow open on invalid input, and ignores late completions after cancel`   |
| `R-AUTH-7`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `enforces listener mode invariants in both directions and delivers post-settlement auth.callback_closed events`                                                    |
| `R-AUTH-7`      | `apps/server/src/gateway/OmpGatewaySignIn.test.ts`           | `tracks port 54545 reservation across closure orderings, real bind conflicts, timeouts, manual-only quiescence, and listener mode checks`                          |
| `R-AUTH-8`      | `apps/server/src/gateway/OmpGatewaySignIn.test.ts`           | `fences sign-out and removal, enforces OS profile lease and cleanup error reporting, and requires the C3 state store seam`                                         |
| `R-AUTH-8`      | `apps/server/src/gateway/OmpGatewaySignIn.test.ts`           | `fences in-flight child and sign-in starts across disable, sign-out, and removal at claim, hello, and auth.start barriers`                                         |
| `R-EXCH-1`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `enforces startup and header deadlines, control timeout recovery, cumulative 4 MiB SSE budget, U+2028/U+2029 framing, and concurrent exchange slots across cancel` |
| `R-EXCH-2`      | `packages/provider-omp/src/server/gatewayProtocol.test.ts`   | `rejects oversized, non-UTF-8, BOM, raw CR, empty lines, duplicate keys, deep JSON, excess properties, and illegal combinations`                                   |
| `R-EXCH-3`      | `packages/provider-omp/src/server/gatewayProtocol.test.ts`   | `rejects oversized, non-UTF-8, BOM, raw CR, empty lines, duplicate keys, deep JSON, excess properties, and illegal combinations`                                   |
| `R-EXCH-3`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `completes handshake, credit-governed SSE backpressure, concurrent cancellation, JSON, OAuth, and sign-out`                                                        |
| `R-EXCH-3`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `enforces positive and negative ordered protocol transcripts against the real launcher`                                                                            |
| `R-EXCH-4`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `completes handshake, credit-governed SSE backpressure, concurrent cancellation, JSON, OAuth, and sign-out`                                                        |
| `R-EXCH-4`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `rejects startup lease conflicts, provenance drift, oversized frames, credit overflow, and wrong child generations`                                                |
| `R-EXCH-4`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `pauses SSE idle deadline during intentional zero-credit backpressure and trips idle timeout when silent with open credits`                                        |
| `R-EXCH-4`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `enforces startup and header deadlines, control timeout recovery, cumulative 4 MiB SSE budget, U+2028/U+2029 framing, and concurrent exchange slots across cancel` |
| `R-EXCH-5`      | `packages/provider-omp/src/server/gatewayProtocol.test.ts`   | `rejects oversized, non-UTF-8, BOM, raw CR, empty lines, duplicate keys, deep JSON, excess properties, and illegal combinations`                                   |
| `R-EXCH-6`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `enforces positive and negative ordered protocol transcripts against the real launcher`                                                                            |
| `R-EXCH-7`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `completes handshake, credit-governed SSE backpressure, concurrent cancellation, JSON, OAuth, and sign-out`                                                        |
| `R-EXCH-7`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `enforces positive and negative ordered protocol transcripts against the real launcher`                                                                            |
| `R-EXCH-7`      | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `enforces startup and header deadlines, control timeout recovery, cumulative 4 MiB SSE budget, U+2028/U+2029 framing, and concurrent exchange slots across cancel` |
| `R-EXCH-8`      | `packages/provider-omp/src/server/gatewayProtocol.test.ts`   | `rejects oversized, non-UTF-8, BOM, raw CR, empty lines, duplicate keys, deep JSON, excess properties, and illegal combinations`                                   |
| `R-DRAIN-1`     | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `waits for an in-flight refresh save before drain acknowledgement and child exit, and reports drain timeout`                                                       |
| `R-DRAIN-1`     | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `requires all three drain claims and exit code 0 within one combined deadline`                                                                                     |
| `R-DRAIN-1`     | `apps/server/src/gateway/OmpGatewaySignIn.test.ts`           | `refuses activation and keeps fence closed on failed drain persistence, nonzero exit, or lost ack`                                                                 |
| `R-DRAIN-2`     | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `requires all three drain claims and exit code 0 within one combined deadline`                                                                                     |
| `R-DRAIN-2`     | `packages/provider-omp/src/server/gatewayProcess.test.ts`    | `enforces startup and header deadlines, control timeout recovery, cumulative 4 MiB SSE budget, U+2028/U+2029 framing, and concurrent exchange slots across cancel` |
| `R-DRAIN-2`     | `apps/server/src/gateway/OmpGatewaySignIn.test.ts`           | `refuses activation and keeps fence closed on failed drain persistence, nonzero exit, or lost ack`                                                                 |
| `R-DRAIN-2`     | `apps/server/src/gateway/OmpGatewaySignIn.test.ts`           | `cleans up interrupted child startup and restores maintenance fence on interrupted maintenance`                                                                    |
| `R-STATUS-1`    | `packages/provider-omp/src/server/wsMaintenance.test.ts`     | `inspects missing, incompatible, ready, rollback-eligible, and tampered WS OMP activation receipts`                                                                |
| `R-STATUS-1`    | `packages/provider-omp/src/server/wsMaintenance.test.ts`     | `derives safe runtime statuses matching shared fixtures, computes restart-safe receipt identity, and detects interrupted deactivation`                             |
| `R-STATUS-1`    | `apps/server/src/provider/providerMaintenanceRunner.test.ts` | `runs install, update, rollback, and deactivate with zero OMP instances, enforces revision/busy/deactivate guards, and shares the guard with ordinary OMP updates` |
| `R-STATUS-1`    | `apps/server/src/provider/providerMaintenanceRunner.test.ts` | `binds maintenance preconditions to receipt identity across restarts and allows retrying interrupted deactivation`                                                 |
| `R-STATUS-1`    | `scripts/test_ws_omp_runtime.py`                             | `test_deactivate_reverses_first_activation_and_refuses_when_previous_or_busy`                                                                                      |
| `R-STATUS-1`    | `scripts/test_ws_omp_runtime.py`                             | `test_expected_receipt_precondition_and_interrupted_deactivate_retry`                                                                                              |
| `R-STATUS-2`    | `apps/server/src/provider/providerMaintenanceRunner.test.ts` | `runs install, update, rollback, and deactivate with zero OMP instances, enforces revision/busy/deactivate guards, and shares the guard with ordinary OMP updates` |
| `R-STATUS-2`    | `scripts/test_ws_omp_runtime.py`                             | `test_deactivate_reverses_first_activation_and_refuses_when_previous_or_busy`                                                                                      |

### 9.2 Child (C1a) Obligations That T3 Cannot Test

The following rules (or child-side halves of two-sided rules) are the **child's obligation; T3 cannot test them** against scripted stand-ins without the compiled C1a binary and real vendor network. Package **C1a** MUST implement and self-test every row below.

| Rule ID         | T3 Test Status                  | Child (C1a) Obligation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `R-DEADLINE-4`  | Two-sided (child half untested) | Child enforces headerDeadlineMs (<= 30_000 ms) on upstream HTTP response headers, including at most one same-sign-in HTTP 401 refresh recovery and resend.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `R-DEADLINE-5`  | Two-sided (child half untested) | Child enforces idleDeadlineMs (<= 120_000 ms) between upstream payload/SSE progress frames while remainingCredits > 0 and pauses the timer while remainingCredits === 0.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `R-DEADLINE-6`  | Child-only (untested by T3)     | Child enforces authNetworkDeadlineMs (30_000 ms) on each OAuth token exchange and identity bootstrap HTTP call (T3 cannot test without real vendor HTTP).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `R-DEADLINE-7`  | Two-sided (child half untested) | Child enforces auth.start.timeoutMs (interactiveAuthDeadlineMs <= 300_000 ms), closes any bound callback listener on expiry, and emits auth.failed { code: "timed-out", listenerClosed }.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `R-DEADLINE-8`  | Child-only (untested by T3)     | Child autonomously stops work, closes callback listeners, releases profile.lock, and exits within parentLossExitDeadlineMs (5_000 ms) after stdin EOF, broken stdout, or flushing startup_error.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `R-DEADLINE-9`  | Child-only (untested by T3)     | Child declares parent-pipe loss and executes parent-loss shutdown if a blocked stdout write stalls for stdoutWriteDeadlineMs (15_000 ms).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `R-DEADLINE-12` | Two-sided (child half untested) | Child aborts the upstream request and writes the single terminal frame for a cancelled exchange within 15_000 ms of reading exchange.cancel, independent of any parent configuration.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `R-FRAME-1`     | Two-sided (child half untested) | Child writes protocol frames exclusively to stdout, keeps stderr free of protocol frames/secrets/tokens/raw upstream payloads, and opens no inference or broker listening sockets.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `R-FRAME-2`     | Two-sided (child half untested) | Child emits LF-only JSON lines (no empty lines, CR, CRLF, or BOM) and as reader rejects empty lines, raw CR/CRLF, and UTF-8 BOM in parent frames while preserving literal U+2028/U+2029 inside JSON strings as part of the same frame.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `R-FRAME-3`     | Two-sided (child half untested) | Child decodes incoming parent stdin lines as strict fatal UTF-8 (BOM preserved) and rejects any ill-formed UTF-8 byte sequence.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `R-FRAME-4`     | Two-sided (child half untested) | Child rejects any non-empty partial line remaining at parent stdin EOF without a terminating LF (0x0a) as a protocol violation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `R-FRAME-5`     | Two-sided (child half untested) | Child counts incoming parent line bytes incrementally before 0x0a and immediately fails closed without buffering additional bytes or calling JSON.parse once an unterminated line exceeds maxFrameBytes (4_259_840).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `R-FRAME-6`     | Two-sided (child half untested) | Child rejects non-object top-level JSON, duplicate JSON object keys at any depth (raw or Unicode-escaped), nesting depth > maxJsonDepth (64), and token count > maxJsonTokens (100_000) in parent frames.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `R-FRAME-7`     | Two-sided (child half untested) | Child rejects unknown types, excess/unknown properties, wrong field types, and parent lines exceeding per-kind byte limits (maxControlFrameBytes, maxExchangeRequestBytes, maxFrameBytes).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `R-FRAME-8`     | Two-sided (child half untested) | Child serializes outbound stdout writes so frames never interleave bytes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `R-FRAME-9`     | Two-sided (child half untested) | Child fails closed on any invalid parent frame, stops admitting work, aborts active exchanges, closes callback listeners, releases profile.lock, closes stdout without partial trailing bytes, and exits non-zero.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `R-LAUNCH-1`    | Two-sided (child half untested) | Child implements the compiled executable verb `auth-gateway managed --protocol-version 1 --profile-dir <dir>`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `R-LAUNCH-2`    | Two-sided (child half untested) | Child pins vendor egress strictly to https://api.anthropic.com with redirect: "error" and maxRetries: 0, ignoring proxy, TLS, base URL, custom header, and vendor credential env overrides.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `R-LAUNCH-3`    | Two-sided (child half untested) | Child acquires exclusive non-blocking flock(2) on <profileDir>/profile.lock (O_CREAT \| O_RDWR \| O_NOFOLLOW, regular file, EUID, mode 0600) before opening auth.sqlite, emitting startup_error { code: "profile-lease-held" } and exiting non-zero if contended.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `R-LAUNCH-4`    | Two-sided (child half untested) | Child emits no frame on stdout before reading hello, replies with exact handshake fields in ready (or startup_error and exits non-zero), carries hello.childGeneration on every subsequent frame, and never emits a second ready or startup_error.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `R-LAUNCH-5`    | Two-sided (child half untested) | Child writes zero bytes to stdout and exits non-zero (recommended code 64) when --protocol-version is rejected at CLI parse time or hello.childGeneration cannot be parsed as a positive integer; emits startup_error when childGeneration is known.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `R-LIFE-1`      | Two-sided (child half untested) | Child exits autonomously within parentLossExitDeadlineMs (5_000 ms) upon observing parent stdin EOF or broken/stalled stdout.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `R-ACCT-3`      | Two-sided (child half untested) | Child durably persists credentialGeneration and lineageTag in <profileDir>/auth.sqlite across restarts, keeping them unchanged across transparent same-account access-token refresh and strictly incrementing on sign-in, sign-out, expiry, or invalidation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `R-ACCT-5`      | Two-sided (child half untested) | Child emits account.updated promptly in commit order on every committed change to its account snapshot (sign-in completion, invalidation, expiry, refresh that changes credentialGeneration or refresherActive, signed-in <-> transient-error transitions, and sign-out), strictly before any frame that depends on the new state (such as auth.completed, auth.sign_out_result, exchange.error, or status.result).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `R-AUTH-1`      | Two-sided (child half untested) | Child enforces at most one active sign-in flow at a time and rejects concurrent auth.start with auth.failed { code: "already-in-progress", listenerClosed: true }.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `R-AUTH-2`      | Two-sided (child half untested) | Child binds port 54545 strictly on loopback interfaces (127.0.0.1 / [::1]) without wildcard or random-port fallback in local-callback mode, replies auth.failed { code: "port-in-use", listenerClosed: true } on bind conflict, binds zero sockets in manual-only mode, and sets auth.authorize.expiresAt to UTC now + auth.start.timeoutMs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `R-AUTH-3`      | Two-sided (child half untested) | Child generates high-entropy PKCE S256 code_verifier and state and never emits code_verifier or secrets in authorizationUrl or stderr.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `R-AUTH-5`      | Two-sided (child half untested) | Child sends auth.manual_input_result immediately after local flow/state validation BEFORE performing network token exchange/bootstrap, and races loopback /callback against auth.manual_input through one atomic first-winner latch.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `R-AUTH-6`      | Two-sided (child half untested) | Child enforces an atomic cancel-vs-commit latch: if auth.cancel arrives before grant commit, abort without persisting and reply cancelled: true; if after grant commit, do NOT roll back the committed grant and reply auth.cancel_result { cancelled: false, listenerClosed }; for an unknown or already-settled flowId, reply cancelled: false with listenerClosed: true (or false only while a previously bound local-callback listener is still closing asynchronously).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `R-AUTH-7`      | Two-sided (child half untested) | Child emits auth.callback_closed once a bound port 54545 listener closes (before auth.completed when closed synchronously, or immediately upon asynchronous close after auth.completed / listenerClosed: false) and before accepting the next local-callback flow.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `R-AUTH-8`      | Two-sided (child half untested) | If a sign-in flow is active when auth.sign_out arrives, child aborts the uncommitted flow, closes any bound callback listener, emits auth.failed { code: "cancelled", listenerClosed: true } BEFORE account.updated and auth.sign_out_result, clears the stored grant in auth.sqlite, and emits account.updated followed by auth.sign_out_result { account: signed-out }. When the stored account is already signed-out, the child replies with its current snapshot unchanged (same credentialGeneration) and emits no account.updated.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `R-EXCH-2`      | Two-sided (child half untested) | Child validates exact model anthropic/claude-opus-5-5, store: false, and matching stream flag on exchange.start, rejecting mismatches with model-mismatch or invalid-request.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `R-EXCH-4`      | Two-sided (child half untested) | Child pauses SSE writes and idleDeadlineMs while remainingCredits === 0 until exchange.pull replenishes credits or exchange.cancel arrives.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `R-EXCH-5`      | Two-sided (child half untested) | Child suppresses thinking/reasoning blocks, omits usage when upstream reports none (never fabricating zeroes), forbids reasoningTokens/cacheCreationTokens, and runs credential reflection filtering returning reflection-blocked.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `R-EXCH-7`      | Two-sided (child half untested) | Child emits exactly one terminal frame (exchange.error { code: "cancelled" } or already-settled exchange.json/exchange.end) within 15_000 ms of reading exchange.cancel (independent of any parent configuration), holds the concurrency slot until that terminal frame is written, rejects a 5th concurrent exchange with exchange.error { phase: "pre-headers", code: "rate-limited" } without disturbing active exchanges, ignores late exchange.pull/exchange.cancel for terminated exchanges, and selects the normative OmpGatewayExchangeErrorCode for each failure condition.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `R-EXCH-8`      | Two-sided (child half untested) | Child routes exchange.start.body as an OpenAI Responses API (POST /v1/responses) request through OMP's managed /v1/responses handler (rejecting unsupported modalities/features with unsupported-input and malformed fields with invalid-request), returns the handler's Responses JSON object in exchange.json.body or exactly one Responses SSE event per exchange.sse frame (event + data object), sends the final Responses event (response.completed, response.incomplete, or response.failed) as an exchange.sse frame followed by exactly one exchange.end whose terminal matches it (and reports failures that prevent a final Responses event only as exchange.error { phase: "streaming" } with no synthetic Responses error event), does not clamp a valid positive integer max_output_tokens to 16_384 (C2 owns that ceiling upstream of the pipe), and does not tokenize or enforce a 200_000-token context cap locally (bounded by maxExchangeRequestBytes = 4 MiB; upstream context errors surface as upstream-rejected or incomplete/context-length). |
| `R-DRAIN-1`     | Two-sided (child half untested) | Child stops admitting new work on drain, replies to every control it read before drain before writing drain.ack (and answers any control read after drain before drain.ack if it can, otherwise leaving it unanswered), aborts any active uncommitted sign-in (closing any callback listener and emitting auth.failed { code: "cancelled", listenerClosed: true }), terminates every active exchange with a terminal frame before drain.ack, awaits in-flight refresh persistence, closes auth.sqlite, releases profile.lock, writes truthful drain.ack, emits zero further frames or trailing bytes, closes stdout cleanly, and exits with OS code 0.                                                                                                                                                                                                                                                                                                                                                                                                                |

---

## Appendix A. Complete Normative Enumerations & Frame Schemas

All objects below are strict JSON objects with **no excess properties permitted** (`onExcessProperty: "error"`). Optional fields are marked with `?` and **MUST** be omitted (never `undefined`) when absent; nullable fields are explicitly typed as `T | null`.

### A.1 Complete Enumerations

#### `OmpGatewayStartupErrorCode` (5 values)

| Code                             | Child Trigger                                                                                                   | Parent Error Mapping (`R-LAUNCH-6`) |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `"unsupported-protocol-version"` | `hello.protocolVersion` is not supported (and `hello.childGeneration` was parsed as `PositiveInt`).             | `incompatible-protocol`             |
| `"unsupported-profile-format"`   | `hello.profileFormatVersion` or on-disk profile schema version is not supported.                                | `incompatible-profile-format`       |
| `"profile-lease-held"`           | Non-blocking exclusive `flock(2)` on `<profileDir>/profile.lock` failed with `EAGAIN`/`EACCES`.                 | `profile-lease-held`                |
| `"profile-corrupt"`              | `<profileDir>/auth.sqlite` or `profile.lock` validation failed (corrupt database, invalid permissions/symlink). | `profile-corrupt`                   |
| `"startup-failed"`               | Any other fatal startup failure after parsing `hello.childGeneration`.                                          | `spawn-failed`                      |

#### `OmpGatewayAuthFailureCode` (10 values)

Used in `auth.failed.code` and `OmpGatewayAccountSnapshot.invalidatedReason`:

| Code                      | Normative Meaning / Child Trigger                                                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"port-in-use"`           | Loopback port `54545` could not be bound in `local-callback` mode (no random-port fallback).                                                      |
| `"cancelled"`             | Interactive sign-in flow was cancelled before grant commit via `auth.cancel`, `auth.sign_out`, or `drain`.                                        |
| `"timed-out"`             | Interactive sign-in exceeded `auth.start.timeoutMs` (`R-DEADLINE-7`).                                                                             |
| `"invalid-callback"`      | Callback request or pasted input failed P3-1 validation or missed required OAuth parameters.                                                      |
| `"state-mismatch"`        | Callback `state` did not match the flow's generated PKCE/OAuth `state`.                                                                           |
| `"denied"`                | User or authorization server denied the OAuth authorization request (e.g., `error=access_denied`).                                                |
| `"token-exchange-failed"` | Vendor OAuth token endpoint permanently rejected the authorization code or refresh token (`invalid_grant`, revoked grant).                        |
| `"network-error"`         | Transport, DNS, TLS, redirect, or `authNetworkDeadlineMs` (`30_000` ms) timeout error contacting the vendor OAuth or identity bootstrap endpoint. |
| `"already-in-progress"`   | `auth.start` arrived while another sign-in flow is already active in this child.                                                                  |
| `"profile-error"`         | Local profile SQLite or filesystem failure prevented reading or committing credentials.                                                           |

#### `OmpGatewayExchangeErrorCode` (19 values)

Used in `exchange.error.code`. Every child implementation **MUST** select the matching code below:

| Code                               | Allowed `phase`                  | `status` / `retryAfterSeconds` / `account`                                                                                                                                                                          | Normative Child Trigger                                                                                                                                                                                                                                                                                  |
| ---------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"signed-out"`                     | `"pre-headers"`                  | omit `status`; attach `account` if snapshot changed                                                                                                                                                                 | Profile currently has state `"signed-out"` (no stored grant).                                                                                                                                                                                                                                            |
| `"sign-in-expired"`                | `"pre-headers"` \| `"streaming"` | optional `status`; **MUST** emit `account.updated` first (`R-ACCT-5`) and attach updated `account` (`state: "expired"`, strictly incremented `credentialGeneration`)                                                | Stored grant reached expiry and cannot be refreshed.                                                                                                                                                                                                                                                     |
| `"sign-in-invalidated"`            | `"pre-headers"` \| `"streaming"` | optional `status` (e.g. `401`); **MUST** emit `account.updated` first (`R-ACCT-5`) and attach updated `account` (`state: "invalidated"`, non-null `invalidatedReason`, strictly incremented `credentialGeneration`) | Refresh token or grant was permanently rejected by vendor (e.g. HTTP 401 persisting after the single pre-header refresh retry, or permanent `invalid_grant`).                                                                                                                                            |
| `"credential-generation-mismatch"` | `"pre-headers"`                  | omit `status`; attach current `account` if changed                                                                                                                                                                  | `exchange.start.credentialGeneration` does not match the child's current stored `credentialGeneration`.                                                                                                                                                                                                  |
| `"lineage-mismatch"`               | `"pre-headers"`                  | omit `status`; attach current `account` if changed                                                                                                                                                                  | `exchange.start.lineageTag` does not match the child's current stored `lineageTag`.                                                                                                                                                                                                                      |
| `"transient-refresh-failed"`       | `"pre-headers"`                  | optional `status`; emit `account.updated` first (`R-ACCT-5`) if state changed and optionally attach `account` (`state: "transient-error"` at equal `credentialGeneration`)                                          | Pre-header access-token refresh failed transiently (network/5xx) without permanently invalidating the grant.                                                                                                                                                                                             |
| `"rate-limited"`                   | `"pre-headers"` \| `"streaming"` | upstream HTTP 429: include `status: 429` and `retryAfterSeconds` (`0..86_400`, omitted if absent/unparseable); local 5th-exchange overflow (`R-EXCH-7`): omit `status` and `retryAfterSeconds`                      | Upstream rate-limited the request (HTTP 429) OR child received an `exchange.start` exceeding `maxConcurrentExchanges` (`4`).                                                                                                                                                                             |
| `"entitlement-denied"`             | `"pre-headers"`                  | include `status` (`400..599`, typically `403`)                                                                                                                                                                      | Authenticated account is not entitled to `anthropic/claude-opus-5-5` (subscription tier / org policy denial).                                                                                                                                                                                            |
| `"model-mismatch"`                 | `"pre-headers"`                  | optional `status`                                                                                                                                                                                                   | `exchange.start.targetModel` or `body.model` is not `"anthropic/claude-opus-5-5"`, or upstream attested/returned a different model.                                                                                                                                                                      |
| `"invalid-request"`                | `"pre-headers"`                  | optional `status` (`400`/`422` if from upstream)                                                                                                                                                                    | `exchange.start.body` violates request invariants (`store !== false`, `body.stream !== stream`, invalid parameters) or upstream rejected request syntax.                                                                                                                                                 |
| `"unsupported-input"`              | `"pre-headers"`                  | omit `status`                                                                                                                                                                                                       | OpenAI Responses API `exchange.start.body` (`R-EXCH-8`) uses an input modality or feature unsupported by OMP's managed `/v1/responses` -> Anthropic Messages translation layer (e.g., images, hosted tools, `tool_choice: "required"` or named function choice, non-leading `system`/`developer` items). |
| `"upstream-rejected"`              | `"pre-headers"` \| `"streaming"` | include `status` (`400..499`) when HTTP status received                                                                                                                                                             | Vendor rejected the request with a non-auth, non-rate-limit, non-entitlement 4xx error (e.g. context length or content policy).                                                                                                                                                                          |
| `"upstream-unavailable"`           | `"pre-headers"` \| `"streaming"` | include `status` (`500..599`) when HTTP status received                                                                                                                                                             | Network/DNS/TLS/redirect-error failure or HTTP 5xx from `https://api.anthropic.com`.                                                                                                                                                                                                                     |
| `"invalid-upstream-response"`      | `"pre-headers"` \| `"streaming"` | optional `status`                                                                                                                                                                                                   | Upstream returned malformed JSON/SSE, unexpected content-type, or un-translatable payload.                                                                                                                                                                                                               |
| `"reflection-blocked"`             | `"pre-headers"` \| `"streaming"` | omit `status`                                                                                                                                                                                                       | Child's credential reflection filter detected a stored secret/token in decoded upstream text or tool-call arguments and aborted before emitting it.                                                                                                                                                      |
| `"header-timeout"`                 | `"pre-headers"`                  | omit `status`                                                                                                                                                                                                       | Upstream HTTP headers were not received within `exchange.start.headerDeadlineMs` (covering at most one pre-header 401 refresh retry).                                                                                                                                                                    |
| `"idle-timeout"`                   | `"streaming"`                    | omit `status`                                                                                                                                                                                                       | Upstream produced no payload/SSE progress for `exchange.start.idleDeadlineMs` while `remainingCredits > 0`.                                                                                                                                                                                              |
| `"cancelled"`                      | `"pre-headers"` \| `"streaming"` | omit `status`                                                                                                                                                                                                       | Child aborted the exchange in response to parent `exchange.cancel` (`R-EXCH-7`, `R-DEADLINE-12`).                                                                                                                                                                                                        |
| `"draining"`                       | `"pre-headers"` \| `"streaming"` | omit `status`                                                                                                                                                                                                       | Child rejected a new `exchange.start` during `drain`, or terminated an active exchange before emitting `drain.ack` (`R-DRAIN-1`).                                                                                                                                                                        |

#### `OmpGatewayDrainReason` (5 values)

`"maintenance" | "disable" | "remove" | "shutdown" | "runtime-replaced"`

#### `OmpGatewayCancelReason` (5 values)

`"client-disconnected" | "grant-revoked" | "attempt-failed" | "timeout" | "shutdown"`

#### `auth.manual_input_result.reason` (4 values)

`"flow-not-found" | "already-settled" | "invalid-code" | "state-mismatch"`

#### `OmpGatewayAccountSnapshot.state` (5 values)

`"signed-out" | "signed-in" | "expired" | "invalidated" | "transient-error"`

#### `WsOmpRuntimeStatus` & `WsOmpRuntimeDeactivateBlockedReason`

- `phase`: `"missing" | "ready" | "incompatible" | "changing" | "host-unsupported"`
- `deactivateBlockedReason`: `"not-installed" | "has-previous-receipt" | "shared-with-omp-instance" | "busy" | "host-unsupported" | null`
- `reason`: `"missing" | "deactivation-incomplete" | "incompatible-runtime" | "busy" | "changing" | "host-unsupported" | "receipt-invalid" | null`

---

### A.2 Shared Composite Objects

#### `OmpGatewayAccountSnapshot`

```ts
{
  credentialGeneration: NonNegativeInt; // >= 0 (signed-out) or >= 1 (all other states)
  state: "signed-out" | "signed-in" | "expired" | "invalidated" | "transient-error";
  accountLabel: AccountLabel | null; // null when signed-out
  lineageTag: SafeId | null; // null when signed-out; non-null otherwise
  authorizedAt: IsoTimestamp | null; // null when signed-out
  estimatedExpiresAt: IsoTimestamp | null; // null if authorizedAt is null; else >= authorizedAt
  invalidatedReason: OmpGatewayAuthFailureCode | null; // non-null iff state === "invalidated"
  refresherActive: boolean; // false when signed-out, expired, or invalidated
}
```

#### `OmpGatewayUsage`

```ts
{
  inputTokens?: NonNegativeInt;
  outputTokens?: NonNegativeInt;
  cachedInputTokens?: NonNegativeInt;         // if present, inputTokens MUST be present and cachedInputTokens <= inputTokens
}
```

(No `reasoningTokens` and no `cacheCreationTokens`; omit `usage` entirely when upstream reports no usage.)

#### `OmpGatewayTerminalOutcome` (4 discriminated union variants)

```ts
| { status: "completed";  stopReason: "end-turn" | "tool-calls" | "stop-sequence" | "pause" | "compaction"; usage?: OmpGatewayUsage }
| { status: "incomplete"; stopReason: "max-output-tokens" | "context-length" | "pause" | "compaction";      usage?: OmpGatewayUsage }
| { status: "cancelled";  stopReason: "cancelled";                                                          usage?: OmpGatewayUsage }
| { status: "failed";     stopReason: "error";                                                              usage?: OmpGatewayUsage }
```

---

### A.3 Complete Parent -> Child Frame Shapes (10 Frames)

1. **`hello`** (`<= maxControlFrameBytes`)
   ```ts
   {
     type: "hello";
     protocolVersion: 1;
     profileFormatVersion: 1;
     capability: "managed-responses-gateway-v1";
     childGeneration: PositiveInt;
     profileId: SafeId;
     allowedModel: "anthropic/claude-opus-5-5";
   }
   ```
2. **`status.get`** (`<= maxControlFrameBytes`)
   ```ts
   {
     type: "status.get";
     childGeneration: PositiveInt;
     requestId: SafeId;
   }
   ```
3. **`auth.start`** (`<= maxControlFrameBytes`)
   ```ts
   {
     type: "auth.start";
     childGeneration: PositiveInt;
     requestId: SafeId;
     flowId: SafeId;
     mode: "local-callback" | "manual-only";
     callbackPort?: 54545;            // REQUIRED (54545) when mode === "local-callback"; MUST be omitted when mode === "manual-only"
     timeoutMs: 1_000..300_000;       // integer
   }
   ```
4. **`auth.manual_input`** (`<= maxControlFrameBytes`)
   ```ts
   {
     type: "auth.manual_input";
     childGeneration: PositiveInt;
     requestId: SafeId;
     flowId: SafeId;
     code: OAuthCode;
     state: OAuthState | null;
   }
   ```
5. **`auth.cancel`** (`<= maxControlFrameBytes`)
   ```ts
   {
     type: "auth.cancel";
     childGeneration: PositiveInt;
     requestId: SafeId;
     flowId: SafeId;
   }
   ```
6. **`auth.sign_out`** (`<= maxControlFrameBytes`)
   ```ts
   {
     type: "auth.sign_out";
     childGeneration: PositiveInt;
     requestId: SafeId;
   }
   ```
7. **`exchange.start`** (line `<= maxFrameBytes`; `JSON.stringify(body)` `<= maxExchangeRequestBytes`)
   ```ts
   {
     type: "exchange.start";
     childGeneration: PositiveInt;
     exchangeId: SafeId;
     credentialGeneration: PositiveInt;
     lineageTag: SafeId;
     targetModel: "anthropic/claude-opus-5-5";
     stream: boolean;
     initialCredits: 1..256;          // integer
     headerDeadlineMs: 1_000..30_000; // integer
     idleDeadlineMs: 1_000..120_000;  // integer
     body: JsonObject;                // OpenAI Responses API POST /v1/responses request (R-EXCH-2, R-EXCH-8): model === "anthropic/claude-opus-5-5", store === false, stream === exchange.start.stream
   }
   ```
8. **`exchange.pull`** (`<= maxControlFrameBytes`)
   ```ts
   {
     type: "exchange.pull";
     childGeneration: PositiveInt;
     exchangeId: SafeId;
     credits: 1..256;                 // integer
   }
   ```
9. **`exchange.cancel`** (`<= maxControlFrameBytes`)
   ```ts
   {
     type: "exchange.cancel";
     childGeneration: PositiveInt;
     exchangeId: SafeId;
     reason: OmpGatewayCancelReason;
   }
   ```
10. **`drain`** (`<= maxControlFrameBytes`)
    ```ts
    {
      type: "drain";
      childGeneration: PositiveInt;
      requestId: SafeId;
      reason: OmpGatewayDrainReason;
    }
    ```

---

### A.4 Complete Child -> Parent Frame Shapes (18 Frames)

1. **`ready`** (`<= maxControlFrameBytes`)
   ```ts
   {
     type: "ready";
     protocolVersion: 1;
     profileFormatVersion: 1;
     capability: "managed-responses-gateway-v1";
     childGeneration: PositiveInt;
     profileId: SafeId;
     runtimeVersion: WsOmpVersion;
     ompCommit: GitCommitHex;
     t3Commit: GitCommitHex;
     allowedModels: ["anthropic/claude-opus-5-5"]; // exact 1-element tuple
     account: OmpGatewayAccountSnapshot;
   }
   ```
2. **`startup_error`** (`<= maxControlFrameBytes`)
   ```ts
   {
     type: "startup_error";
     childGeneration: PositiveInt;
     code: OmpGatewayStartupErrorCode;
   }
   ```
3. **`status.result`** (`<= maxControlFrameBytes`)
   ```ts
   {
     type: "status.result";
     childGeneration: PositiveInt;
     requestId: SafeId;
     account: OmpGatewayAccountSnapshot;
   }
   ```
4. **`account.updated`** (`<= maxControlFrameBytes`)
   ```ts
   {
     type: "account.updated";
     childGeneration: PositiveInt;
     account: OmpGatewayAccountSnapshot; // MUST be emitted on every account state change before dependent frames (R-ACCT-5)
   }
   ```
5. **`auth.authorize`** (`<= maxControlFrameBytes`)
   ```ts
   {
     type: "auth.authorize";
     childGeneration: PositiveInt;
     requestId: SafeId;
     flowId: SafeId;
     authorizationUrl: AuthorizeUrl; // validated by R-AUTH-3
     redirectUri: "http://localhost:54545/callback";
     listenerBound: boolean; // true iff mode === "local-callback"
     expiresAt: IsoTimestamp; // UTC now + auth.start.timeoutMs (R-AUTH-2, R-DEADLINE-7)
   }
   ```
6. **`auth.callback_closed`** (`<= maxControlFrameBytes`)
   ```ts
   {
     type: "auth.callback_closed";
     childGeneration: PositiveInt;
     flowId: SafeId;
     port: 54545;
   }
   ```
7. **`auth.verifying`** (`<= maxControlFrameBytes`)
   ```ts
   {
     type: "auth.verifying";
     childGeneration: PositiveInt;
     flowId: SafeId;
   }
   ```
8. **`auth.completed`** (`<= maxControlFrameBytes`)
   ```ts
   {
     type: "auth.completed";
     childGeneration: PositiveInt;
     flowId: SafeId;
     account: OmpGatewayAccountSnapshot; // state === "signed-in", gen > flow start gen; preceded by account.updated (R-ACCT-3, R-ACCT-5)
   }
   ```
9. **`auth.failed`** (`<= maxControlFrameBytes`)
   ```ts
   {
     type: "auth.failed";
     childGeneration: PositiveInt;
     flowId: SafeId;
     code: OmpGatewayAuthFailureCode;
     listenerClosed: boolean; // MUST be true in manual-only or before auth.authorize
   }
   ```
10. **`auth.manual_input_result`** (`<= maxControlFrameBytes`)
    ```ts
    {
      type: "auth.manual_input_result";
      childGeneration: PositiveInt;
      requestId: SafeId;
      flowId: SafeId;
      accepted: boolean;
      reason?: "flow-not-found" | "already-settled" | "invalid-code" | "state-mismatch"; // omitted iff accepted === true; required iff accepted === false
    }
    ```
11. **`auth.cancel_result`** (`<= maxControlFrameBytes`)
    ```ts
    {
      type: "auth.cancel_result";
      childGeneration: PositiveInt;
      requestId: SafeId;
      flowId: SafeId;
      cancelled: boolean; // false if grant already committed before cancel, or flowId unknown/already settled (R-AUTH-6)
      listenerClosed: boolean; // MUST be true in manual-only or before auth.authorize or for unknown flows
    }
    ```
12. **`auth.sign_out_result`** (`<= maxControlFrameBytes`)
    ```ts
    {
      type: "auth.sign_out_result";
      childGeneration: PositiveInt;
      requestId: SafeId;
      account: OmpGatewayAccountSnapshot; // state === "signed-out"; gen > prev.gen and preceded by account.updated when prev.state !== "signed-out"; unchanged snapshot and no account.updated when already signed-out (R-ACCT-5, R-AUTH-8)
    }
    ```
13. **`exchange.headers`** (`<= maxControlFrameBytes`)
    ```ts
    {
      type: "exchange.headers";
      childGeneration: PositiveInt;
      exchangeId: SafeId;
      status: 200;
      contentType: "application/json" | "text/event-stream";
      attestedModel: "anthropic/claude-opus-5-5";
      credentialGeneration: PositiveInt;
    }
    ```
14. **`exchange.json`** (line `<= maxFrameBytes`; `JSON.stringify(body)` `<= maxExchangeResponseBytes`)
    ```ts
    {
      type: "exchange.json";
      childGeneration: PositiveInt;
      exchangeId: SafeId;
      attestedModel: "anthropic/claude-opus-5-5";
      body: JsonObject; // OpenAI Responses API response object from OMP's /v1/responses handler (R-EXCH-8)
      terminal: OmpGatewayTerminalOutcome;
    }
    ```
15. **`exchange.sse`** (line `<= maxSseEventBytes`; cumulative lines per exchange `<= maxExchangeResponseBytes`)
    ```ts
    {
      type: "exchange.sse";
      childGeneration: PositiveInt;
      exchangeId: SafeId;
      seq: NonNegativeInt; // starts at 0, increments by 1
      event: SseEventName; // single Responses SSE event name (R-EXCH-8)
      data: JsonObject; // that single SSE event's JSON data object (R-EXCH-8)
    }
    ```
16. **`exchange.end`** (`<= maxControlFrameBytes`)
    ```ts
    {
      type: "exchange.end";
      childGeneration: PositiveInt;
      exchangeId: SafeId;
      attestedModel: "anthropic/claude-opus-5-5";
      terminal: OmpGatewayTerminalOutcome;
    }
    ```
17. **`exchange.error`** (`<= maxControlFrameBytes`)
    ```ts
    {
      type: "exchange.error";
      childGeneration: PositiveInt;
      exchangeId: SafeId;
      phase: "pre-headers" | "streaming";
      code: OmpGatewayExchangeErrorCode;
      status?: 400..599;                           // integer
      retryAfterSeconds?: 0..86_400;               // integer
      account?: OmpGatewayAccountSnapshot;
    }
    ```
18. **`drain.ack`** (`<= maxControlFrameBytes`; **MUST** be the final frame on `stdout`)
    ```ts
    {
      type: "drain.ack";
      childGeneration: PositiveInt;
      requestId: SafeId;
      refreshPersisted: boolean;
      storeClosed: boolean;
      leaseReleased: boolean;
    }
    ```

---

## Change List (v1.1 -> v1.2)

- **Added `R-DEADLINE-12` (`cancelTerminalDeadlineMs = 15_000` ms) and updated `R-EXCH-7` / `R-DRAIN-2` (P2-1):** Bounded the wait for the child's terminal frame after `exchange.cancel`. On expiry, the parent fails closed (`failProtocol()`), breaking the channel and terminating the child so cancelled slots and `busy` are released only via that fail-closed path. `R-DRAIN-2` also fails `drain` if `drain.ack` arrives while any active or cancelled-awaiting-terminal exchange remains.
- **Added `R-EXCH-8` and updated Appendix A (P2-2):** Defined `exchange.start.body` (OpenAI Responses `POST /v1/responses` request routed through OMP's `/v1/responses` handler), `exchange.json.body` (that handler's Responses response object), `exchange.sse.{event, data}` (exactly one SSE event per frame), and token-cap ownership (Package C2 enforces the `16_384` output-token ceiling upstream of the pipe; neither C1b nor C1a clamps `max_output_tokens` to `16_384` or enforces a `200_000`-token context cap locally on the wire).
- **Added `R-ACCT-5` and aligned `R-ACCT-3` (P2-3):** Required the child to emit `account.updated` promptly in commit order on every committed account state change (completion, invalidation, expiry, generation/refresher-changing refresh, `signed-in <-> transient-error`, sign-out) strictly before any frame that depends on the new state, and allowed `auth.completed` to carry the same newly-advanced snapshot just published by that preceding `account.updated`.
- **Updated `R-AUTH-6` (P2-4 & Q6):** Made the parent's action on `auth.cancel_result { cancelled: false }` normative — the owner sends `auth.sign_out` and reports the flow cancelled only when `auth.sign_out_result` confirms `signed-out`, otherwise reconciling and reporting the live `signed-in` truth (never `"cancelled"` over a live grant). Specified `auth.cancel_result` for unknown or already-settled `flowId`s.
- **Added §2.1 Control Request / Reply Pairing & Ordering (Q4), `R-AUTH-2` `expiresAt` rule (Q5), and active-sign-in behavior on `auth.sign_out` (`R-AUTH-8`) and `drain` (`R-DRAIN-1`) (Q7).**
- **Versioned contract in-repo & strengthened §9 rule guard (P3-1):** Committed this exact frozen contract at `packages/provider-omp/src/server/fixtures/gateway-pipe-contract.md`; `gatewayProtocol.test.ts` reads the contract markdown directly, asserts exact rule-ID set and §9 table parity, and matches whole bracketed `[R-...]` rule tags.
- **Strengthened `R-FRAME-1` / `R-FRAME-8` tests and removed weak §9.1 duplicates (P3-2):** Added continuous >256 KiB opaque `stderr` drain + decoy-frame ignore assertions (`R-FRAME-1`) and concurrent >`PIPE_BUF` (128 KiB) serialized write assertions (`R-FRAME-8`) in `gatewayProcess.test.ts`, and removed weak duplicate round-trip rows (`R-FRAME-8`, `R-ACCT-1`, `R-EXCH-2`, `R-EXCH-5`) from §9.1.
- **Tightened `R-ACCT-2` startup reconciliation test & local stale-credential refusal (P3-3):** Enforced immediate post-startup owner reconciliation before any other wait and added defense-in-depth local stale/non-signed-in refusal in `openExchange`.
- **Distinct `cleanup-pending` result in `R-AUTH-8` (P3-4):** Changed `signOutProfile` and `removeProfile` during an in-flight child start to return `cleanup-pending` (distinct from `busy`) after persisting `sign-out-pending-cleanup` / `remove-pending-cleanup` and fencing the start, documenting the retry contract in `R-AUTH-8`.
- **Typed recovery reason & full record path in `R-LIFE-4` (P3-5):** Carried `recoveryReason` (`corrupt-record`, `foreign-host`, `owner-alive`, `still-alive`, `identity-unavailable`, `unsupported-platform`) and full `recordPath` (`<stateDir>/model-gateway-private/claude-omp/<preset>/managed-child.pid.json`) through `ManagedGatewayChildRecoveryError` and `OmpGatewaySignInError` so Package C3 can guide recovery.

## Change List (v1.2 -> v1.3)

No wire frame shape, enumeration, or state transition changed from v1.2.

- **Clarified `R-DEADLINE-12` / `R-EXCH-7` and enforced the 15 s production floor (P3-1):** Stated that the child **MUST** write the terminal frame within `15_000` ms of reading `exchange.cancel`, independent of any parent configuration, and that a production parent **MUST NOT** configure `cancelTerminalDeadlineMs` below `15_000` ms (smaller values are for tests only); enforced the `15_000` ms floor where the option is read (`OmpGatewaySignIn.ts` and `gatewayProcess.ts`).
- **Defined controls across `drain` in `R-DRAIN-1` / §2.1 and guarded `sendControl` (P3-2):** Stated that the child **MUST** reply to every control it read before `drain` before writing `drain.ack`, answer any control read after `drain` before `drain.ack` if it can (otherwise leave it unanswered), and that after `drain` the parent sends no new control frames and fails such calls locally with `channel-closed` (`sendControl` now fails with `channel-closed` while draining for every type except `drain`).
- **Mapped Responses SSE stream end to pipe terminals in `R-EXCH-8` and `R-EXCH-5` (P3-3):** Stated that the final Responses event (`response.completed`, `response.incomplete`, or `response.failed`) is sent as an `exchange.sse` frame followed by exactly one `exchange.end` whose `terminal` matches it (`completed` -> `completed`, `incomplete` -> `incomplete` with the mapped `stopReason`, `failed` -> `failed`/`error`), while a failure preventing a final Responses event is reported only as `exchange.error { phase: "streaming" }` with no synthetic Responses `error` event.
- **Completed §9.2 and hardened the §9.2 guard (P3-4):** Added the missing child-side obligations to `contractRules.childOnly` and §9.2 (child as reader for `R-FRAME-2` through `R-FRAME-7`, child half of `R-LAUNCH-4`, and child half of `R-AUTH-7`), extended the `gatewayProtocol.test.ts` guard to compare the §9.2 status and text columns verbatim against the fixture (failing on obligation text drift), and replaced "generated" in §9 with "kept equal to the fixture by the guard".
- **Clarified idempotent `auth.sign_out` on an already `signed-out` account in `R-AUTH-8` (P3-5):** Stated that when the stored account is already `signed-out`, the child replies with its current snapshot unchanged (same `credentialGeneration`) and emits no `account.updated`.
- **Owner cancel-undo race guard (`R-AUTH-6`, P2-1, no contract shape change):** Guarded the unconfirmed fallback snapshot publication in `OmpGatewaySignIn.ts` (`settleCancelledAuthFlow`) under `stateLock` against `credentialGeneration < lastKnownCredentialGeneration` and active cleanup fences (`removing`, `remove-pending-cleanup`, `signing-out`, `sign-out-pending-cleanup`).
