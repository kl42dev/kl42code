import * as Effect from "effect/Effect";
import * as Random from "effect/Random";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { EnvironmentRegistry } from "./registry.ts";
import { retryDelayMs } from "./supervisor.ts";
import {
  TeamHostConnections,
  teamHostEntryTarget,
  teamHostRoutes,
  type TeamHostAccount,
  type TeamHostDirectory,
} from "./teamHostConnections.ts";
import { TeamHostPlatform } from "./teamHostPlatform.ts";

const RESTORE_RETRY_MAX_DELAY_MS = 60_000;

/**
 * An app that starts before its network keeps checking the saved Connect session for as long as a
 * shared environment waits for it. Without such an environment it makes no request.
 */
export const retryTeamHostRestore = Effect.fn("connection.retryTeamHostRestore")(function* () {
  const registry = yield* EnvironmentRegistry;
  const teamHosts = yield* TeamHostConnections;
  const { retryRestore } = yield* TeamHostPlatform;
  if (retryRestore === undefined) return;
  const hasShare = SubscriptionRef.changes(registry.entries).pipe(
    Stream.map((entries) =>
      [...entries.values()].some((entry) => entry.enabled && teamHostEntryTarget(entry) !== null),
    ),
  );
  const retry = Effect.gen(function* () {
    for (let failures = 0; ; failures++) {
      const delay = retryDelayMs(failures, yield* Random.next);
      yield* Effect.sleep(Math.min(RESTORE_RETRY_MAX_DELAY_MS, delay));
      yield* retryRestore;
    }
  });
  yield* teamHosts.account.pipe(
    Stream.zipLatestWith(hasShare, ({ status }, shared) => shared && status === "pending"),
    Stream.changes,
    Stream.switchMap((waits) => (waits ? Stream.fromEffectDrain(retry) : Stream.empty)),
    Stream.runDrain,
  );
});

/**
 * Keeps the environments that a team shares in step with the signed-in account. A saved entry
 * belongs to one account of one relay, and its cached data goes as soon as either is gone.
 */
export const watchTeamHostEntries = Effect.fn("connection.watchTeamHostEntries")(function* () {
  const registry = yield* EnvironmentRegistry;
  const teamHosts = yield* TeamHostConnections;
  const saved = SubscriptionRef.get(registry.entries).pipe(
    Effect.map((entries) =>
      [...entries.values()].flatMap((entry) => teamHostEntryTarget(entry) ?? []),
    ),
  );
  const isOwned = (
    target: { readonly relayOrigin: string; readonly accountId: string },
    owner: { readonly relayOrigin: string; readonly accountId: string },
  ) => target.relayOrigin === owner.relayOrigin && target.accountId === owner.accountId;

  const applyAccount = Effect.fnUntraced(function* (account: TeamHostAccount) {
    if (account.status === "pending") return;
    const targets = yield* saved;
    for (const target of targets) {
      const { environmentId } = target;
      if (account.status === "signed-in" && !isOwned(target, account)) {
        yield* registry.remove(environmentId);
        continue;
      }
      if (account.status === "signed-out") yield* registry.clearTeamHostData(environmentId);
      yield* registry.retryNow(environmentId);
    }
    if (account.status === "signed-in" && targets.some((target) => isOwned(target, account)))
      yield* teamHosts.list;
  });

  const applyDirectory = Effect.fnUntraced(function* (directory: TeamHostDirectory | null) {
    if (directory === null) return;
    for (const target of yield* saved) {
      if (!isOwned(target, directory)) continue;
      const current = directory.targets.filter(
        ({ environmentId }) => environmentId === target.environmentId,
      );
      const fromTeam = current.filter(({ teamId }) => teamId === target.teamId);
      // An ended share gives way to a current one of the same environment, first from the same team.
      const host =
        fromTeam.find(({ enrollmentId }) => enrollmentId === target.enrollmentId) ??
        (directory.confirmed ? (fromTeam[0] ?? current[0]) : undefined);
      // The next connection attempt says that the access ended.
      if (host === undefined) yield* registry.clearTeamHostData(target.environmentId);
      else {
        const routes = teamHostRoutes(directory, host);
        yield* registry.registerTeamHost(routes, { replaces: target });
      }
    }
  });

  const apply = <A, E>(changes: Stream.Stream<A>, run: (value: A) => Effect.Effect<void, E>) =>
    changes.pipe(
      Stream.runForEach((value) =>
        run(value).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not update the shared environments.", { error }),
          ),
        ),
      ),
    );
  yield* Effect.all(
    [apply(teamHosts.account, applyAccount), apply(teamHosts.directory, applyDirectory)],
    { concurrency: "unbounded", discard: true },
  );
});
