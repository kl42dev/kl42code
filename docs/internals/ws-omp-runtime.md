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
