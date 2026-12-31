import { EnvironmentId, type ServerSelfUpdateCapability } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isAppHostedServer,
  collectChannelSwitchTargets,
  localSwitchBlockReason,
  collectServerUpdateTargets,
  countUpdateRun,
  describeLocalUpdate,
  describeUpdateCapsule,
  describeMachineUpdates,
  hasMachineUpdate,
  resolveUpdatePace,
  type UpdateEverythingMachine,
  type UpdateEverythingRun,
  type UpdateRunMachine,
  type UpdateRunMachineView,
} from "./updateEverything.logic";

function machine(
  id: string,
  serverVersion: string,
  selfUpdate: ServerSelfUpdateCapability | undefined,
  overrides: Partial<UpdateEverythingMachine> = {},
): UpdateEverythingMachine {
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    serverConfig: {
      environment: {
        environmentId: EnvironmentId.make(id),
        label: id,
        platform: { os: "linux", arch: "x64" },
        serverVersion,
        capabilities: {
          repositoryIdentity: true,
          ...(selfUpdate ? { serverSelfUpdate: selfUpdate } : {}),
          ...(selfUpdate === "desktop-managed"
            ? { desktopAppUpdate: true, desktopAppChannelSwitch: true }
            : {}),
        },
      },
      settings: { continueThreadsAfterServerUpdate: false },
    },
    connected: true,
    hostedByThisApp: false,
    canMaintain: true,
    updateState: { status: "idle" },
    ...overrides,
  };
}

