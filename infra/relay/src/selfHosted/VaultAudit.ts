import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as RelayDb from "../db.ts";
import { wsVaultAuditEvents } from "../persistence/wsConnectVaultSchema.ts";

export class VaultAuditError extends Schema.TaggedError<VaultAuditError>()("VaultAuditError", {
  message: Schema.String,
}) {}

export function isOperatorLabel(label: string): boolean {
  const bytes = new TextEncoder().encode(label).byteLength;
  return bytes <= 64 && label.trim().length > 0 && !/\p{Cc}/u.test(label);
}

export const appendInstallationEvent = Effect.fn("wsConnect.vaultAudit.appendInstallationEvent")(
  function* (event: {
    readonly action: typeof wsVaultAuditEvents.$inferInsert.action;
    readonly operatorLabel: string;
  }) {
    if (!isOperatorLabel(event.operatorLabel)) {
      return yield* new VaultAuditError({
        message:
          "Use a nonblank operator label of at most 64 UTF-8 bytes without control characters.",
      });
    }
    const db = yield* RelayDb.RelayDb;
    yield* db.insert(wsVaultAuditEvents).values({ ...event, visibility: "installation" });
  },
);

export const appendRecoveryFence = appendInstallationEvent({
  action: "recovery_fence",
  operatorLabel: "ws-connect-backup",
});
