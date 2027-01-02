# Event spine

The [event spine](../../apps/server/src/eventSpine/OrchestrationEventSpine.ts) turns orchestration
events into the few changes an outsider acts on, such as `thread.idle`. Its consumers must not miss
one over a restart, which the live event stream alone cannot promise.

- **The cursor and the deliveries commit together.** One transaction writes the derived events'
  deliveries and moves the cursor. Advancing the cursor first loses events on a crash; advancing it
  later repeats them. Network requests happen afterwards, from the delivery rows.
- **Event ids come from the change, not from the clock or the sequence.** A replay yields the same
  id, so inserts are idempotent here and receivers can drop repeats. Changing how a key is built
  sends one change twice.
- **A missing cursor starts at the end of the log.** On an update or a fresh copy, years of old
  threads must not announce themselves.
- **`thread.idle` is a claim about the whole thread.** It is checked against the projections when an
  event commits, so anything that can continue a thread by itself has to be part of that check. A
  continuation added elsewhere without it makes idle fire too early.
- **A copied database must stay quiet.** It holds real URLs. Development copies, and backups restored
  as a new environment, turn webhooks off and drop unsent deliveries.

- **Watches match in the same transaction.** A
  [watch](../../apps/server/src/threadPings/ThreadEventSubscriptionReactor.ts) turns a derived event
  into a [ping](../../apps/server/src/threadPings/ThreadPingService.ts) and a one-shot watch deletes
  itself there, so a replay cannot fire it twice and a crash cannot lose it. The wake is sent after
  the commit and is rebuilt from undelivered pings at startup.
- **A ping may start a turn, so a ping can loop.** Two threads that watch or answer each other would
  run forever. Watches skip the watcher itself, its lineage parents, threads it is already waiting on
  and, when lasting, runs that a ping started. Past that, the per-thread breaker in the ping service
  counts every server-started turn, including webhook tasks, and pauses them. Anything new that
  starts a turn without a person must ask `admitWake` first.
- **Pings are not in the thread shell.** Clients read open pings from one environment-wide
  subscription. Adding a count to the shell would re-send every shell on each ping.

The server never returns a stored URL, and returns a signing secret only when it makes one. The
address check runs on the resolved address at connect time, because a check on the name alone can be
passed by a name that resolves differently a moment later.
