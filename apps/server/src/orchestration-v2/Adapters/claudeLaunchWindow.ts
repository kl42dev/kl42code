import type { ContextPolicyBinding, ModelSelection } from "@t3tools/contracts";
import type { ProviderContextPolicyRoute } from "@t3tools/provider-core/server/snapshot";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Equal from "effect/Equal";

import type { CompiledClaudeModelSelection } from "../../claudeModelOptions.ts";

type LaunchSelection = Pick<
  CompiledClaudeModelSelection,
  "apiModelId" | "pinnedAlias" | "settings"
>;

export interface ClaudeContextPolicyModelQualification {
  readonly cliVersion: string;
  readonly reserveTokens: number;
  readonly minLaunchWindowTokens?: number;
  readonly maxLaunchWindowTokens?: number;
  readonly windows: ReadonlySet<number>;
}

interface ClaudeLaunchRequest {
  readonly key: ContextPolicyBinding["key"];
  readonly threadRevision?: ContextPolicyBinding["threadRevision"];
  readonly launchWindow: string;
  readonly selection: CompiledClaudeModelSelection;
  readonly cwd: string | null;
  readonly settings: {
    readonly launch: object | undefined;
    readonly defaultWindow?: string;
    readonly autoCompactRestriction?: "providerDisabled" | "managedRestriction" | undefined;
  };
  readonly route: ProviderContextPolicyRoute;
  readonly qualification: ClaudeContextPolicyModelQualification;
}

type ClaudeLaunchFingerprint = Omit<ClaudeLaunchRequest, "selection"> & {
  readonly selection: LaunchSelection;
};

export interface RejectedClaudeLaunchRequest {
  readonly fingerprint: ClaudeLaunchFingerprint;
  readonly result: ContextPolicyBinding["result"];
}

function launchSelection(selection: LaunchSelection): LaunchSelection {
  const { apiModelId, pinnedAlias, settings } = selection;
  return { apiModelId, pinnedAlias, settings };
}

export function sameClaudeLaunchSelection(left: LaunchSelection, right: LaunchSelection): boolean {
  return Equal.equals(launchSelection(left), launchSelection(right));
}

export function claudeLaunchRequestFingerprint(
  request: ClaudeLaunchRequest,
): ClaudeLaunchFingerprint {
  return { ...request, selection: launchSelection(request.selection) };
}

export function sameClaudeLaunchRequest(
  left: ClaudeLaunchFingerprint,
  right: ClaudeLaunchFingerprint | undefined,
): boolean {
  return Equal.equals(left, right);
}

export interface ClaudeLaunchProof {
  readonly selection: LaunchSelection;
  readonly installedWindow: string;
  readonly applied: NonNullable<ContextPolicyBinding["previousApplied"]> & {
    readonly basis: ContextPolicyBinding["basis"] & { readonly windowTokens: number };
    readonly target: Extract<
      NonNullable<ContextPolicyBinding["previousApplied"]>["target"],
      { readonly mode: "threshold" }
    >;
  };
}

export function isClaudeLaunchProofValid(
  proof: ClaudeLaunchProof | undefined,
  selection: LaunchSelection | null,
  windowTokens: number | undefined,
  installedWindow: string | undefined,
): boolean {
  return (
    proof !== undefined &&
    selection !== null &&
    windowTokens === proof.applied.basis.windowTokens &&
    installedWindow === proof.installedWindow &&
    sameClaudeLaunchSelection(proof.selection, selection)
  );
}

export function claudeLaunchNeedsReopen(
  installedWindow: string | undefined,
  desiredWindow: string | undefined,
  validProof: boolean,
): boolean {
  return installedWindow !== undefined && (desiredWindow !== installedWindow || !validProof);
}

export function claudeLaunchBindingFields(
  binding: Pick<ContextPolicyBinding, "basis" | "result">,
  modelSelection: ModelSelection | null,
  proof: ClaudeLaunchProof | undefined,
): Pick<ContextPolicyBinding, "previousApplied"> & {
  readonly claudeLaunch: NonNullable<ContextPolicyBinding["claudeLaunch"]>;
} {
  const { result } = binding;
  if (modelSelection !== null && proof !== undefined) {
    const thresholdTokens = proof.applied.target.atTokens;
    if (
      result.status === "applied" &&
      result.target.mode === "threshold" &&
      result.target.atTokens === thresholdTokens &&
      modelSelectionsEqual(binding.basis.modelSelection, modelSelection)
    ) {
      return { claudeLaunch: { state: "confirmed", modelSelection, thresholdTokens } };
    }
    return {
      claudeLaunch: { state: "retained", modelSelection, thresholdTokens },
      previousApplied: { ...proof.applied, basis: { ...proof.applied.basis, modelSelection } },
    };
  }
  return { claudeLaunch: { state: "retained", modelSelection, thresholdTokens: null } };
}