describe("collectServerUpdateTargets", () => {
  it("updates remote servers that can move to the target and names every skipped one", () => {
    const { targets, skipped } = collectServerUpdateTargets(
      [
        machine("this-app", "0.0.40", "desktop-managed", { hostedByThisApp: true }),
        machine("service", "0.0.40", "boot-service"),
        machine("nightly-service", "0.0.49-nightly.20261001.3", "boot-service"),
        machine("other-desktop", "0.0.49-nightly.20261001.3", "desktop-managed"),
        machine("offline", "0.0.40", "boot-service", { connected: false }),
        machine("never-connected", "0.0.40", "boot-service", { serverConfig: null }),
        machine("no-scope", "0.0.40", "boot-service", { canMaintain: false }),
        machine("busy", "0.0.40", "boot-service", {
          updateState: {
            status: "running",
            stage: "downloading",
            fromVersion: "0.0.40",
            targetVersion: "0.0.50",
          },
        }),
        machine("current", "0.0.50", "boot-service"),
        machine("current-offline", "0.0.50", "boot-service", { connected: false }),
        machine("manual", "0.0.40", undefined),
      ],
      "0.0.50",
    );

    expect(targets.map((target) => [target.serverLabel, target.targetVersion])).toEqual([
      ["service", "0.0.50"],
      ["other-desktop", "0.0.50"],
    ]);
    expect(skipped.map((entry) => [entry.label, entry.reason])).toEqual([
      ["nightly-service", "on the nightly channel"],
      ["offline", "not connected"],
      ["never-connected", "not connected"],
      ["no-scope", "no permission"],
      ["busy", "already updating"],
      ["manual", "needs a manual update"],
    ]);
  });

  it("does not offer a Nightly build to a Stable desktop app, whose own feed has nothing newer", () => {
    const { targets, skipped } = collectServerUpdateTargets(
      [machine("stable-desktop", "0.1.9", "desktop-managed")],
      "0.1.10-nightly.20261116.4761",
    );

    expect(targets.map((target) => target.serverLabel)).toEqual([]);
    expect(skipped.map((entry) => [entry.label, entry.reason])).toEqual([
      ["stable-desktop", "on the stable channel"],
    ]);
  });

  it("offers a release only to builds that can install its line", () => {
    const KL42 = "0.1.12-nightly.20261121.kl42-900012.2";
    const WS = "0.1.12-nightly.20261121.ws-900011.4";
    const PUBLIC = "0.1.12-nightly.20261120.4761";
    const offered = (from: string, to: string, selfUpdate: ServerSelfUpdateCapability) => {
      const { targets, skipped } = collectServerUpdateTargets(
        [machine("host", from, selfUpdate)],
        to,
      );
      return targets.length === 1 ? "offered" : skipped[0]?.reason;
    };

    expect(offered("0.1.12-nightly.20261121.kl42-900012.1", KL42, "boot-service")).toBe("offered");
    expect(offered(WS, KL42, "boot-service")).toBe(
      "its t3code-ws build cannot install kl42 Code releases; install kl42 Code there once by hand",
    );
    expect(offered(PUBLIC, KL42, "boot-service")).toContain("cannot install kl42 Code releases");
    expect(offered(KL42, "0.1.13-nightly.20261122.4800", "boot-service")).toContain(
      "cannot install T3 Code releases",
    );
    const release = { channel: "nightly", version: KL42, databaseMigration: 1 } as const;
    expect(
      collectChannelSwitchTargets([machine("host", WS, "boot-service")], release).skipped[0]
        ?.reason,
    ).toContain("cannot install kl42 Code releases");
    // A desktop app installs from its own feed, whatever line this app is on.
    expect(offered(WS, KL42, "desktop-managed")).toBe("offered");
  });

  it("skips servers whose policy refuses the update, with the policy's message", () => {
    const managed = (
      id: string,
      updates: { mode: "off" } | { mode: "auto"; allowNightly: false },
      selfUpdate: "boot-service" | "desktop-managed" = "boot-service",
    ) => {
      const base = machine(id, "0.0.40", selfUpdate);
      return {
        ...base,
        serverConfig: {
          ...base.serverConfig!,
          managedPolicy: { organization: "Example Corp", lockedSettings: [], limits: { updates } },
        },
      };
    };
    const machines = [
      managed("off", { mode: "off" }),
      managed("no-nightly", { mode: "auto", allowNightly: false }),
      // A desktop app updates from its own feed, whatever track this app is on.
      managed("desktop-no-nightly", { mode: "auto", allowNightly: false }, "desktop-managed"),
    ];

    expect(
      collectServerUpdateTargets(machines, "0.0.50").skipped.map((entry) => [
        entry.label,
        entry.reason,
      ]),
    ).toEqual([["off", "Example Corp manages T3 Code updates."]]);
    expect(
      collectServerUpdateTargets(
        machines.map((entry) => ({
          ...entry,
          serverConfig: {
            ...entry.serverConfig,
            environment: {
              ...entry.serverConfig.environment,
              serverVersion: "0.0.49-nightly.20261027.1",
            },
          },
        })),
        "0.0.50-nightly.20261028.1",
      ).skipped.map((entry) => entry.label),
    ).toEqual(["off", "no-nightly"]);
  });
});

