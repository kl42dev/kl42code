import {
  resolveContextPolicy,
  type ContextPolicyBinding,
  type ContextPolicyCapability,
  type ContextPolicySnapshot,
  type ContextPolicyTarget,
  type ModelSelection,
  type ThreadContextPolicy,
} from "@t3tools/contracts";
import type { ProviderContextPolicyRoute } from "@t3tools/provider-core/server/snapshot";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Equal from "effect/Equal";

import type { CompiledClaudeModelSelection } from "../../claudeModelOptions.ts";
import { CLAUDE_FIRST_PARTY_ENDPOINT } from "../../provider/claudeEndpointNormalization.ts";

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

export const claudeThreadContextPolicyCapability = {
  mode: "native",
  thresholds: 1,
  canDisableRoutine: false,
  scope: "process",
  applies: "nextSession",
} as const satisfies ContextPolicyCapability;

export function claudeThreadContextPolicyCapabilityFor(
  qualification: Pick<
    ClaudeContextPolicyModelQualification,
    "reserveTokens" | "minLaunchWindowTokens" | "maxLaunchWindowTokens"
  >,
) {
  const minLaunchWindowTokens = qualification.minLaunchWindowTokens ?? 100_000;
  const maxLaunchWindowTokens = qualification.maxLaunchWindowTokens ?? 1_000_000;
  const reserveTokens = qualification.reserveTokens;
  return {
    ...claudeThreadContextPolicyCapability,
    limits: {
      minTokens: Math.max(1, minLaunchWindowTokens - reserveTokens),
      maxTokens: Math.max(1, maxLaunchWindowTokens - reserveTokens),
      windowReserveTokens: reserveTokens,
    },
  } as const satisfies ContextPolicyCapability;
}

export function resolveClaudeContextPolicy(input: {
  readonly policy: ContextPolicySnapshot["policy"];
  readonly capability: ContextPolicySnapshot["capability"];
  readonly windowTokens: number | undefined;
  readonly qualifiedWindows: ReadonlySet<number> | undefined;
}): ContextPolicySnapshot["resolution"] {
  const result = resolveContextPolicy({ ...input, sessionQualified: true });
  if (
    result.status === "ready" &&
    result.target.mode === "threshold" &&
    (input.windowTokens === undefined || input.qualifiedWindows?.has(input.windowTokens) !== true)
  ) {
    return { status: "parked", reason: "unsupportedThreshold" };
  }
  return result;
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
  };
  readonly route: ProviderContextPolicyRoute;
  readonly qualification: ClaudeContextPolicyModelQualification;
}

type ClaudeLaunchFingerprint = Omit<ClaudeLaunchRequest, "selection"> & {
  readonly selection: LaunchSelection;
};

type BindingResult = ContextPolicyBinding["result"];
type BindingIdentity = Omit<
  ContextPolicyBinding,
  "result" | "previousApplied" | "claudeLaunch" | "epoch"
>;

export interface RejectedClaudeLaunchRequest {
  readonly fingerprint: ClaudeLaunchFingerprint;
  readonly result: BindingResult;
}

export interface ClaudeContextPolicyPlan {
  readonly identity: BindingIdentity;
  readonly resolution: ContextPolicySnapshot["resolution"];
  readonly qualification?: ClaudeContextPolicyModelQualification;
  readonly launchWindow?: string;
  readonly observedApiProvider?: string;
  readonly verifiedEndpoint?: string;
  readonly fingerprint?: ClaudeLaunchFingerprint;
}

export interface ClaudeContextPolicyReadback {
  readonly model: string;
  readonly rawMaxTokens: number;
  readonly autoCompactThreshold?: number;
  readonly isAutoCompactEnabled: boolean;
  readonly cliVersion: string | undefined;
  readonly apiProvider?: string | undefined;
}

function isCustomContextPolicyPlan(plan: ClaudeContextPolicyPlan): boolean {
  return (
    plan.verifiedEndpoint !== undefined && plan.verifiedEndpoint !== CLAUDE_FIRST_PARTY_ENDPOINT
  );
}

export function claudePinnedContextPolicyEndpoint(
  plan: ClaudeContextPolicyPlan | undefined,
): string | undefined {
  return plan?.launchWindow !== undefined && isCustomContextPolicyPlan(plan)
    ? plan.verifiedEndpoint
    : undefined;
}

