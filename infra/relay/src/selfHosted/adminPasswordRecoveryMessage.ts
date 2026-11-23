import type { Failure } from "./AuthErrors.ts";

export function adminPasswordRecoveryMessage(error: Failure): string {
  if (error._tag === "LocalAuthError") {
    if (error.code === "user_not_found") return "No WS Connect account matches that username.";
    if (error.code === "admin_required") {
      return "WS Connect password recovery requires an active administrator account.";
    }
  }
  return "WS Connect administrator password recovery failed.";
}
