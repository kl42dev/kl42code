import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ProjectId,
  type ServerSettings,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";

import type { SettingsTarget } from "./settings-environment-filter";
import {
  managedSettingReason,
  planMobileProjectContextPolicyPatch,
  planMobileScopedSettingsClear,
  planMobileScopedSettingsPatch,
  readMobileProjectContextPolicyState,
  resolveMobileSettingsTargets,
  uniformMobileSetting,
} from "./settings-scoped-server";

const firstId = "first" as EnvironmentId;
const secondId = "second" as EnvironmentId;
const firstProject = "first-project" as ProjectId;
const secondProject = "second-project" as ProjectId;

describe("mobile usage-limit settings across environments", () => {
  it.each(["autoResumeLimitedThreads", "snoozeLimitedThreads"] as const)(
    "shows %s as mixed and can enable it everywhere without changing other settings",
    (key) => {
      const targets = resolveMobileSettingsTargets(
        [
          environment(firstId, { ...DEFAULT_SERVER_SETTINGS, [key]: true }),
          environment(secondId, { ...DEFAULT_SERVER_SETTINGS, [key]: false }),
        ],
        null,
      );

      expect(uniformMobileSetting(targets, key)).toBeNull();
      const writes = planMobileScopedSettingsPatch(targets, false, { [key]: true });
      expect(writes).toEqual([
        { environmentId: firstId, patch: { [key]: true } },
        { environmentId: secondId, patch: { [key]: true } },
      ]);
      const updatedTargets = targets.map((target) => ({
        ...target,
        settings: {
          ...target.settings,
          [key]:
            writes.find((write) => write.environmentId === target.environment.environmentId)?.patch[
              key
            ] ?? target.settings[key],
        },
      }));
      expect(uniformMobileSetting(updatedTargets, key)).toBe(true);
      expect(uniformMobileSetting(targets.slice(0, 1), key)).toBe(true);
      expect(uniformMobileSetting(targets.slice(1), key)).toBe(false);
      expect(uniformMobileSetting([], key)).toBeNull();
    },
  );
});

function environment(environmentId: EnvironmentId, settings: ServerSettings): SettingsTarget {
  return {
    environmentId,
    serverConfig: {
      settings,
      environment: { capabilities: { projectSettingsOverrides: true } },
    },
  } as SettingsTarget;
}