describe("collectChannelSwitchTargets", () => {
  const NIGHTLY = "0.1.4-nightly.20261027.3796";
  const OLD_NIGHTLY = "0.1.3-nightly.20261001.3500";
  const NEWER_NIGHTLY = "0.1.4-nightly.20261020.3700";
  // What each server reports as its database's highest migration.
  const host = (
    base: UpdateEverythingMachine,
    databaseMigration: number | undefined,
    os: "linux" | "darwin" = "linux",
  ): UpdateEverythingMachine => ({
    ...base,
    serverConfig: {
      ...base.serverConfig!,
      environment: {
        ...base.serverConfig!.environment,
        platform: { os, arch: "x64" },
        ...(databaseMigration === undefined ? {} : { databaseMigration }),
      },
    },
  });

  it("moves nightly hosts to stable only when stable knows their database", () => {
    const stable = { channel: "latest" as const, version: "0.1.3", databaseMigration: 69 };
    const { targets, skipped } = collectChannelSwitchTargets(
      [
        host(machine("this-app", NIGHTLY, "desktop-managed", { hostedByThisApp: true }), 72),
        host(machine("old-service", OLD_NIGHTLY, "boot-service"), 69),
        // Service launchers refuse older versions, even when the database allows it.
        host(machine("newer-service", NEWER_NIGHTLY, "boot-service"), 69),
        host(machine("linux-desktop", OLD_NIGHTLY, "desktop-managed"), 69),
        host(machine("new-service", NIGHTLY, "boot-service"), 72),
        host(machine("old-server", "0.1.2-nightly.20260901.3000", "boot-service"), undefined),
        host(machine("mac-desktop", OLD_NIGHTLY, "desktop-managed"), 69, "darwin"),
        host(machine("preview", "0.1.3-preview.20261026.3702", "boot-service"), 69),
        host(machine("stable", "0.1.3", "boot-service"), 69),
        host(machine("stable-desktop", "0.1.2", "desktop-managed"), 68),
        // Already current, but its saved track may still say Nightly.
        host(machine("current-desktop", "0.1.3", "desktop-managed"), 69, "darwin"),
      ],
      stable,
    );

    expect(
      targets.map((target) => [
        target.serverLabel,
        target.targetVersion,
        target.channel,
        target.trackOnly ?? false,
      ]),
    ).toEqual([
      ["old-service", "0.1.3", undefined, false],
      ["linux-desktop", "0.1.3", "latest", false],
      ["stable-desktop", "0.1.3", "latest", false],
      ["current-desktop", "0.1.3", "latest", true],
    ]);
    expect(targets.every((target) => target.targetDatabaseMigration === 69)).toBe(true);
    expect(skipped.map((entry) => [entry.label, entry.reason])).toEqual([
      ["newer-service", "run `t3 update --channel stable --allow-downgrade` there"],
      [
        "new-service",
        "its database has changes 0.1.3 does not support yet; stay on Nightly until Stable has them",
      ],
      ["old-server", "its server predates database checks; update it on Nightly first"],
      ["mac-desktop", "switch the Mac app on that Mac"],
      ["preview", "runs a preview build"],
    ]);
  });

  const managedHost = (base: UpdateEverythingMachine): UpdateEverythingMachine => ({
    ...base,
    serverConfig: {
      ...base.serverConfig!,
      managedPolicy: {
        organization: "Example Corp",
        lockedSettings: [],
        limits: { updates: { mode: "auto", allowNightly: false } },
      },
    },
  });

  it("moves stable hosts to nightly only when nightly knows their database", () => {
    const nightly = { channel: "nightly" as const, version: NIGHTLY, databaseMigration: 72 };
    const { targets, skipped } = collectChannelSwitchTargets(
      [
        host(machine("service", "0.1.2", "boot-service"), 70),
        // A Stable tag built a migration the latest Nightly does not have yet.
        host(machine("ahead", "0.1.3", "boot-service"), 73),
        machine("old-desktop", "0.1.2", "desktop-managed", {
          serverConfig: {
            ...machine("old-desktop", "0.1.2", "desktop-managed").serverConfig!,
            environment: {
              ...machine("old-desktop", "0.1.2", "desktop-managed").serverConfig!.environment,
              capabilities: { repositoryIdentity: true, serverSelfUpdate: "desktop-managed" },
            },
          },
        }),
        machine("current", NIGHTLY, "boot-service"),
        // The server refuses a track its policy rules out, so the dialog skips it up front.
        managedHost(host(machine("no-nightly", "0.1.2", "boot-service"), 70)),
      ],
      nightly,
    );

    expect(targets.map((target) => [target.serverLabel, target.targetVersion])).toEqual([
      ["service", NIGHTLY],
    ]);
    expect(skipped.map((entry) => [entry.label, entry.reason])).toEqual([
      [
        "ahead",
        `its database has changes ${NIGHTLY} does not support yet; stay on Stable until Nightly has them`,
      ],
      ["old-desktop", "needs a newer desktop app"],
      [
        "no-nightly",
        "Example Corp manages T3 Code updates. Only stable releases can be installed.",
      ],
    ]);
  });
});

