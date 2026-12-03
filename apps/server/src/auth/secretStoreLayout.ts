// @effect-diagnostics nodeBuiltinImport:off - Derive the home for state-only callers.
import * as NodePath from "node:path";

import { observeSecretStoreLayout } from "./secretStoreObserver.ts";
import { probeUntouchedSecretStore } from "./secretStoreQuickProbe.ts";
import type { RecoveryPhase, RecoveryRefusal } from "./secretStoreRecovery.ts";

export { probeStateDirectoryStatus, probeUntouchedSecretStore } from "./secretStoreQuickProbe.ts";

export {
  SECRET_STORE_PLAN_TRANSITION_DIR,
  SECRET_STORE_TRANSITION_DIR,
  SECRET_STORE_FENCE,
  V2_SECRETS_DIRNAME,
  type RetirementProof,
  type StableSecretStoreJournal,
  type PrepareSecretStoreJournal,
  type CommitSecretStoreJournal,
  type CleanupSecretStoreJournal,
  type SecretStoreJournal,
} from "./secretStoreJournal.ts";

export type SecretStoreLayoutStatus =
  | "legacy"
  | "v2"
  | "legacy_cleanup"
  | "v2_cleanup"
  | "restore_journal"
  | "layout_recovery"
  | "unsupported_layout"
  | "unsafe_layout";

export interface SecretStoreLayoutClassification {
  readonly status: SecretStoreLayoutStatus;
  readonly keyId?: string;
  readonly transitionPhase?: Exclude<RecoveryPhase, "absent" | "legacy" | "v2">;
  readonly reason?:
    | RecoveryRefusal
    | "unsafe_home"
    | "unsupported_filesystem"
    | "disk_io"
    | "disk_full";
}

export function classifySecretStoreLayout(
  stateDir: string,
  baseDir = NodePath.dirname(stateDir),
): SecretStoreLayoutClassification {
  const quick = probeUntouchedSecretStore(stateDir, baseDir);
  if (quick === "legacy" || quick === "absent") return { status: "legacy" };
  if (quick === "restore_journal") return { status: quick };
  return observeSecretStoreLayout({ stateDir, baseDir });
}
