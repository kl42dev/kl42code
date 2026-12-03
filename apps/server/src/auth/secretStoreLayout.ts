// @effect-diagnostics nodeBuiltinImport:off - Derive the home for state-only callers.
import * as NodePath from "node:path";

import { observeSecretStoreLayout } from "./secretStoreObserver.ts";
import { probeUntouchedSecretStore } from "./secretStoreQuickProbe.ts";
import type { RecoveryRefusal } from "./secretStoreRecovery.ts";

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
  readonly reason?: RecoveryRefusal;
  readonly recordTemp?: "owned";
}

export function classifySecretStoreLayout(stateDir: string): SecretStoreLayoutClassification {
  const quick = probeUntouchedSecretStore(stateDir);
  return quick === undefined
    ? observeSecretStoreLayout({ stateDir, baseDir: NodePath.dirname(stateDir) })
    : { status: quick === "absent" ? "legacy" : quick };
}
