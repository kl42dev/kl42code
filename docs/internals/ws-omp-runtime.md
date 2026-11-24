# WS OMP runtime ownership

Status: accepted for the private WS fork.

The WS OMP fork adds protocol capabilities that the public OMP package does not
provide. Updating that executable through upstream npm, Bun or `omp update` would
silently remove those capabilities. WS installations therefore use authenticated
assets from `klukacin/t3code-ws-releases`, independently of the T3 server binary.
The `omp/` gitlink pins build source from the private `klukacin/oh-my-pi-ws`
repository. T3's build overlays and launcher own the private update policy.

An existing OMP instance keeps its identity, environment, local configuration,
credentials and sessions. Only its binary path changes on initial adoption. The
installer verifies the archive and probes the executable with an isolated RPC
handshake before activating it. It sends no model prompt. Old version directories
remain available for running processes and explicit rollback.

Changing a provider's configured binary path closes its old instance scope. The
initial switch consequently claims the driver's runtime-change guard only when
it has no open sessions; the guard rejects new opens until the settings change
finishes. A busy instance defers adoption instead of stopping its agents. Later
updates keep the stable launcher path and atomically change its active version.

OMP 19 requires the form bridge. The bridge launcher keeps its own activation
and rollback receipts in the shared version store because a shipped T3 updater
can still rewrite the legacy launcher and its receipt. Before a major switch,
the launcher checks managed runtime lifetimes and native session and daemon
leases. A detached OMP 19 daemon can outlive the provider session. On Linux the
WS build reserves both lock types so an OMP 18 executable that bypasses the
launcher still contends for the same session lease.

The launcher preserves the user's runtime environment and intercepts updates.
The private build overlay also disables upstream checks and self-update inside
the compiled executable, including interactive and background entry points.
Publishing a source pin does not install a runtime: every release records the
T3 commit, OMP commit, build overlay, platform and artifact digests separately.

## Shared-root ownership, managed child drain, and first-install reversal

The `<baseDir>/runtime/ws-omp` root is shared between ordinary OMP provider
instances and the managed Claude gateway owner (`OmpGatewaySignIn`). Maintenance
on that root can run with zero ordinary OMP instances configured, while still
serializing through the same `ws-omp:<root>` command lock and shared-root
installation gate used by instance-level updates.

Before activating, rolling back, or deactivating the shared runtime, the server
fences new managed gateway work and checks for active Codex turns (including
tool-call gaps) or interactive OAuth sign-ins, rejecting immediately with a busy
state instead of interrupting live work. When the managed child is idle, the
owner drains it (waiting for in-flight refresh persistence, SQLite store close,
profile lease release, and process exit) before invoking the launcher. If the
child misses the drain deadline, activation is deferred and managed admission
remains fenced until the child exits and the active receipt is re-verified.

First-activation reversal uses `deactivate` under `update.lock`, `launch.lock`,
exclusive `run-18.lock`/`run-19.lock`, and native idle verification. It removes
the active receipt and launcher only when no previous receipt exists (preserving
the cached `versions/` directory and any private gateway profiles). When a
previous receipt exists, callers must use `rollback`; when an ordinary OMP
instance still targets the managed launcher, owner-level deactivation is
blocked until that instance no longer shares it.

Maintenance preconditions bind to a deterministic, restart-safe `receiptIdentity`
(SHA-256 of the canonical receipt state and launcher presence), checked under
T3's owner/installation locks and again inside the WS OMP launcher under
`activation_lock(root)` via `--ws-expected-receipt` so out-of-band receipt edits
or server restarts cannot silently target a different prior state. If a previous
deactivation was interrupted after removing the receipt but before unlinking the
launcher, owner inspection reports `deactivation-incomplete` with `canDeactivate`
still enabled so the caller can retry deactivation cleanly.

Invoking `<T3 home>/runtime/ws-omp/omp-bridge deactivate` directly on the host
remains an operator primitive under the same local-host trust model as
`omp-bridge rollback --legacy` until Package C4: direct host invocation enforces
the root locks, native idle checks, and `previous is None`, but only T3's
`ProviderMaintenanceRunner` knows whether an ordinary OMP provider instance
references the managed launcher path in `settings.json`.