export function previousClaudeThreshold(binding: ContextPolicyBinding | undefined) {
  if (binding?.result.status === "applied") {
    const { result, attachment: _attachment, previousApplied: _previous, ...identity } = binding;
    return result.target.mode === "threshold" ? { ...identity, target: result.target } : undefined;
  }
  return binding?.previousApplied;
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

export function matchingClaudeLaunchRejection(
  plan: ClaudeContextPolicyPlan | undefined,
  rejected: RejectedClaudeLaunchRequest | undefined,
): RejectedClaudeLaunchRequest | undefined {
  return plan?.fingerprint !== undefined &&
    rejected !== undefined &&
    sameClaudeLaunchRequest(plan.fingerprint, rejected.fingerprint)
    ? rejected
    : undefined;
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

interface ClaudeLaunchFacts {
  readonly modelSelection: ModelSelection | null;
  readonly proof?: ClaudeLaunchProof;
  readonly checkedRequest?: ClaudeLaunchFingerprint;
}

type ClaudeLaunchTurnSource =
  | {
      readonly stage: "live";
      readonly apiModelId: string;
      readonly instanceId: ModelSelection["instanceId"];
      readonly previousSelection: ModelSelection | undefined;
      readonly observedWindow: { readonly model: string; readonly tokens: number } | undefined;
    }
  | {
      readonly stage: "turn";
      readonly windowTokens: number | undefined;
      readonly routingSelection: ModelSelection;
    };

export function deriveClaudeLaunchTurnContext(
  launch: Pick<ClaudeLaunchFacts, "modelSelection" | "proof">,
  source: ClaudeLaunchTurnSource,
) {
  const { modelSelection: acceptedSelection, proof } = launch;
  if (source.stage === "turn") {
    return {
      acceptedSelection,
      routingSelection: acceptedSelection ?? source.routingSelection,
      windowTokens: source.windowTokens,
    };
  }
  const { apiModelId, observedWindow } = source;
  const windowTokens =
    acceptedSelection === null
      ? undefined
      : observedWindow?.model === apiModelId
        ? observedWindow.tokens
        : proof?.applied.basis.windowTokens;
  return {
    acceptedSelection,
    // Routing still needs a model while the live selection is unknown.
    routingSelection: acceptedSelection ??
      source.previousSelection ?? { instanceId: source.instanceId, model: apiModelId },
    windowTokens,
  };
}

interface ClaudeLaunchQueryFacts {
  readonly selection: LaunchSelection;
  readonly claudeLaunch?: ClaudeLaunchFacts;
  readonly contextPolicyLaunchWindow?: string;
  readonly contextPolicyPinnedEndpoint?: string;
  readonly rejectedContextPolicyRequest?: RejectedClaudeLaunchRequest;
}

export function isClaudeLaunchProofValid(
  live: ClaudeLaunchQueryFacts,
  plan: ClaudeContextPolicyPlan | undefined,
  selection: LaunchSelection | null = live.selection,
): boolean {
  const proof = live.claudeLaunch?.proof;
  const checked = live.claudeLaunch?.checkedRequest;
  return (
    proof !== undefined &&
    checked !== undefined &&
    selection !== null &&
    plan?.qualification !== undefined &&
    checked.qualification.cliVersion === plan.qualification.cliVersion &&
    checked.route.normalizedEndpoint === plan.verifiedEndpoint &&
    claudePinnedContextPolicyEndpoint(plan) === live.contextPolicyPinnedEndpoint &&
    plan.identity.basis.windowTokens === proof.applied.basis.windowTokens &&
    live.contextPolicyLaunchWindow === proof.installedWindow &&
    sameClaudeLaunchSelection(proof.selection, selection)
  );
}

interface ClaudeLaunchProofExpectation {
  readonly apiModelId: string;
  readonly cliVersion: string | undefined;
  readonly windowTokens: number | undefined;
}

export function claudeLaunchProofExpectation(
  live: ClaudeLaunchQueryFacts,
): ClaudeLaunchProofExpectation | undefined {
  const launch = live.claudeLaunch;
  if (launch?.proof === undefined) return undefined;
  return {
    apiModelId: live.selection.apiModelId,
    cliVersion: launch.checkedRequest?.qualification.cliVersion,
    windowTokens: launch.proof.applied.basis.windowTokens,
  };
}

export function matchesClaudeRootModel(reported: string, apiModelId: string): boolean {
  if (reported === apiModelId) return true;
  const selectionHas1m = /\[1m\]$/i.test(apiModelId);
  const reportedHas1m = /\[1m\]$/i.test(reported);
  if (reportedHas1m && !selectionHas1m) return false;
  const base = apiModelId.replace(/\[1m\]$/i, "");
  const reportedBase = reported.replace(/\[1m\]$/i, "");
  return reportedBase === base || reportedBase.replace(/-\d{8}$/, "") === base;
}

export function contradictsClaudeLaunchProof(
  expected: ClaudeLaunchProofExpectation | undefined,
  observed: {
    readonly cliVersion?: string | undefined;
    readonly rootModels?: Iterable<string> | undefined;
    readonly windowTokens?: number | undefined;
  },
): boolean {
  if (expected === undefined) return false;
  if (observed.cliVersion !== undefined && observed.cliVersion !== expected.cliVersion) return true;
  for (const model of observed.rootModels ?? []) {
    if (!matchesClaudeRootModel(model, expected.apiModelId)) return true;
  }
  return observed.windowTokens !== undefined && observed.windowTokens !== expected.windowTokens;
}

const failedBinding = { status: "failed", reason: "bindingFailed" } as const;
const pendingSession = { status: "pending", reason: "safeSession" } as const;

export interface ClaudeLaunchWindowObservation {
  readonly windowTokens: number;
  readonly savedPolicy: ThreadContextPolicy | undefined;
}

export function claudeLaunchRevocation(
  binding: ContextPolicyBinding,
  launch: ClaudeLaunchFacts,
  observation: ClaudeLaunchWindowObservation | undefined,
): {
  readonly binding: ContextPolicyBinding;
  readonly rejectedRequest: RejectedClaudeLaunchRequest | undefined;
} {
  const checked = launch.checkedRequest;
  const qualification = checked?.qualification;
  const reportsBindingWindow =
    observation !== undefined &&
    launch.modelSelection !== null &&
    modelSelectionsEqual(launch.modelSelection, binding.basis.modelSelection);
  const resolution =
    reportsBindingWindow &&
    qualification !== undefined &&
    observation.savedPolicy?.mode === "threshold"
      ? resolveClaudeContextPolicy({
          policy: observation.savedPolicy,
          capability: claudeThreadContextPolicyCapabilityFor(qualification),
          windowTokens: observation.windowTokens,
          qualifiedWindows: qualification.windows,
        })
      : undefined;
  return {
    binding: {
      ...binding,
      ...(reportsBindingWindow
        ? { basis: { ...binding.basis, windowTokens: observation.windowTokens } }
        : {}),
      result:
        resolution?.status === "ready"
          ? pendingSession
          : (resolution ??
            (binding.result.status === "applied" && binding.result.target.mode === "threshold"
              ? failedBinding
              : binding.result)),
    },
    rejectedRequest:
      checked === undefined
        ? undefined
        : {
            fingerprint: checked,
            result: resolution?.status === "parked" ? resolution : failedBinding,
          },
  };
}

interface ClaudeConfirmationFacts extends ClaudeLaunchQueryFacts {
  readonly contextPolicyBinding?: ContextPolicyBinding;
  readonly observedApiProvider?: string | undefined;
  readonly claudeCodeVersion?: string | undefined;
  readonly lastTurn?: { readonly rootModels: ReadonlySet<string> } | null;
  readonly contextPolicyWindow?: { readonly model: string; readonly tokens: number };
}

type ConfirmationStep =
  | { readonly action: "finish"; readonly result: BindingResult }
  | { readonly action: "readBack"; readonly target: ContextPolicyTarget };

function claudeConfirmationStep(input: {
  readonly hasLaunch: boolean;
  readonly resolution: ClaudeContextPolicyPlan["resolution"];
  readonly launchMatchesLive: boolean;
  readonly deferReadback: boolean;
  readonly knownProof: boolean;
  readonly rejected: RejectedClaudeLaunchRequest | undefined;
}): ConfirmationStep {
  if (!input.hasLaunch && input.rejected !== undefined)
    return { action: "finish", result: input.rejected.result };
  if (input.resolution.status !== "ready") return { action: "finish", result: input.resolution };
  if (!input.launchMatchesLive) return { action: "finish", result: pendingSession };
  const { target } = input.resolution;
  if (target.mode === "defaults" || (input.hasLaunch && input.deferReadback && input.knownProof))
    return { action: "finish", result: { status: "applied", target } };
  if (input.hasLaunch && input.deferReadback)
    return { action: "finish", result: input.rejected?.result ?? pendingSession };
  return { action: "readBack", target };
}

export function prepareClaudeContextPolicyConfirmation(
  live: ClaudeConfirmationFacts,
  plan: ClaudeContextPolicyPlan,
  options?: { readonly deferReadback?: boolean; readonly acceptedSelection?: boolean },
) {
  const { resolution } = plan;
  const current = live.contextPolicyBinding;
  const hasLaunch = live.claudeLaunch !== undefined;
  const identity =
    hasLaunch && current !== undefined
      ? { ...plan.identity, attachment: current.attachment }
      : plan.identity;
  const previous = previousClaudeThreshold(current);
  const disabled =
    resolution.status === "parked" &&
    (resolution.reason === "providerDisabled" || resolution.reason === "managedRestriction");
  const previousApplied =
    !disabled &&
    previous !== undefined &&
    current !== undefined &&
    Equal.equals(current.attachment, identity.attachment) &&
    modelSelectionsEqual(previous.basis.modelSelection, identity.basis.modelSelection) &&
    (previous.basis.windowTokens === identity.basis.windowTokens ||
      (identity.basis.windowTokens === undefined &&
        resolution.status === "ready" &&
        resolution.target.mode === "defaults"))
      ? previous
      : undefined;
  const acceptedSelection = options?.acceptedSelection !== false;
  const launchMatchesLive = acceptedSelection && claudeContextPolicyPlanMatchesLaunch(plan, live);
  const knownProof = isClaudeLaunchProofValid(live, plan);
  const rejected = matchingClaudeLaunchRejection(plan, live.rejectedContextPolicyRequest);
  return {
    plan,
    identity,
    previousApplied,
    acceptedSelection,
    launchMatchesLive,
    knownProof,
    rejected,
    step: claudeConfirmationStep({
      hasLaunch,
      resolution,
      launchMatchesLive,
      deferReadback: options?.deferReadback === true,
      knownProof,
      rejected,
    }),
  };
}

type PreparedConfirmation = ReturnType<typeof prepareClaudeContextPolicyConfirmation>;

function claudeReadbackBindingResult(
  prepared: PreparedConfirmation,
  target: ContextPolicyTarget,
  live: ClaudeConfirmationFacts,
  readback: ClaudeContextPolicyReadback | undefined,
  checkApiProvider: boolean,
): BindingResult {
  const { plan, identity, knownProof } = prepared;
  if (readback === undefined) return knownProof ? { status: "applied", target } : failedBinding;
  if (
    checkApiProvider &&
    (isCustomContextPolicyPlan(plan)
      ? readback.apiProvider !== "firstParty"
      : readback.apiProvider !== undefined && readback.apiProvider !== "firstParty")
  ) {
    return { status: "parked", reason: "unsupportedThreshold" };
  }
  const apiModelId = live.selection.apiModelId;
  const cliVersion = plan.qualification?.cliVersion;
  if (
    readback.cliVersion !== cliVersion ||
    readback.model !== apiModelId ||
    (live.claudeLaunch !== undefined &&
      contradictsClaudeLaunchProof(
        { apiModelId, cliVersion, windowTokens: identity.basis.windowTokens },
        {
          cliVersion: live.claudeCodeVersion,
          rootModels: live.lastTurn?.rootModels,
          windowTokens:
            live.contextPolicyWindow?.model === apiModelId
              ? live.contextPolicyWindow.tokens
              : undefined,
        },
      ))
  )
    return failedBinding;
  if (readback.isAutoCompactEnabled === false)
    return { status: "parked", reason: "providerDisabled" };
  return readback.isAutoCompactEnabled === true &&
    target.mode === "threshold" &&
    readback.rawMaxTokens === Number(plan.launchWindow) &&
    readback.autoCompactThreshold === target.atTokens
    ? { status: "applied", target }
    : failedBinding;
}

export function claudeContextPolicyConfirmationOutcome(
  prepared: PreparedConfirmation,
  live: ClaudeConfirmationFacts,
  readback: ClaudeContextPolicyReadback | undefined,
  checkApiProvider: boolean,
) {
  const { step, plan, identity, previousApplied, launchMatchesLive, acceptedSelection, rejected } =
    prepared;
  const result =
    step.action === "finish"
      ? step.result
      : claudeReadbackBindingResult(prepared, step.target, live, readback, checkApiProvider);
  const launch = live.claudeLaunch;
  const observedApiProvider =
    (checkApiProvider ? readback?.apiProvider : undefined) ??
    live.observedApiProvider ??
    ((launch !== undefined || rejected === undefined) &&
    (!isCustomContextPolicyPlan(plan) || result.status !== "parked")
      ? plan.observedApiProvider
      : undefined);
  const binding: Omit<ContextPolicyBinding, "epoch"> = {
    ...identity,
    result,
    ...(launch === undefined &&
    previousApplied !== undefined &&
    result.status !== "applied" &&
    !launchMatchesLive
      ? { previousApplied }
      : {}),
  };
  if (launch === undefined) {
    return {
      binding,
      observedApiProvider,
      qualification: rejected === undefined ? plan.qualification : undefined,
    };
  }
  const windowTokens = identity.basis.windowTokens;
  if (step.action === "readBack" && plan.fingerprint !== undefined) {
    const proof =
      result.status === "applied" &&
      result.target.mode === "threshold" &&
      windowTokens !== undefined &&
      plan.launchWindow !== undefined &&
      launch.modelSelection !== null
        ? {
            installedWindow: plan.launchWindow,
            selection: live.selection,
            applied: {
              key: identity.key,
              ...(identity.threadRevision === undefined
                ? {}
                : { threadRevision: identity.threadRevision }),
              basis: { modelSelection: launch.modelSelection, windowTokens },
              target: result.target,
            },
          }
        : undefined;
    return {
      binding,
      observedApiProvider,
      launch: {
        proof,
        checkedRequest: plan.fingerprint,
        rejectedRequest:
          proof === undefined ? { fingerprint: plan.fingerprint, result } : undefined,
      },
    };
  }
  const proof =
    windowTokens !== undefined &&
    acceptedSelection &&
    windowTokens !== launch.proof?.applied.basis.windowTokens
      ? undefined
      : launch.proof;
  return {
    binding,
    observedApiProvider,
    launch: {
      proof,
      checkedRequest: launch.checkedRequest,
      rejectedRequest: live.rejectedContextPolicyRequest,
    },
  };
}

export function claudeContextPolicyPlanMatchesLaunch(
  plan: ClaudeContextPolicyPlan,
  live: ClaudeLaunchQueryFacts,
): boolean {
  return (
    plan.launchWindow === live.contextPolicyLaunchWindow &&
    claudePinnedContextPolicyEndpoint(plan) === live.contextPolicyPinnedEndpoint
  );
}

export type ClaudeLaunchReopenPhase =
  | { readonly stage: "initial"; readonly blocked: boolean }
  | { readonly stage: "reloaded"; readonly unchanged: boolean }
  | { readonly stage: "preparationFailed" }
  | { readonly stage: "ready"; readonly blocked: boolean; readonly alreadyClosing?: boolean };

type ClaudeLaunchReplacement =
  | { readonly action: "reopenWithWindow" }
  | { readonly action: "reopenOrdinary"; readonly rejectedRequest?: RejectedClaudeLaunchRequest };

export type ClaudeLaunchReopenDecision =
  | { readonly action: "reuse" }
  | { readonly action: "reuseHeld" }
  | {
      readonly action: "waitForClosing";
      readonly initiateClose: boolean;
      readonly replacement: ClaudeLaunchReplacement;
    }
  | ClaudeLaunchReplacement;

export function decideClaudeLaunchReopen(input: {
  readonly candidate: ClaudeLaunchQueryFacts | null;
  readonly plan: ClaudeContextPolicyPlan | undefined;
  readonly phase: ClaudeLaunchReopenPhase;
  readonly selection: LaunchSelection;
  readonly selectionReusable: boolean;
  readonly maintenancePrompt: boolean;
}): ClaudeLaunchReopenDecision {
  const { candidate, plan, phase } = input;
  const hasLaunch = candidate?.claudeLaunch !== undefined;
  const replacement: ClaudeLaunchReplacement =
    plan?.launchWindow === undefined
      ? { action: "reopenOrdinary" }
      : { action: "reopenWithWindow" };
  if (candidate === null) return replacement;
  if (
    phase.stage === "preparationFailed" ||
    ((phase.stage === "initial" || phase.stage === "ready") && phase.blocked)
  )
    return hasLaunch ? { action: "reuseHeld" } : { action: "reuse" };
  if (phase.stage === "ready") {
    if (!hasLaunch) return replacement;
    const rejectedRequest = matchingClaudeLaunchRejection(
      plan,
      candidate.rejectedContextPolicyRequest,
    );
    return {
      action: "waitForClosing",
      initiateClose: phase.alreadyClosing !== true,
      replacement:
        rejectedRequest === undefined ? replacement : { action: "reopenOrdinary", rejectedRequest },
    };
  }
  const needsReopen = hasLaunch
    ? !input.maintenancePrompt &&
      candidate.contextPolicyLaunchWindow !== undefined &&
      (candidate.contextPolicyLaunchWindow !== plan?.launchWindow ||
        !isClaudeLaunchProofValid(candidate, plan, input.selection))
    : plan !== undefined &&
      !claudeContextPolicyPlanMatchesLaunch(plan, candidate) &&
      (phase.stage !== "initial" ||
        matchingClaudeLaunchRejection(plan, candidate.rejectedContextPolicyRequest) === undefined);
  return input.selectionReusable && !needsReopen && (phase.stage !== "reloaded" || phase.unchanged)
    ? { action: "reuse" }
    : replacement;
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
