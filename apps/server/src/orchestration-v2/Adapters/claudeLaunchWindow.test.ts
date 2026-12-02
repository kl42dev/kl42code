import { CommandId, ProviderInstanceId, type ContextPolicyBinding } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  claudeLaunchBindingFields,
  claudeLaunchNeedsReopen,
  claudeLaunchRequestFingerprint,
  isClaudeLaunchProofValid,
  sameClaudeLaunchRequest,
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

describe("Claude launch-window decisions", () => {
  it.each([
    ["ordinary", undefined, "133000", false, false],
    ["unchanged and proved", "133000", "133000", true, false],
    ["unchanged and unproved", "133000", "133000", false, true],
    ["new target", "133000", "123000", true, true],
    ["no plan", "133000", undefined, true, true],
  ] as const)(
    "decides whether an idle query needs to reopen (%s)",
    (_, installed, desired, valid, reopen) => {
      expect(claudeLaunchNeedsReopen(installed, desired, valid)).toBe(reopen);
    },
  );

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
      expect(isClaudeLaunchProofValid(proof, selection, capacity, window)).toBe(valid);
    },
  );

  const request = {
    key,
    threadRevision: key.revision,
    launchWindow: "133000",
    selection: compiled,
    cwd: "/workspace",
    settings: { launch: { autoCompactEnabled: true }, autoCompactRestriction: undefined },
    route: { normalizedEndpoint: "https://api.anthropic.com", usesCloudBackendEnv: false },
    qualification: { cliVersion: "2.1.321", reserveTokens: 33_000, windows: new Set([200_000]) },
  };
  it.each([
    ["same values", {}, true],
    ["effort only", { selection: { ...compiled, effort: "low", queryIdentity: "new" } }, true],
    ["policy key", { key: { source: "baseline" as const } }, false],
    ["thread revision", { threadRevision: CommandId.make("reset") }, false],
    ["window", { launchWindow: "123000" }, false],
    ["model", { selection: { ...compiled, apiModelId: "other" } }, false],
    ["pinned alias", { selection: { ...compiled, pinnedAlias: "sonnet" } }, false],
    ["settings", { settings: { launch: { autoCompactEnabled: false } } }, false],
    [
      "restriction",
      { settings: { ...request.settings, autoCompactRestriction: "providerDisabled" } },
      false,
    ],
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
