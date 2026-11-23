import { and, asc, count, type SQL } from "drizzle-orm";
import * as Effect from "effect/Effect";

import type { RelayDb } from "../db.ts";
import { wsTeamHostGrants as grants } from "../persistence/wsTeamHostSchema.ts";

export const revokeTeamHostGrants = Effect.fn("wsConnect.teamHosts.revokeGrants")(function* (
  db: RelayDb["Service"],
  filter: SQL,
  teamFilter?: SQL,
) {
  const predicate = and(filter, teamFilter);
  // Overlapping enrollment, team and account revocations must lock grants in the same order.
  const locked = db
    .select({ grantId: grants.grantId })
    .from(grants)
    .where(predicate)
    .orderBy(asc(grants.enrollmentId), asc(grants.teamId), asc(grants.accountId))
    .for("update")
    .as("locked_grants");
  yield* db.select({ count: count() }).from(locked);

  const revoked = db
    .$with("revoked_grants")
    .as(db.delete(grants).where(predicate).returning({ grantId: grants.grantId }));
  const [result] = yield* db.with(revoked).select({ count: count() }).from(revoked);
  return result?.count ?? 0;
});
