import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as RelayDb from "../db.ts";
import { wsVaultAuditEvents } from "../persistence/wsConnectVaultSchema.ts";

export class VaultAuditError extends Schema.TaggedError<VaultAuditError>()("VaultAuditError", {
  message: Schema.String,
}) {}

export function isOperatorLabel(label: string): boolean {
  const bytes = new TextEncoder().encode(label).byteLength;
  return bytes <= 64 && label.trim().length > 0 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(label);
}

export const appendInstallationEvent = Effect.fn("wsConnect.vaultAudit.appendInstallationEvent")(
  function* (
    event: { readonly operatorLabel: string } & (
      | { readonly action: "team_recover"; readonly teamId: string; readonly subjectUserId: string }
      | { readonly action: "recover_account"; readonly subjectUserId: string }
      | {
          readonly action: Exclude<
            typeof wsVaultAuditEvents.$inferInsert.action,
            "team_recover" | "recover_account"
          >;
        }
    ),
  ) {
    if (!isOperatorLabel(event.operatorLabel)) {
      return yield* new VaultAuditError({
        message:
          "Use a nonblank operator label of at most 64 UTF-8 bytes with printable characters.",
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
