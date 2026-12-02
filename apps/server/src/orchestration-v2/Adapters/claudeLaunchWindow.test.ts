import {
  CommandId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  type ContextPolicyBinding,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  claudeLaunchBindingFields,
  claudeContextPolicyConfirmationOutcome,
  claudeLaunchProofExpectation,
  claudeLaunchRequestFingerprint,
  claudeLaunchRevocation,
  contradictsClaudeLaunchProof,
  decideClaudeLaunchReopen,
  deriveClaudeLaunchTurnContext,
  isClaudeLaunchProofValid,
  prepareClaudeContextPolicyConfirmation,
  sameClaudeLaunchRequest,
  type ClaudeContextPolicyPlan,
  type ClaudeLaunchProof,
} from "./claudeLaunchWindow.ts";

const modelSelection = {
  instanceId: ProviderInstanceId.make("claude"),
  model: "claude-sonnet-4-6",
};
const compiled = {
  apiModelId: modelSelection.model,
  pinnedAlias: undefined,
  settings: { fastMode: false },
  effort: "high",
  promptEffort: undefined,
  queryIdentity: "sonnet-high",
};
const effortSelection = {
  ...modelSelection,
  options: [{ id: "effort", value: "low" }],
};
const basis = { modelSelection, windowTokens: 200_000 };
const key = { source: "thread", revision: CommandId.make("edit") } as const;
const target = { mode: "threshold", atTokens: 100_000 } as const;
const proof: ClaudeLaunchProof = {
  selection: compiled,
  applied: { key, basis: { ...basis, windowTokens: 200_000 }, target },
  installedWindow: "133000",
};
const failed = { status: "failed", reason: "bindingFailed" } as const;
const applied = { status: "applied", target } as const;
const pending = { status: "pending", reason: "safeSession" } as const;
const defaults = { status: "applied", target: { mode: "defaults" } } as const;
const parked = { status: "parked", reason: "unsupportedThreshold" } as const;
const identity = {
  key,
  basis,
  attachment: {
    providerSessionId: ProviderSessionId.make("session"),
    providerThreadId: ProviderThreadId.make("thread"),
    nativeThreadId: "native",
    generation: "generation",
  },
};
const request = {
  key,
  threadRevision: key.revision,
  launchWindow: "133000",
  selection: compiled,
  cwd: "/workspace",
  settings: { launch: { autoCompactEnabled: true } },
  route: { normalizedEndpoint: "https://api.anthropic.com", usesCloudBackendEnv: false },
  qualification: { cliVersion: "2.1.321", reserveTokens: 33_000, windows: new Set([200_000]) },
};
const fingerprint = claudeLaunchRequestFingerprint(request);
const rejectedRequest = { fingerprint, result: failed };
const plan = {
  identity,
  resolution: { status: "ready", target },
  qualification: request.qualification,
  launchWindow: request.launchWindow,
  verifiedEndpoint: request.route.normalizedEndpoint,
  fingerprint,
} as const satisfies ClaudeContextPolicyPlan;
const launch = { modelSelection, proof, checkedRequest: fingerprint };
const live = {
  selection: compiled,
  claudeLaunch: launch,
  contextPolicyLaunchWindow: plan.launchWindow,
  contextPolicyBinding: { ...identity, result: applied },
};
const readback = {
  model: compiled.apiModelId,
  cliVersion: request.qualification.cliVersion,
  rawMaxTokens: Number(plan.launchWindow),
  autoCompactThreshold: target.atTokens,
  isAutoCompactEnabled: true,
};
const liveTurn = {
  stage: "live",
  apiModelId: compiled.apiModelId,
  instanceId: modelSelection.instanceId,
  previousSelection: effortSelection,
  observedWindow: undefined,
} as const;

