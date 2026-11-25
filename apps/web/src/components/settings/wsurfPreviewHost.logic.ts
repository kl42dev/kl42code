import {
  isSecretReference,
  type SettingsSecretValue,
  type WsurfPreviewHostSettings,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";

import type { ScopedSettingsTarget } from "./scopedSettings";

export const WSURF_DEFAULT_SOCKET_PATH_PLACEHOLDER = "/tmp/wsurf-mcp-<uid>/host-bridge.sock";

// Matches the server's redaction marker; echoing it keeps the stored secret instead of replacing it.
const SECRET_REDACTED = "\u2022\u2022\u2022\u2022\u2022\u2022";

type WsurfPairingTokenStatus =
  | { readonly configured: false; readonly kind: "empty" }
  | { readonly configured: true; readonly kind: "literal" }
  | { readonly configured: true; readonly kind: "reference"; readonly provider: string };

export function wsurfPairingTokenStatus(value: SettingsSecretValue): WsurfPairingTokenStatus {
  if (isSecretReference(value)) {
    return { configured: true, kind: "reference", provider: value.provider };
  }
  return value.trim().length > 0
    ? { configured: true, kind: "literal" }
    : { configured: false, kind: "empty" };
}

/**
 * Only non-empty replacements commit; blank/whitespace input preserves a saved token,
 * and echoing the redaction marker is a no-op. Clearing uses the explicit Clear action.
 */
export function planWsurfPairingTokenCommit(
  draft: string,
): { readonly pairingToken: string } | null {
  const trimmed = draft.trim();
  if (trimmed === "" || trimmed === SECRET_REDACTED) return null;
  return { pairingToken: trimmed };
}

export function planWsurfSocketPathCommit(
  current: string,
  draft: string,
  mixed: boolean,
): { readonly socketPath: string } | null {
  const trimmed = draft.trim();
  if (!mixed && trimmed === current) return null;
  return { socketPath: trimmed };
}

/** Stable key for the exact set of destination environments so drafts never outlive a target change. */
export function wsurfTargetIdsKey(
  targets: readonly Pick<ScopedSettingsTarget, "environmentId">[],
): string {
  return JSON.stringify([...new Set(targets.map((target) => target.environmentId))].toSorted());
}

export function summarizeWsurfPreviewHostTargets(
  targets: readonly Pick<ScopedSettingsTarget, "settings">[],
  current: WsurfPreviewHostSettings,
) {
  const enabledMixed =
    targets.length > 1 &&
    targets.some((target) => target.settings.wsurfPreviewHost.enabled !== current.enabled);
  const socketPathMixed =
    targets.length > 1 &&
    targets.some((target) => target.settings.wsurfPreviewHost.socketPath !== current.socketPath);
  const accessMixed =
    targets.length > 1 &&
    targets.some((target) => target.settings.wsurfPreviewHost.access !== current.access);
  const pairingTokenMixed =
    targets.length > 1 &&
    targets.some(
      (target) =>
        !Equal.equals(target.settings.wsurfPreviewHost.pairingToken, current.pairingToken),
    );
  const anyTokenConfigured =
    targets.length > 0
      ? targets.some(
          (target) =>
            wsurfPairingTokenStatus(target.settings.wsurfPreviewHost.pairingToken).configured,
        )
      : wsurfPairingTokenStatus(current.pairingToken).configured;
  return {
    enabledMixed,
    socketPathMixed,
    accessMixed,
    pairingTokenMixed,
    anyTokenConfigured,
  };
}
