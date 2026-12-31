import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { EnvironmentRegistry } from "./registry.ts";
import {
  TeamHostConnections,
  teamHostEntryTarget,
  teamHostRoutes,
  type TeamHostAccount,
  type TeamHostDirectory,
} from "./teamHostConnections.ts";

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
      const host = directory.targets.find(
        (candidate) =>
          candidate.teamId === target.teamId &&
          candidate.enrollmentId === target.enrollmentId &&
          candidate.environmentId === target.environmentId,
      );
      // The next connection attempt says that the access ended.
      if (host === undefined) yield* registry.clearTeamHostData(target.environmentId);
      else yield* registry.registerTeamHost(teamHostRoutes(directory, host));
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