describe("Claude launch-window decisions", () => {
  it.each([
    [
      "matching live observation takes precedence over proof",
      launch,
      { ...liveTurn, observedWindow: { model: compiled.apiModelId, tokens: 400_000 } },
      {
        windowTokens: 400_000,
        acceptedSelection: modelSelection,
        routingSelection: modelSelection,
      },
    ],
    [
      "another model's observation leaves the accepted proof in place",
      launch,
      { ...liveTurn, observedWindow: { model: "other-model", tokens: 1_000_000 } },
      {
        windowTokens: 200_000,
        acceptedSelection: modelSelection,
        routingSelection: modelSelection,
      },
    ],
    [
      "an accepted selection can lack live window evidence",
      { modelSelection },
      liveTurn,
      {
        windowTokens: undefined,
        acceptedSelection: modelSelection,
        routingSelection: modelSelection,
      },
    ],
    [
      "an uncertain selection has a route through the last turn",
      { ...launch, modelSelection: null },
      { ...liveTurn, observedWindow: { model: compiled.apiModelId, tokens: 400_000 } },
      { windowTokens: undefined, acceptedSelection: null, routingSelection: effortSelection },
    ],
    [
      "an uncertain first turn uses the compiled model for routing",
      { modelSelection: null },
      { ...liveTurn, previousSelection: undefined, apiModelId: "compiled-model" },
      {
        windowTokens: undefined,
        acceptedSelection: null,
        routingSelection: { instanceId: modelSelection.instanceId, model: "compiled-model" },
      },
    ],
    [
      "streaming uses the recorded turn window and current accepted selection",
      launch,
      { stage: "turn", windowTokens: 400_000, routingSelection: effortSelection },
      {
        windowTokens: 400_000,
        acceptedSelection: modelSelection,
        routingSelection: modelSelection,
      },
    ],
    [
      "streaming leaves an uncertain model and window unknown",
      { modelSelection: null },
      { stage: "turn", windowTokens: undefined, routingSelection: effortSelection },
      { windowTokens: undefined, acceptedSelection: null, routingSelection: effortSelection },
    ],
  ] as const)("derives qualified turn context when %s", (_, facts, source, expected) => {
    expect(deriveClaudeLaunchTurnContext(facts, source)).toEqual(expected);
  });

  it.each([
    ["ordinary", null, plan, { stage: "initial", blocked: false }, "reopenWithWindow"],
    ["unchanged and proved", live, plan, { stage: "initial", blocked: false }, "reuse"],
    [
      "unchanged and unproved",
      { ...live, claudeLaunch: { modelSelection } },
      plan,
      { stage: "initial", blocked: false },
      "reopenWithWindow",
    ],
    [
      "new target",
      live,
      { ...plan, launchWindow: "123000" },
      { stage: "initial", blocked: false },
      "reopenWithWindow",
    ],
    ["no plan", live, undefined, { stage: "initial", blocked: false }, "reopenOrdinary"],
    ["held", live, undefined, { stage: "initial", blocked: true }, "reuseHeld"],
    ["failed preparation", live, plan, { stage: "preparationFailed" }, "reuseHeld"],
    ["matching reload", live, plan, { stage: "reloaded", unchanged: true }, "reuse"],
    ["ready to close", live, plan, { stage: "ready", blocked: false }, "waitForClosing"],
    ["late blocker", live, plan, { stage: "ready", blocked: true }, "reuseHeld"],
  ] as const)(
    "decides whether an idle query needs to reopen (%s)",
    (_, candidate, desired, phase, action) => {
      expect(
        decideClaudeLaunchReopen({
          candidate,
          plan: desired,
          phase,
          selection: compiled,
          selectionReusable: true,
          maintenancePrompt: false,
        }).action,
      ).toBe(action);
    },
  );

  it("carries a matching rejection into the ordinary replacement after close", () => {
    expect(
      decideClaudeLaunchReopen({
        candidate: { ...live, rejectedContextPolicyRequest: rejectedRequest },
        plan,
        phase: { stage: "ready", blocked: false },
        selection: compiled,
        selectionReusable: true,
        maintenancePrompt: false,
      }),
    ).toEqual({
      action: "waitForClosing",
      initiateClose: true,
      replacement: { action: "reopenOrdinary", rejectedRequest },
    });
  });

  it.each([
    ["unchanged", compiled, 200_000, "133000", true],
    [
      "effort only",
      { ...compiled, effort: "low", queryIdentity: "sonnet-low" },
      200_000,
      "133000",
      true,
    ],
    ["unknown selection", null, 200_000, "133000", false],
    ["another model", { ...compiled, apiModelId: "other" }, 200_000, "133000", false],
    ["unknown capacity", compiled, undefined, "133000", false],
    ["another capacity", compiled, 400_000, "133000", false],
    ["another launch window", compiled, 200_000, "123000", false],
    ["fast mode", { ...compiled, settings: { fastMode: true } }, 200_000, "133000", false],
    [
      "ultracode",
      { ...compiled, settings: { fastMode: false, ultracode: true } },
      200_000,
      "133000",
      false,
    ],
    ["alias pin", { ...compiled, pinnedAlias: "sonnet" }, 200_000, "133000", false],
  ] as const)(
    "restricts proof to the live selection and window (%s)",
    (_, selection, capacity, window, valid) => {
      const { windowTokens: _window, ...withoutWindow } = basis;
      const plannedBasis =
        capacity === undefined ? withoutWindow : { ...basis, windowTokens: capacity };
      expect(
        isClaudeLaunchProofValid(
          { ...live, contextPolicyLaunchWindow: window },
          { ...plan, identity: { ...identity, basis: plannedBasis } },
          selection,
        ),
      ).toBe(valid);
    },
  );

  it.each([
    ["CLI version", { ...plan, qualification: { ...plan.qualification, cliVersion: "2.1.322" } }],
    ["verified endpoint", { ...plan, verifiedEndpoint: "https://another.invalid" }],
  ] as const)("rejects a proof for a different %s", (_, otherPlan) => {
    expect(isClaudeLaunchProofValid(live, otherPlan)).toBe(false);
  });

  it("requires the verified custom endpoint to remain pinned on the query", () => {
    const endpoint = "https://custom.invalid";
    const checkedRequest = {
      ...fingerprint,
      route: { ...fingerprint.route, normalizedEndpoint: endpoint },
    };
    const custom = { ...live, claudeLaunch: { ...launch, checkedRequest } };
    const customPlan = { ...plan, verifiedEndpoint: endpoint };
    expect(isClaudeLaunchProofValid(custom, customPlan)).toBe(false);
    expect(
      isClaudeLaunchProofValid({ ...custom, contextPolicyPinnedEndpoint: endpoint }, customPlan),
    ).toBe(true);
  });

  it.each([
    ["same values", {}, true],
    ["effort only", { selection: { ...compiled, effort: "low", queryIdentity: "new" } }, true],
    ["policy key", { key: { source: "baseline" as const } }, false],
    ["thread revision", { threadRevision: CommandId.make("reset") }, false],
    ["window", { launchWindow: "123000" }, false],
    ["model", { selection: { ...compiled, apiModelId: "other" } }, false],
    ["pinned alias", { selection: { ...compiled, pinnedAlias: "sonnet" } }, false],
    ["settings", { settings: { launch: { autoCompactEnabled: false } } }, false],
    ["cwd", { cwd: "/another" }, false],
    [
      "route",
      { route: { ...request.route, normalizedEndpoint: "https://fixture.invalid" } },
      false,
    ],
    ["version", { qualification: { ...request.qualification, cliVersion: "2.1.322" } }, false],
    [
      "row capacity",
      { qualification: { ...request.qualification, windows: new Set([400_000]) } },
      false,
    ],
  ] as const)("scopes retry suppression to the rejected request (%s)", (_, change, same) => {
    expect(
      sameClaudeLaunchRequest(
        claudeLaunchRequestFingerprint(request),
        claudeLaunchRequestFingerprint({ ...request, ...change }),
      ),
    ).toBe(same);
  });

  it.each([
    ["no observation", {}, false],
    ["matching dated root", { rootModels: ["claude-sonnet-4-6-20261202"] }, false],
    ["different root", { rootModels: [compiled.apiModelId, "another-model"] }, true],
    ["different capacity", { windowTokens: 400_000 }, true],
    ["different version", { cliVersion: "2.1.322" }, true],
    ["matching evidence", { cliVersion: "2.1.321", windowTokens: 200_000 }, false],
  ] as const)("checks for a positive proof contradiction (%s)", (_, observation, contradicts) => {
    expect(contradictsClaudeLaunchProof(claudeLaunchProofExpectation(live), observation)).toBe(
      contradicts,
    );
  });

  const savedThreshold = { mode: "threshold", at: { unit: "tokens", value: 100_000 } } as const;
  it.each([
    ["no new window", applied, undefined, 200_000, failed, failed],
    [
      "unqualified window",
      applied,
      { windowTokens: 400_000, savedPolicy: savedThreshold },
      400_000,
      parked,
      parked,
    ],
    [
      "qualified window",
      applied,
      { windowTokens: 200_000, savedPolicy: savedThreshold },
      200_000,
      pending,
      failed,
    ],
    ["reset to defaults", defaults, undefined, 200_000, defaults, failed],
  ] as const)(
    "revokes proof while reporting the saved policy outcome (%s)",
    (_, result, observation, windowTokens, expected, rejectedResult) => {
      const revoked = claudeLaunchRevocation({ ...identity, result }, launch, observation);
      expect(revoked.binding.basis.windowTokens).toBe(windowTokens);
      expect(revoked.binding.result).toEqual(expected);
      expect(revoked.rejectedRequest).toEqual({ fingerprint, result: rejectedResult });
    },
  );

  it.each([
    ["proved held", live, { deferReadback: true }, undefined, "finish", applied, true],
    [
      "rejected held",
      { ...live, claudeLaunch: { modelSelection }, rejectedContextPolicyRequest: rejectedRequest },
      { deferReadback: true },
      undefined,
      "finish",
      failed,
      false,
    ],
    ["unaccepted pick", live, { acceptedSelection: false }, undefined, "finish", pending, true],
    ["read confirmed", live, undefined, readback, "readBack", applied, true],
    ["timeout with proof", live, undefined, undefined, "readBack", applied, true],
    [
      "timeout without proof",
      { ...live, claudeLaunch: { modelSelection } },
      undefined,
      undefined,
      "readBack",
      failed,
      false,
    ],
    [
      "different version",
      live,
      undefined,
      { ...readback, cliVersion: "2.1.322" },
      "readBack",
      failed,
      false,
    ],
    [
      "non-first-party read",
      live,
      undefined,
      { ...readback, apiProvider: "other" },
      "readBack",
      parked,
      false,
    ],
  ] as const)(
    "decides a confirmation outcome (%s)",
    (_, query, options, report, action, result, proved) => {
      const prepared = prepareClaudeContextPolicyConfirmation(query, plan, options);
      expect(prepared.step.action).toBe(action);
      const outcome = claudeContextPolicyConfirmationOutcome(prepared, query, report, true);
      expect(outcome.binding.result).toEqual(result);
      expect(outcome.launch?.proof !== undefined).toBe(proved);
      if (action === "readBack" && !proved) {
        expect(outcome.launch?.rejectedRequest).toEqual({ fingerprint, result });
      }
    },
  );

  it.each([
    ["confirmed", applied, modelSelection, proof, "confirmed", 100_000, undefined],
    [
      "retained known",
      { status: "pending", reason: "safeSession" },
      effortSelection,
      proof,
      "retained",
      100_000,
      target,
    ],
    ["retained unknown", failed, modelSelection, undefined, "retained", null, undefined],
    ["uncertain selection", failed, null, undefined, "retained", null, undefined],
  ] as const)(
    "publishes only what the live query proves (%s)",
    (_, result, accepted, liveProof, state, thresholdTokens, previousTarget) => {
      const binding = { result, basis } satisfies Pick<ContextPolicyBinding, "result" | "basis">;
      const fields = claudeLaunchBindingFields(binding, accepted, liveProof);
      expect(fields.claudeLaunch).toEqual({ state, modelSelection: accepted, thresholdTokens });
      expect(fields.previousApplied?.target).toEqual(previousTarget);
      if (previousTarget !== undefined) {
        expect(fields.previousApplied?.basis.modelSelection).toEqual(accepted);
      }
    },
  );
});
