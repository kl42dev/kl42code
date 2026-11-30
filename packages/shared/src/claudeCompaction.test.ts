import {
  CommandId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  type ContextPolicyBinding,
  type ContextPolicySnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { suppressesClaudeLegacyIdleCompaction } from "./claudeCompaction.ts";

const claudeDriver = ProviderDriverKind.make("claudeAgent");
const omlxDriver = ProviderDriverKind.make("omlx");
const codexDriver = ProviderDriverKind.make("codex");
const claudeInstance = ProviderInstanceId.make("claudeAgent");
const otherInstance = ProviderInstanceId.make("claude_other");
const projectId = ProjectId.make("project-1");
const sessionId = ProviderSessionId.make("session-1");
const providerThreadId = ProviderThreadId.make("provider-thread-1");
const generation = "gen-live-1";
const modelSelection = { instanceId: claudeInstance, model: "claude-opus-4-6" };
const basis = { modelSelection, windowTokens: 200_000 };
const threadRevision = CommandId.make("cmd-1");
const threadKey = { source: "thread" as const, revision: threadRevision };
const projectKey = { source: "project" as const, projectId, revision: "proj-rev-1" };

function appliedBinding(overrides: Partial<ContextPolicyBinding> = {}): ContextPolicyBinding {
  return {
    key: threadKey,
    threadRevision,
    basis,
    attachment: {
      providerSessionId: sessionId,
      providerThreadId,
      nativeThreadId: "native-1",
      generation,
    },
    result: { status: "applied", target: { mode: "threshold", atTokens: 100_000 } },
    ...overrides,
  };
}

function providerThread(binding: ContextPolicyBinding | undefined = appliedBinding()) {
  return {
    id: providerThreadId,
    driver: claudeDriver,
    providerInstanceId: claudeInstance,
    providerSessionId: sessionId,
    nativeThreadRef: {
      driver: claudeDriver,
      nativeId: "native-1",
      strength: "strong" as const,
    },
    status: "idle" as const,
    ...(binding === undefined ? {} : { contextPolicyBinding: binding }),
  };
}

const thresholdDesired: Pick<ContextPolicySnapshot, "policy" | "key" | "threadRevision" | "basis"> =
  {
    key: threadKey,
    threadRevision,
    policy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
    basis,
  };

describe("suppressesClaudeLegacyIdleCompaction", () => {
  it("suppresses explicit and inherited Off for claudeAgent even without a binding, and excludes oMLX/other drivers", () => {
    for (const key of [threadKey, projectKey]) {
      expect(
        suppressesClaudeLegacyIdleCompaction({
          driver: claudeDriver,
          desired: { key, policy: { mode: "off" }, basis: { modelSelection } },
        }),
      ).toBe(true);
      expect(
        suppressesClaudeLegacyIdleCompaction({
          driver: omlxDriver,
          desired: { key, policy: { mode: "off" }, basis: { modelSelection } },
        }),
      ).toBe(false);
      expect(
        suppressesClaudeLegacyIdleCompaction({
          driver: codexDriver,
          desired: { key, policy: { mode: "off" }, basis: { modelSelection } },
        }),
      ).toBe(false);
    }
  });

  it("suppresses only for a verified live applied threshold matching driver, identity, revision, model, window, and resolved point", () => {
    const matched = {
      driver: claudeDriver,
      desired: thresholdDesired,
      providerThread: providerThread(),
      liveGeneration: generation,
    };
    expect(suppressesClaudeLegacyIdleCompaction(matched)).toBe(true);

    // Window-share threshold resolving to the same applied token target.
    expect(
      suppressesClaudeLegacyIdleCompaction({
        ...matched,
        desired: {
          ...thresholdDesired,
          policy: { mode: "threshold", at: { unit: "windowShare", basisPoints: 5000 } },
        },
      }),
    ).toBe(true);

    // Inherited project threshold with matching live binding.
    const { threadRevision: _ignoredRevision, ...projectBindingBase } = appliedBinding({
      key: projectKey,
    });
    expect(
      suppressesClaudeLegacyIdleCompaction({
        driver: claudeDriver,
        desired: {
          key: projectKey,
          policy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
          basis,
        },
        providerThread: providerThread(projectBindingBase),
        liveGeneration: generation,
      }),
    ).toBe(true);

    // Missing or mismatched live generation, driver, identity, revision, model, window, target, or status.
    const { liveGeneration: _omittedGeneration, ...withoutGeneration } = matched;
    expect(suppressesClaudeLegacyIdleCompaction(withoutGeneration)).toBe(false);
    expect(
      suppressesClaudeLegacyIdleCompaction({ ...matched, liveGeneration: "other-generation" }),
    ).toBe(false);
    expect(suppressesClaudeLegacyIdleCompaction({ ...matched, driver: omlxDriver })).toBe(false);
    expect(
      suppressesClaudeLegacyIdleCompaction({
        ...matched,
        providerThread: { ...matched.providerThread, providerInstanceId: otherInstance },
      }),
    ).toBe(false);
    expect(
      suppressesClaudeLegacyIdleCompaction({
        ...matched,
        providerThread: { ...matched.providerThread, status: "error" },
      }),
    ).toBe(false);
    expect(
      suppressesClaudeLegacyIdleCompaction({
        ...matched,
        providerThread: { ...matched.providerThread, status: "closed" },
      }),
    ).toBe(false);
    expect(
      suppressesClaudeLegacyIdleCompaction({
        ...matched,
        desired: { ...thresholdDesired, threadRevision: CommandId.make("cmd-2") },
      }),
    ).toBe(false);
    expect(
      suppressesClaudeLegacyIdleCompaction({
        ...matched,
        desired: {
          ...thresholdDesired,
          basis: { ...basis, windowTokens: 400_000 },
        },
      }),
    ).toBe(false);
    expect(
      suppressesClaudeLegacyIdleCompaction({
        ...matched,
        desired: {
          ...thresholdDesired,
          basis: { modelSelection },
        },
      }),
    ).toBe(false);
    expect(
      suppressesClaudeLegacyIdleCompaction({
        ...matched,
        desired: {
          ...thresholdDesired,
          basis: {
            ...basis,
            modelSelection: { instanceId: claudeInstance, model: "claude-sonnet-4-6" },
          },
        },
      }),
    ).toBe(false);
    expect(
      suppressesClaudeLegacyIdleCompaction({
        ...matched,
        desired: {
          ...thresholdDesired,
          policy: { mode: "threshold", at: { unit: "tokens", value: 120_000 } },
        },
      }),
    ).toBe(false);
    for (const result of [
      { status: "pending", reason: "safeSession" },
      { status: "parked", reason: "providerDisabled" },
      { status: "failed", reason: "bindingFailed" },
    ] satisfies ReadonlyArray<ContextPolicyBinding["result"]>) {
      expect(
        suppressesClaudeLegacyIdleCompaction({
          ...matched,
          providerThread: providerThread(
            appliedBinding({
              result,
              previousApplied: {
                key: threadKey,
                threadRevision,
                basis,
                target: { mode: "threshold", atTokens: 100_000 },
              },
            }),
          ),
        }),
      ).toBe(false);
    }
    expect(
      suppressesClaudeLegacyIdleCompaction({
        ...matched,
        desired: { ...thresholdDesired, policy: { mode: "providerDefaults" } },
      }),
    ).toBe(false);
    expect(
      suppressesClaudeLegacyIdleCompaction({
        ...matched,
        desired: { key: { source: "baseline" }, basis },
      }),
    ).toBe(false);
  });
});