describe("localSwitchBlockReason", () => {
  it("checks every server this app hosts, and only while connected", () => {
    const stable = { channel: "latest" as const, version: "0.1.3", databaseMigration: 69 };
    const nightly = "0.1.4-nightly.20261027.3796";

    const windows = { connected: true, databaseMigration: 69 };
    expect(localSwitchBlockReason(nightly, stable, [windows], 1, true)).toBeNull();
    // A WSL server's newer migration blocks the reinstall that would restart it.
    expect(
      localSwitchBlockReason(
        nightly,
        stable,
        [windows, { connected: true, databaseMigration: 72 }],
        2,
        true,
      ),
    ).toContain("does not support yet");
    // A WSL backend still starting has no client entry, so its database is unchecked.
    expect(localSwitchBlockReason(nightly, stable, [windows], 2, true)).toBe(
      "This app cannot switch: its server is not connected, so its database cannot be checked.",
    );
    // A cached head from a disconnected server proves nothing.
    expect(
      localSwitchBlockReason(
        nightly,
        stable,
        [{ connected: false, databaseMigration: 69 }],
        1,
        true,
      ),
    ).toBe(
      "This app cannot switch: its server is not connected, so its database cannot be checked.",
    );
    expect(localSwitchBlockReason("0.1.3", stable, [], 1, true)).toBeNull();
    // A primary backend still starting has no entry or bootstrap yet, unless Local environment is off.
    expect(localSwitchBlockReason(nightly, stable, [], 0, true)).toBe(
      "This app cannot switch: its server is not connected, so its database cannot be checked.",
    );
    expect(localSwitchBlockReason(nightly, stable, [], 0, false)).toBeNull();
  });
});

describe("describeMachineUpdates", () => {
  const NOW = "0.1.12-nightly.20261121.kl42-900012.1";
  const NEXT = "0.1.12-nightly.20261121.kl42-900012.2";

  it("keeps every machine in the list and says why one is not offered", () => {
    const machines = [
      machine("studio", NOW, "boot-service"),
      machine("current", NEXT, "boot-service"),
      machine("offline", NOW, "boot-service", { connected: false }),
      machine("manual", NOW, undefined),
      machine("other-desktop", NOW, "desktop-managed"),
      machine("air", NOW, "desktop-managed", { hostedByThisApp: true }),
    ];
    const rows = describeMachineUpdates({
      machines,
      localVersion: NEXT,
      appVersion: NOW,
      showsLocalApp: true,
      ...collectServerUpdateTargets(machines, NEXT),
      providers: new Map([
        [
          EnvironmentId.make("current"),
          [{ name: "Codex", currentVersion: "1.0.0", targetVersion: "1.1.0" }],
        ],
      ]),
    });

    expect(
      rows.map((row) => [
        row.label,
        row.app,
        row.targetVersion,
        row.reason,
        row.providers.length,
        hasMachineUpdate(row),
      ]),
    ).toEqual([
      ["air", "this-app", NEXT, null, 0, true],
      ["studio", "server", NEXT, null, 0, true],
      ["current", "server", null, null, 1, true],
      ["offline", "server", null, "not connected", 0, false],
      ["manual", "server", null, "needs a manual update", 0, false],
      // Only the host knows what its own feed offers.
      ["other-desktop", "desktop-app", null, null, 0, true],
    ]);
  });
});

describe("resolveUpdatePace", () => {
  const minutes = (count: number) => count * 60_000;
  it.each([
    ["downloading", 2, true, "normal"],
    ["downloading", 3, true, "slow"],
    ["downloading", 10, true, "stuck"],
    // A restart drops the connection on purpose; any other step should not.
    ["restarting", 3, false, "slow"],
    ["downloading", 3, false, "stuck"],
    ["blocked", 60, true, "normal"],
    ["waiting-idle", 60, true, "normal"],
    ["done", 60, true, "normal"],
  ] as const)("%s after %i minutes, connected %s: %s", (status, elapsed, connected, pace) => {
    expect(resolveUpdatePace({ status, progressAt: 0, connected, now: minutes(elapsed) })).toBe(
      pace,
    );
  });
});