describe("mobile project settings scope", () => {
  it("edits each checkout's own override without changing either environment default", () => {
    const firstSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      responseStreamingMode: "paragraph",
      projectSettingsOverrides: { [firstProject]: { defaultAutoPull: true } },
    };
    const secondSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      responseStreamingMode: "turn",
      projectSettingsOverrides: {},
    };
    const targets = resolveMobileSettingsTargets(
      [environment(firstId, firstSettings), environment(secondId, secondSettings)],
      [
        { environmentId: firstId, id: firstProject },
        { environmentId: secondId, id: secondProject },
      ],
    );

    const writes = planMobileScopedSettingsPatch(targets, true, {
      responseStreamingMode: "turn",
    });
    expect(writes).toEqual([
      {
        environmentId: firstId,
        patch: {
          projectSettingsOverrides: {
            [firstProject]: { defaultAutoPull: true, responseStreamingMode: "turn" },
          },
        },
      },
      {
        environmentId: secondId,
        patch: { projectSettingsOverrides: { [secondProject]: { responseStreamingMode: "turn" } } },
      },
    ]);
    expect(firstSettings.responseStreamingMode).toBe("paragraph");
    expect(secondSettings.responseStreamingMode).toBe("turn");
  });

  it("removes a project override when a picker sends null for a key that cannot store it", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [firstProject]: { defaultThreadEnvMode: "worktree", defaultAutoPull: true },
      },
    };
    const targets = resolveMobileSettingsTargets(
      [environment(firstId, settings)],
      [{ environmentId: firstId, id: firstProject }],
    );
    expect(planMobileScopedSettingsPatch(targets, true, { defaultThreadEnvMode: null })).toEqual([
      {
        environmentId: firstId,
        patch: { projectSettingsOverrides: { [firstProject]: { defaultAutoPull: true } } },
      },
    ]);
    expect(planMobileScopedSettingsPatch(targets, true, { defaultModelSelection: null })).toEqual([
      {
        environmentId: firstId,
        patch: {
          projectSettingsOverrides: {
            [firstProject]: {
              defaultThreadEnvMode: "worktree",
              defaultAutoPull: true,
              defaultModelSelection: null,
            },
          },
        },
      },
    ]);
  });

  it("resets only the selected page's override and rejects environment-wide writes", () => {
    const contextDefaults = {
      contextPolicy: { mode: "off" },
      contextPolicyRevision: "first-policy",
      contextRescueOrder: ["promotion", "shake", "handoff", "snapcompact", "soft"],
      contextRescueOrderRevision: "first-order",
    } as const;
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [firstProject]: { ...contextDefaults, responseStreamingMode: "turn" },
      },
    };
    const targets = resolveMobileSettingsTargets(
      [environment(firstId, settings)],
      [{ environmentId: firstId, id: firstProject }],
    );

    const writes = planMobileScopedSettingsClear(targets, ["responseStreamingMode"]);
    expect(writes).toEqual([
      {
        environmentId: firstId,
        patch: { projectSettingsOverrides: { [firstProject]: contextDefaults } },
      },
    ]);
    expect(
      applyServerSettingsPatch(settings, writes[0]!.patch).projectSettingsOverrides[firstProject],
    ).toEqual(contextDefaults);
    expect(
      planMobileScopedSettingsPatch(targets, true, { enableProviderUpdateChecks: false }),
    ).toEqual([]);
  });
});

describe("managed settings across environments", () => {
  it("names the manager when any selected environment locks the setting", () => {
    const managed = {
      ...environment(secondId, DEFAULT_SERVER_SETTINGS),
      serverConfig: {
        ...environment(secondId, DEFAULT_SERVER_SETTINGS).serverConfig,
        managedPolicy: { organization: "Example Corp", lockedSettings: ["storageCleanup"] },
      },
    } as SettingsTarget;
    const targets = resolveMobileSettingsTargets(
      [environment(firstId, DEFAULT_SERVER_SETTINGS), managed],
      null,
    );

    expect(managedSettingReason(targets, ["storageCleanup.logsAfterDays"])).toBe(
      "Managed by Example Corp.",
    );
    expect(managedSettingReason(targets, ["defaultAutoPull", "storageCleanup"])).toBe(
      "Managed by Example Corp.",
    );
    expect(managedSettingReason(targets, ["defaultAutoPull"])).toBeUndefined();
    expect(managedSettingReason(targets.slice(0, 1), ["storageCleanup"])).toBeUndefined();
  });
});

