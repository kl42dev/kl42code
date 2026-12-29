import { WS_CONNECT_PERSONAL_HOST_AUDIT_TARGET } from "@t3tools/contracts/wsConnectAudit";
import { eq } from "drizzle-orm";
import * as Effect from "effect/Effect";

import type { RelayDb } from "../db.ts";
import { wsPersonalHostEnrollments as enrollments } from "../persistence/wsPersonalHostSchema.ts";
import { appendAuditEvent, type AuditEvent } from "../selfHosted/AuditRecord.ts";

/** Frees a closed account's environments, which otherwise no other account could enroll again. */
export const disableOwnedHosts = Effect.fn("wsConnect.personalHosts.disableOwnedHosts")(function* (
  db: RelayDb["Service"],
  ownerAccountId: string,
  actor: AuditEvent["actor"],
) {
  const removed = yield* db
    .delete(enrollments)
    .where(eq(enrollments.ownerAccountId, ownerAccountId))
    .returning();
  for (const row of removed) {
    if (row.status !== "active") continue;
    yield* appendAuditEvent(db, {
      actor,
      action: "personal_host.disabled",
      targetType: WS_CONNECT_PERSONAL_HOST_AUDIT_TARGET,
      targetId: row.enrollmentId,
      details: {
        environmentId: row.environmentId,
        before: { revision: row.revision, status: row.status },
        after: { revision: row.revision + 1, status: "disabled" },
      },
    });
  }
});

export const revokeRestoredAccess = Effect.fn("wsConnect.personalHosts.revokeRestoredAccess")(
  function* (db: RelayDb["Service"]) {
    yield* db
      .update(enrollments)
      .set({ status: "disabled" })
      .where(eq(enrollments.status, "pending"));
  },
);
