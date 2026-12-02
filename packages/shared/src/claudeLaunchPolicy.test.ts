import {
  CommandId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { selectClaudeLaunchPolicy } from "./claudeLaunchPolicy.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const attachment = {
  providerSessionId: ProviderSessionId.make("claude-session"),
  providerThreadId: ProviderThreadId.make("claude-thread"),
  nativeThreadId: "native-claude",
  generation: "test-generation",
};
const runningSelection = {
  instanceId: ProviderInstanceId.make("claude"),
  model: "running-claude",
};
const requestedSelection = { ...runningSelection, model: "requested-claude" };
const revision = CommandId.make("previous-launch-policy");
const savedPolicy = { key: { source: "thread", revision }, threadRevision: revision } as const;
const resetPolicy = { key: { source: "baseline" } } as const;
const confirmed = {
  state: "confirmed",
  modelSelection: runningSelection,
  thresholdTokens: 100_000,
} as const;
const retained = { ...confirmed, state: "retained" } as const;
const unknown = { state: "retained", modelSelection: null, thresholdTokens: null } as const;

it.each([
  {
    name: "matching confirmation",
    saved: savedPolicy,
    selection: runningSelection,
    evidence: confirmed,
    current: true,
    expected: confirmed,
  },
  {
    name: "confirmed before reset",
    saved: resetPolicy,
    selection: runningSelection,
    evidence: confirmed,
    current: true,
    expected: retained,
  },
  {
    name: "known after reset",
    saved: resetPolicy,
    selection: requestedSelection,
    evidence: retained,
    current: true,
    expected: retained,
  },
  {
    name: "unknown after reset",
    saved: resetPolicy,
    selection: requestedSelection,
    evidence: unknown,
    current: true,
    expected: unknown,
  },
  {
    name: "stale evidence",
    saved: resetPolicy,
    selection: requestedSelection,
    evidence: retained,
    current: false,
    expected: null,
  },
])(
  "selects the live Claude threshold and model with $name",
  ({ saved, selection, evidence, current, expected }) => {
    expect(
      selectClaudeLaunchPolicy({
        providerThread: {
          id: attachment.providerThreadId,
          providerSessionId: attachment.providerSessionId,
          nativeThreadRef: { driver, nativeId: attachment.nativeThreadId, strength: "strong" },
          driver,
          status: "idle",
          contextPolicyBinding: {
            ...savedPolicy,
            attachment,
            basis: { modelSelection: runningSelection, windowTokens: 200_000 },
            result: { status: "applied", target: { mode: "threshold", atTokens: 100_000 } },
            claudeLaunch: evidence,
          },
        },
        thread: { modelSelection: selection },
        effectiveContextPolicy: saved,
        evidenceCurrent: current,
      }),
    ).toEqual({ launch: expected, thresholdTokens: expected?.thresholdTokens ?? null });
  },
);
