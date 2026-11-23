import { sql } from "drizzle-orm";
import * as Effect from "effect/Effect";

import type * as RelayDb from "../db.ts";
import { relayRegistryAccounts } from "../persistence/schema.ts";

export const privateRegistryNamespace = (userId: string) => `ws-connect:private:${userId}`;
export const teamRegistryNamespace = (teamId: string) => `ws-connect:team:${teamId}`;

export const lockRegistryNamespaces = Effect.fn("relay.registry.lock_namespaces")(function* (
  db: RelayDb.RelayDb["Service"],
  namespaces: ReadonlyArray<string>,
) {
  // Account and membership locks precede namespace locks, which are ordered across transfers.
  for (const namespace of namespaces.toSorted()) {
    yield* db.$client`SELECT pg_advisory_xact_lock(hashtextextended(${`connect-registry:${namespace}`}, 0))`;
  }
});

export const reserveRegistryRevisions = (
  db: RelayDb.RelayDb["Service"],
  namespace: string,
  count = 1,
  floor = 0,
) =>
  db
    .insert(relayRegistryAccounts)
    .values({ userId: namespace, revisionClock: floor + count })
    .onConflictDoUpdate({
      target: relayRegistryAccounts.userId,
      set: {
        revisionClock: sql`greatest(${relayRegistryAccounts.revisionClock}, ${floor}) + ${count}`,
      },
    })
    .returning({ revision: relayRegistryAccounts.revisionClock })
    .pipe(Effect.map((rows) => rows[0]!.revision));
