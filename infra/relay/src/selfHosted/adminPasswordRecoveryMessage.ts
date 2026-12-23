import * as Schema from "effect/Schema";

import type { Failure } from "./AuthErrors.ts";
import { isDatabasePreflightError } from "./Database.ts";
import { VaultStateError } from "./VaultState.ts";

const isVaultStateError = Schema.is(VaultStateError);

export function adminPasswordRecoveryMessage(error: Failure): string {
  if (error._tag === "LocalAuthError") {
    if (error.code === "user_not_found") return "No WS Connect account matches that username.";
    if (error.code === "admin_required") {
      return "WS Connect password recovery requires an active administrator account.";
    }
  }
  if (
    error._tag === "LocalAuthSystemError" &&
    (isDatabasePreflightError(error.cause) || isVaultStateError(error.cause))
  ) {
    return error.cause.message;
  }
  return "WS Connect administrator password recovery failed.";
}