describe("describeUpdateCapsule", () => {
  const runMachine = (id: string, overrides: Partial<UpdateRunMachine> = {}): UpdateRunMachine => ({
    environmentId: EnvironmentId.make(id),
    label: id,
    updatesProviders: false,
    server: {
      environmentId: EnvironmentId.make(id),
      serverLabel: id,
      selfUpdate: "boot-service",
      targetVersion: "1.1.0",
    },
    handedOffVersion: null,
    startedAt: 0,
    result: null,
    failure: null,
    providerFailure: null,
    ...overrides,
  });
  const describeRun = (
    run: Partial<UpdateEverythingRun>,
    statuses: ReadonlyArray<Pick<UpdateRunMachineView, "status" | "pace">>,
  ) => {
    const full: UpdateEverythingRun = {
      localVersion: null,
      phase: "updating",
      restartAt: null,
      machines: [],
      ...run,
    };
    return describeUpdateCapsule(
      full,
      full.machines.map((entry, index) => ({ machine: entry, ...statuses[index]! })),
      describeLocalUpdate(full, { status: "downloading", downloadPercent: 40 }, 180_000),
      180_000,
    );
  };

  it("puts a machine that needs a decision ahead of one that is only slow", () => {
    const machines = [runMachine("slow"), runMachine("busy", { waitingFor: "decision" })];
    expect(
      describeRun({ machines }, [
        { status: "downloading", pace: "slow" },
        { status: "blocked", pace: "normal" },
      ]).label,
    ).toBe("busy needs a decision");
  });

  it("measures this app's download from its last new percent", () => {
    const local = { localVersion: "1.1.0", localStartedAt: 0 };
    expect(describeRun({ ...local, localProgressAt: 0 }, [])).toMatchObject({
      label: "This app",
      slow: { elapsed: "3m" },
    });
    expect(describeRun({ ...local, localProgressAt: 60_000 }, []).label).toBe("Downloading 40%");
  });
});

describe("countUpdateRun", () => {
  const id = EnvironmentId.make("this-computer");
  const count = (status: "done" | "failed", local: Partial<UpdateEverythingRun>) => {
    const run: UpdateEverythingRun = {
      localVersion: "1.1.0",
      localEnvironmentId: id,
      phase: "updating",
      restartAt: null,
      machines: [],
      ...local,
    };
    const { done, failed, total, undecided } = countUpdateRun(run, [
      { machine: { environmentId: id } as UpdateRunMachine, status, pace: "normal" },
    ]);
    return { done, failed, total, undecided };
  };

  it("counts this app and its providers as one machine", () => {
    expect(count("done", {})).toEqual({ done: 0, failed: 0, total: 1, undecided: 0 });
    expect(count("done", { localVersion: null })).toMatchObject({ done: 1, total: 1 });
    expect(count("done", { localFailure: "no space" })).toMatchObject({ failed: 1, total: 1 });
    expect(count("failed", {})).toMatchObject({ failed: 1, total: 1 });
    expect(count("failed", { localWaitingFor: "decision" })).toMatchObject({
      failed: 0,
      total: 1,
      undecided: 1,
    });
  });
});

describe("isAppHostedServer", () => {
  it("only treats desktop-managed local connections as hosted by this app", () => {
    const service = machine("local-service", "0.0.40", "boot-service").serverConfig!.environment;
    const desktop = machine("local-desktop", "0.0.40", "desktop-managed").serverConfig!.environment;
    expect(isAppHostedServer(true, service)).toBe(false);
    expect(isAppHostedServer(true, desktop)).toBe(true);
    expect(isAppHostedServer(false, desktop)).toBe(false);
    expect(isAppHostedServer(true, undefined)).toBe(false);
  });
});