describe("mobile project context policy defaults", () => {
  const environmentWithPolicyCap = (
    environmentId: EnvironmentId,
    settings: ServerSettings,
    projectContextPolicy: boolean,
    label?: string,
  ): SettingsTarget =>
    ({
      environmentId,
      label: label ?? environmentId,
      serverConfig: {
        settings,
        environment: { capabilities: { projectSettingsOverrides: true, projectContextPolicy } },
      },
    }) as SettingsTarget;

  it("refuses environment-wide writes and plans projectContextDefaults only for supporting servers", () => {
    const policy = {
      mode: "threshold" as const,
      at: { unit: "windowShare" as const, basisPoints: 8_000 },
    };
    const envTargets = resolveMobileSettingsTargets(
      [environmentWithPolicyCap(firstId, DEFAULT_SERVER_SETTINGS, true)],
      null,
    );
    expect(planMobileProjectContextPolicyPatch(envTargets, false, policy)).toEqual([]);

    const projectTargets = resolveMobileSettingsTargets(
      [
        environmentWithPolicyCap(firstId, DEFAULT_SERVER_SETTINGS, true),
        environmentWithPolicyCap(secondId, DEFAULT_SERVER_SETTINGS, false),
      ],
      [
        { environmentId: firstId, id: firstProject },
        { environmentId: secondId, id: secondProject },
      ],
    );
    expect(planMobileProjectContextPolicyPatch(projectTargets, true, policy)).toEqual([
      {
        environmentId: firstId,
        patch: { projectContextDefaults: { [firstProject]: { contextPolicy: policy } } },
      },
    ]);
    expect(planMobileProjectContextPolicyPatch(projectTargets, true, null)).toEqual([
      {
        environmentId: firstId,
        patch: { projectContextDefaults: { [firstProject]: { contextPolicy: null } } },
      },
    ]);
  });

  it("reads stamped policies, mixed state, partial capability support, and unstamped hand-edited entries", () => {
    const targets = resolveMobileSettingsTargets(
      [
        environmentWithPolicyCap(
          firstId,
          {
            ...DEFAULT_SERVER_SETTINGS,
            projectSettingsOverrides: {
              [firstProject]: {
                contextPolicy: { mode: "off" },
                contextPolicyRevision: "rev-1",
              },
            },
          },
          true,
        ),
        environmentWithPolicyCap(
          secondId,
          {
            ...DEFAULT_SERVER_SETTINGS,
            projectSettingsOverrides: {
              [secondProject]: {
                contextPolicy: { mode: "threshold", at: { unit: "tokens", value: 120_000 } },
              },
            },
          },
          true,
          "Second Box",
        ),
      ],
      [
        { environmentId: firstId, id: firstProject },
        { environmentId: secondId, id: secondProject },
      ],
    );

    expect(readMobileProjectContextPolicyState(targets)).toEqual({
      supportedCount: 2,
      totalCount: 2,
      isAggregate: true,
      writableCount: 1,
      anySupported: true,
      allSupported: true,
      effective: { mode: "off" },
      revision: "rev-1",
      mixed: true,
      hasAnyEffective: true,
      hasUnstampedRaw: true,
      unstampedRaw: { mode: "threshold", at: { unit: "tokens", value: 120_000 } },
      unstampedCheckoutLabels: ["Second Box"],
    });

    // Aggregate save skips the checkout with an unstamped hand-edited entry; single-checkout save activates it.
    const nextPolicy = {
      mode: "threshold" as const,
      at: { unit: "windowShare" as const, basisPoints: 7_000 },
    };
    expect(planMobileProjectContextPolicyPatch(targets, true, nextPolicy)).toEqual([
      {
        environmentId: firstId,
        patch: { projectContextDefaults: { [firstProject]: { contextPolicy: nextPolicy } } },
      },
    ]);
    expect(planMobileProjectContextPolicyPatch(targets.slice(1), true, nextPolicy)).toEqual([
      {
        environmentId: secondId,
        patch: { projectContextDefaults: { [secondProject]: { contextPolicy: nextPolicy } } },
      },
    ]);

    // Empty checkout + unstamped checkout must be marked mixed and aggregate.
    const emptyPlusUnstamped = resolveMobileSettingsTargets(
      [
        environmentWithPolicyCap(firstId, DEFAULT_SERVER_SETTINGS, true, "First Box"),
        environmentWithPolicyCap(
          secondId,
          {
            ...DEFAULT_SERVER_SETTINGS,
            projectSettingsOverrides: {
              [secondProject]: {
                contextPolicy: { mode: "threshold", at: { unit: "tokens", value: 120_000 } },
              },
            },
          },
          true,
          "Second Box",
        ),
      ],
      [
        { environmentId: firstId, id: firstProject },
        { environmentId: secondId, id: secondProject },
      ],
    );
    expect(readMobileProjectContextPolicyState(emptyPlusUnstamped)).toMatchObject({
      isAggregate: true,
      writableCount: 1,
      mixed: true,
      hasUnstampedRaw: true,
      unstampedCheckoutLabels: ["Second Box"],
    });
  });
});
