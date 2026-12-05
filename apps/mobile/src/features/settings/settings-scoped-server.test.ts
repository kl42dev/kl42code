import {
  DEFAULT_SERVER_SETTINGS,
  SecretProviderId,
  type EnvironmentId,
  type ProjectId,
  type ServerSettings,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";

import type { SettingsTarget } from "./settings-environment-filter";
import {
  managedSettingReason,
  mobileSettingsTargetEnvironments,
  mobileTargetEnvironmentIdsKey,
  planMobileProjectContextPolicyPatch,
  planMobileProjectContextPolicyWarningCheckouts,
  planMobileScopedSettingsClear,
  planMobileScopedSettingsPatch,
  readMobileProjectContextPolicyState,
  resolveMobileSettingsTargets,
  summarizeMobileWsurfPreviewHost,
  uniformMobileSetting,
} from "./settings-scoped-server";

const firstId = "first" as EnvironmentId;
const secondId = "second" as EnvironmentId;
const firstProject = "first-project" as ProjectId;
const secondProject = "second-project" as ProjectId;

it.each([
  ["a project on another host", [firstId], [firstId]],
  ["two project checkouts on the old host", [secondId, secondId], [secondId]],
] as const)("selects only the checkout environments for %s", (_name, memberHosts, expected) => {
  const connected = [
    environment(firstId, DEFAULT_SERVER_SETTINGS),
    environment(secondId, DEFAULT_SERVER_SETTINGS),
  ];
  const targets = resolveMobileSettingsTargets(
    connected,
    memberHosts.map((environmentId, index) => ({
      environmentId,
      id: index === 0 ? firstProject : secondProject,
    })),
  );
  expect(
    mobileSettingsTargetEnvironments(connected, targets).map((target) => target.environmentId),
  ).toEqual(expected);
});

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

describe("mobile WSurf preview host summary", () => {
  const redacted = "\u2022\u2022\u2022\u2022\u2022\u2022";
  const ref = (provider: string, reference: string) => ({
    provider: SecretProviderId.make(provider),
    reference,
  });

  it("distinguishes different secret references and mixed access tiers across environments", () => {
    const first = resolveMobileSettingsTargets(
      [
        environment(firstId, {
          ...DEFAULT_SERVER_SETTINGS,
          wsurfPreviewHost: {
            enabled: true,
            socketPath: "",
            pairingToken: ref("personal", "op://vault/mac-a"),
            access: "control",
          },
        }),
        environment(secondId, {
          ...DEFAULT_SERVER_SETTINGS,
          wsurfPreviewHost: {
            enabled: true,
            socketPath: "",
            pairingToken: ref("personal", "op://vault/mac-b"),
            access: "developer",
          },
        }),
      ],
      null,
    );

    expect(summarizeMobileWsurfPreviewHost(first)).toEqual({
      enabled: true,
      access: null,
      tokenConfigured: true,
      tokenProvider: "personal",
      hasAnyToken: true,
      tokenMixed: true,
    });

    const identicalRefs = resolveMobileSettingsTargets(
      [
        environment(firstId, {
          ...DEFAULT_SERVER_SETTINGS,
          wsurfPreviewHost: {
            enabled: true,
            socketPath: "",
            pairingToken: ref("personal", "op://vault/shared"),
            access: "development",
          },
        }),
        environment(secondId, {
          ...DEFAULT_SERVER_SETTINGS,
          wsurfPreviewHost: {
            enabled: true,
            socketPath: "",
            pairingToken: ref("personal", "op://vault/shared"),
            access: "development",
          },
        }),
      ],
      null,
    );

    expect(summarizeMobileWsurfPreviewHost(identicalRefs)).toEqual({
      enabled: true,
      access: "development",
      tokenConfigured: true,
      tokenProvider: "personal",
      hasAnyToken: true,
      tokenMixed: false,
    });

    const literalAndRef = resolveMobileSettingsTargets(
      [
        environment(firstId, {
          ...DEFAULT_SERVER_SETTINGS,
          wsurfPreviewHost: {
            enabled: true,
            socketPath: "",
            pairingToken: redacted,
            access: "control",
          },
        }),
        environment(secondId, {
          ...DEFAULT_SERVER_SETTINGS,
          wsurfPreviewHost: {
            enabled: true,
            socketPath: "",
            pairingToken: ref("personal", "op://vault/mac-b"),
            access: "control",
          },
        }),
      ],
      null,
    );

    expect(summarizeMobileWsurfPreviewHost(literalAndRef).tokenMixed).toBe(true);
    expect(mobileTargetEnvironmentIdsKey(first)).toBe(
      mobileTargetEnvironmentIdsKey([...first].reverse()),
    );
    expect(mobileTargetEnvironmentIdsKey(first)).not.toBe(
      mobileTargetEnvironmentIdsKey(first.slice(0, 1)),
    );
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
    expect(planMobileProjectContextPolicyPatch(envTargets, null, policy)).toEqual([]);

    const members = [
      { environmentId: firstId, id: firstProject },
      { environmentId: secondId, id: secondProject },
    ];
    const scope = { projectKey: "project-1", members };
    const projectTargets = resolveMobileSettingsTargets(
      [
        environmentWithPolicyCap(firstId, DEFAULT_SERVER_SETTINGS, true),
        environmentWithPolicyCap(secondId, DEFAULT_SERVER_SETTINGS, false),
      ],
      members,
    );
    expect(planMobileProjectContextPolicyPatch(projectTargets, scope, policy)).toEqual([
      {
        environmentId: firstId,
        patch: { projectContextDefaults: { [firstProject]: { contextPolicy: policy } } },
      },
    ]);
    expect(planMobileProjectContextPolicyPatch(projectTargets, scope, null)).toEqual([
      {
        environmentId: firstId,
        patch: { projectContextDefaults: { [firstProject]: { contextPolicy: null } } },
      },
    ]);
  });

  it("reads stamped policies, mixed state, partial capability support, and unstamped hand-edited entries", () => {
    const members = [
      { environmentId: firstId, id: firstProject },
      { environmentId: secondId, id: secondProject },
    ];
    const aggregateScope = { projectKey: "project-1", members };
    const secondCheckoutScope = { projectKey: "project-1", members: [members[1]!] };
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
      members,
    );

    expect(readMobileProjectContextPolicyState(targets, aggregateScope)).toEqual({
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
    expect(planMobileProjectContextPolicyPatch(targets, aggregateScope, nextPolicy)).toEqual([
      {
        environmentId: firstId,
        patch: { projectContextDefaults: { [firstProject]: { contextPolicy: nextPolicy } } },
      },
    ]);
    expect(
      planMobileProjectContextPolicyPatch(targets.slice(1), secondCheckoutScope, nextPolicy),
    ).toEqual([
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
      members,
    );
    expect(readMobileProjectContextPolicyState(emptyPlusUnstamped, aggregateScope)).toMatchObject({
      isAggregate: true,
      writableCount: 1,
      mixed: true,
      hasUnstampedRaw: true,
      unstampedCheckoutLabels: ["Second Box"],
    });
  });

  it("keeps a multi-member project an aggregate when another checkout goes offline and disambiguates same-machine checkouts", () => {
    const raw = {
      mode: "threshold" as const,
      at: { unit: "windowShare" as const, basisPoints: 8_000 },
    };
    const first = environmentWithPolicyCap(
      firstId,
      {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: { [firstProject]: { contextPolicy: raw } },
      },
      true,
      "QA host",
    );
    const members = [
      { environmentId: firstId, id: firstProject, workspaceRoot: "/work/repo-a" },
      { environmentId: secondId, id: secondProject, workspaceRoot: "/work/repo-b" },
    ];
    const scope = { projectKey: "qa-project", members };

    // Second checkout is offline: only A is in resolved targets, yet scope has two members.
    const onlyAOnline = resolveMobileSettingsTargets([first], members);
    const offlineAggregate = readMobileProjectContextPolicyState(onlyAOnline, scope);
    expect(offlineAggregate).toMatchObject({
      isAggregate: true,
      writableCount: 0,
      hasUnstampedRaw: true,
      unstampedCheckoutLabels: ["QA host"],
    });
    expect(planMobileProjectContextPolicyPatch(onlyAOnline, scope, raw)).toEqual([]);
    expect(planMobileProjectContextPolicyPatch(onlyAOnline, scope, null)).toEqual([]);

    // Opening the concrete checkout directly allows activation and reset.
    const concreteScope = { projectKey: "qa-project", members: [members[0]!] };
    expect(readMobileProjectContextPolicyState(onlyAOnline, concreteScope)).toMatchObject({
      isAggregate: false,
      writableCount: 1,
      hasUnstampedRaw: true,
    });
    expect(planMobileProjectContextPolicyPatch(onlyAOnline, concreteScope, raw)).toEqual([
      {
        environmentId: firstId,
        patch: { projectContextDefaults: { [firstProject]: { contextPolicy: raw } } },
      },
    ]);
    expect(planMobileProjectContextPolicyPatch(onlyAOnline, concreteScope, null)).toEqual([
      {
        environmentId: firstId,
        patch: { projectContextDefaults: { [firstProject]: { contextPolicy: null } } },
      },
    ]);

    // Two checkouts sharing one environment must include machine and path in unstampedCheckoutLabels.
    const sameHostMembers = [
      { environmentId: firstId, id: firstProject, workspaceRoot: "/work/repo-a" },
      { environmentId: firstId, id: secondProject, workspaceRoot: "/work/repo-b" },
    ];
    const sameHostScope = { projectKey: "qa-same-host", members: sameHostMembers };
    const sameHostTargets = resolveMobileSettingsTargets([first], sameHostMembers);
    expect(
      readMobileProjectContextPolicyState(sameHostTargets, sameHostScope).unstampedCheckoutLabels,
    ).toEqual(["QA host · /work/repo-a"]);
  });

  it.each([
    {
      name: "two machines with the same display name and different paths",
      members: [
        {
          environmentId: "env-a" as EnvironmentId,
          id: "proj-a" as ProjectId,
          label: "QA Desktop",
          workspaceRoot: "/work/a/project",
          displayUrl: "https://alpha.ts.net:3773",
        },
        {
          environmentId: "env-b" as EnvironmentId,
          id: "proj-b" as ProjectId,
          label: "QA Desktop",
          workspaceRoot: "/work/b/project",
          displayUrl: "https://beta.ts.net:3773",
        },
      ],
      expected: ["QA Desktop · /work/a/project", "QA Desktop · /work/b/project"],
    },
    {
      name: "two machines with the same display name and the same path (distinct host URLs)",
      members: [
        {
          environmentId: "env-a" as EnvironmentId,
          id: "proj-a" as ProjectId,
          label: "QA Desktop",
          workspaceRoot: "/work/project",
          displayUrl: "https://alpha.ts.net:3773",
        },
        {
          environmentId: "env-b" as EnvironmentId,
          id: "proj-b" as ProjectId,
          label: "QA Desktop",
          workspaceRoot: "/work/project",
          displayUrl: "https://beta.ts.net:3773",
        },
      ],
      expected: [
        "QA Desktop · alpha.ts.net:3773 · /work/project",
        "QA Desktop · beta.ts.net:3773 · /work/project",
      ],
    },
    {
      name: "two machines with the same display name and the same path (no displayUrl)",
      members: [
        {
          environmentId: "env-a" as EnvironmentId,
          id: "proj-a" as ProjectId,
          label: "QA Desktop",
          workspaceRoot: "/work/project",
          displayUrl: null,
        },
        {
          environmentId: "env-b" as EnvironmentId,
          id: "proj-b" as ProjectId,
          label: "QA Desktop",
          workspaceRoot: "/work/project",
          displayUrl: null,
        },
      ],
      expected: ["QA Desktop · env-a · /work/project", "QA Desktop · env-b · /work/project"],
    },
    {
      name: "one machine with two checkouts",
      members: [
        {
          environmentId: "env-a" as EnvironmentId,
          id: "proj-a" as ProjectId,
          label: "QA Desktop",
          workspaceRoot: "/work/a/project",
          displayUrl: "https://alpha.ts.net:3773",
        },
        {
          environmentId: "env-a" as EnvironmentId,
          id: "proj-b" as ProjectId,
          label: "QA Desktop",
          workspaceRoot: "/work/b/project",
          displayUrl: "https://alpha.ts.net:3773",
        },
      ],
      expected: ["QA Desktop · /work/a/project", "QA Desktop · /work/b/project"],
    },
    {
      name: "three members of which two collide",
      members: [
        {
          environmentId: "env-a" as EnvironmentId,
          id: "proj-a" as ProjectId,
          label: "QA Desktop",
          workspaceRoot: "/work/a/project",
          displayUrl: "https://alpha.ts.net:3773",
        },
        {
          environmentId: "env-b" as EnvironmentId,
          id: "proj-b" as ProjectId,
          label: "QA Desktop",
          workspaceRoot: "/work/b/project",
          displayUrl: "https://beta.ts.net:3773",
        },
        {
          environmentId: "env-c" as EnvironmentId,
          id: "proj-c" as ProjectId,
          label: "Build Box",
          workspaceRoot: "/work/c/project",
          displayUrl: "https://build.ts.net:3773",
        },
      ],
      expected: ["QA Desktop · /work/a/project", "QA Desktop · /work/b/project", "Build Box"],
    },
  ])("disambiguates unstamped aggregate checkout labels: $name", ({ members, expected }) => {
    const raw = { mode: "off" as const };
    const envById = new Map<EnvironmentId, SettingsTarget>();
    for (const entry of members) {
      const existing = envById.get(entry.environmentId);
      const overrides = {
        ...existing?.serverConfig.settings.projectSettingsOverrides,
        [entry.id]: { contextPolicy: raw },
      };
      envById.set(entry.environmentId, {
        ...environmentWithPolicyCap(
          entry.environmentId,
          { ...DEFAULT_SERVER_SETTINGS, projectSettingsOverrides: overrides },
          true,
          entry.label,
        ),
        displayUrl: entry.displayUrl,
      } as SettingsTarget);
    }
    const scope = {
      projectKey: "qa-disambiguate",
      members: members.map((entry) => ({
        environmentId: entry.environmentId,
        id: entry.id,
        workspaceRoot: entry.workspaceRoot,
      })),
    };
    const targets = resolveMobileSettingsTargets(Array.from(envById.values()), scope.members);
    expect(readMobileProjectContextPolicyState(targets, scope).unstampedCheckoutLabels).toEqual(
      expected,
    );
  });

  it("plans aggregate warning checkouts with openable status for online unstamped members and non-openable status for offline ones", () => {
    const raw = { mode: "off" as const };
    const stamped = {
      contextPolicy: { mode: "off" as const },
      contextPolicyRevision: "rev-stamped",
    };
    const thirdId = "third" as EnvironmentId;
    const thirdProject = "third-project" as ProjectId;
    const fourthId = "fourth" as EnvironmentId;
    const fourthProject = "fourth-project" as ProjectId;

    const envOnlineUnstamped = {
      ...environmentWithPolicyCap(
        firstId,
        {
          ...DEFAULT_SERVER_SETTINGS,
          projectSettingsOverrides: { [firstProject]: { contextPolicy: raw } },
        },
        true,
        "QA Desktop",
      ),
      connection: { phase: "connected" as const },
      displayUrl: "https://alpha.ts.net:3773",
    } as SettingsTarget;
    const envOnlineStamped = {
      ...environmentWithPolicyCap(
        secondId,
        {
          ...DEFAULT_SERVER_SETTINGS,
          projectSettingsOverrides: { [secondProject]: stamped },
        },
        true,
        "Build Box",
      ),
      connection: { phase: "connected" as const },
      displayUrl: "https://build.ts.net:3773",
    } as SettingsTarget;
    const envOfflineCachedUnstamped = {
      ...environmentWithPolicyCap(
        thirdId,
        {
          ...DEFAULT_SERVER_SETTINGS,
          projectSettingsOverrides: { [thirdProject]: { contextPolicy: raw } },
        },
        true,
        "QA Desktop",
      ),
      connection: { phase: "disconnected" as const },
      displayUrl: "https://gamma.ts.net:3773",
    };
    const envOfflineUnknown = {
      environmentId: fourthId,
      label: "Laptop",
      displayUrl: null,
      connection: { phase: "disconnected" as const },
      serverConfig: null,
    };

    const members = [
      {
        environmentId: firstId,
        id: firstProject,
        workspaceRoot: "/work/a",
        environmentLabel: "QA Desktop",
        displayUrl: "https://alpha.ts.net:3773",
      },
      {
        environmentId: secondId,
        id: secondProject,
        workspaceRoot: "/work/b",
        environmentLabel: "Build Box",
        displayUrl: "https://build.ts.net:3773",
      },
      {
        environmentId: thirdId,
        id: thirdProject,
        workspaceRoot: "/work/c",
        environmentLabel: "QA Desktop",
        displayUrl: "https://gamma.ts.net:3773",
      },
      {
        environmentId: fourthId,
        id: fourthProject,
        workspaceRoot: "/work/d",
        environmentLabel: "Laptop",
        displayUrl: null,
      },
    ];
    const aggregateScope = { projectKey: "qa-project", members };
    const connectedTargets = resolveMobileSettingsTargets(
      [envOnlineUnstamped, envOnlineStamped],
      members,
    );
    const connectedIds = new Set<EnvironmentId>([firstId, secondId]);

    expect(
      planMobileProjectContextPolicyWarningCheckouts(
        connectedTargets,
        aggregateScope,
        connectedIds,
        [envOnlineUnstamped, envOnlineStamped, envOfflineCachedUnstamped, envOfflineUnknown],
      ),
    ).toEqual([
      {
        projectKey: "qa-project",
        environmentId: firstId,
        projectId: firstProject,
        label: "QA Desktop · /work/a",
        online: true,
        openable: true,
      },
      {
        projectKey: "qa-project",
        environmentId: thirdId,
        projectId: thirdProject,
        label: "QA Desktop · /work/c",
        online: false,
        openable: false,
      },
    ]);

    // If the previously connected unstamped target drops offline while still shown in displayTargets,
    // it remains listed but is no longer openable.
    expect(
      planMobileProjectContextPolicyWarningCheckouts(
        connectedTargets,
        aggregateScope,
        new Set<EnvironmentId>([secondId]),
        [envOnlineStamped, envOfflineCachedUnstamped, envOfflineUnknown],
      ),
    ).toEqual([
      {
        projectKey: "qa-project",
        environmentId: firstId,
        projectId: firstProject,
        label: "QA Desktop · /work/a",
        online: false,
        openable: false,
      },
      {
        projectKey: "qa-project",
        environmentId: thirdId,
        projectId: thirdProject,
        label: "QA Desktop · /work/c",
        online: false,
        openable: false,
      },
    ]);

    // Concrete single-checkout scope lists no aggregate redirect rows.
    expect(
      planMobileProjectContextPolicyWarningCheckouts(
        connectedTargets.slice(0, 1),
        { projectKey: "qa-project", members: [members[0]!] },
        connectedIds,
        [envOnlineUnstamped],
      ),
    ).toEqual([]);
  });
});
