import {
  type ActivePromptCatalogCopy,
  type ActivePromptListSkillsResult,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  ACTIVE_PROMPT_CATALOG_REFRESH,
  activePromptCatalogChoices,
  activePromptChoices,
  activePromptCopyInstance,
  activePromptCopyMatchesFilePath,
  activePromptManagerChoices,
  activePromptSelectedCopy,
  activePromptSkillFileActions,
  createActivePromptCatalogAtomFamily,
  createProviderWorkspaceSnapshotRefreshAtomFamily,
  getProviderSkillsForSlashMenu,
  hasCompleteProviderWorkspaceSnapshot,
  isProviderWorkspaceSnapshotScanning,
  localActivePromptCatalog,
  observedProjectSkills,
  observedProjectCapabilities,
  projectCapabilityProviders,
  resolveActivePromptsManagerProviders,
  resolveEffectiveActivePrompts,
  resolveProviderSkillsForCwd,
  resolveProviderSlashCommandsForCwd,
  resolveProvidersForCwd,
  unpinsAfterActivePromptDelete,
} from "./providerSkills.ts";

const provider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [],
  slashCommands: [{ name: "global" }],
  skills: [{ name: "global", path: "/global/SKILL.md", enabled: true }],
  workspaceSnapshots: [
    {
      cwd: "/workspace/project-a",
      checkedAt: "2026-01-01T00:01:00.000Z",
      slashCommands: [{ name: "project" }],
      skills: [{ name: "project", path: "/workspace/project-a/SKILL.md", enabled: true }],
    },
  ],
} satisfies ServerProvider;

describe("project capability observations", () => {
  it("uses only the selected cwd and preserves disabled entries and duplicate names", () => {
    const skills = [
      { name: "shared", path: "/user/shared/SKILL.md", scope: "USER", enabled: false },
      { name: "shared", path: "/project/shared/SKILL.md", scope: "repo", enabled: true },
      { name: "other", path: "/project/other/SKILL.md", enabled: true },
    ];
    const inventory = observedProjectSkills(
      {
        ...provider,
        workspaceSnapshots: [{ ...provider.workspaceSnapshots[0]!, skills }],
      },
      "/workspace/project-a",
    );
    expect(inventory.state).toBe("observed");
    expect(inventory.checkedAt).toBe(provider.workspaceSnapshots[0]!.checkedAt);
    expect(inventory.skills.map(({ skill, scope }) => [skill, scope])).toEqual([
      [skills[0], "environment"],
      [skills[1], "project"],
      [skills[2], "provider"],
    ]);
    expect(observedProjectSkills(provider, "/workspace/project-b").state).toBe("unobserved");
    expect(observedProjectSkills(provider, "/workspace/project-b").skills[0]?.scope).toBe(
      "provider",
    );
  });

  it("never assigns a fallback catalog's project scope to the selected project", () => {
    const inventory = observedProjectSkills(
      {
        ...provider,
        skills: [
          { name: "user", path: "/user/SKILL.md", scope: "user", enabled: true },
          {
            name: "different-project",
            path: "/elsewhere/SKILL.md",
            scope: "project",
            enabled: true,
          },
        ],
        workspaceSnapshots: [{ ...provider.workspaceSnapshots[0]!, slashCommandsPending: true }],
      },
      "/workspace/project-a",
    );
    expect(inventory.state).toBe("pending");
    expect(inventory.skills.map(({ skill, scope }) => [skill.name, scope])).toEqual([
      ["user", "environment"],
      ["different-project", "provider"],
    ]);
    const omitted = observedProjectSkills(
      { ...provider, catalogDigest: "new", loadedCatalogDigest: "old" },
      "/missing",
    );
    expect(omitted.skills).toEqual([]);
    expect(omitted.checkedAt).toBeNull();
  });

  it("does not treat OMP synthetic paths as file or project provenance", () => {
    const inventory = observedProjectSkills(
      {
        ...provider,
        driver: ProviderDriverKind.make("omp"),
        workspaceSnapshots: [
          {
            ...provider.workspaceSnapshots[0]!,
            skills: [
              { name: "review", path: "omp:skill:review", scope: "project", enabled: true },
              {
                name: "native",
                path: "/repo/.omp/skills/native/SKILL.md",
                scope: "project",
                enabled: true,
              },
            ],
          },
        ],
      },
      "/workspace/project-a",
    );
    expect(inventory.skills.map(({ scope, syntheticPath }) => [scope, syntheticPath])).toEqual([
      ["provider", true],
      ["project", false],
    ]);
  });

  it("retains each harness instance and explicitly represents an unreported harness", () => {
    const second = { ...provider, instanceId: ProviderInstanceId.make("codex-secondary") };
    const unsupported = { ...provider, driver: ProviderDriverKind.make("pi") };
    // oMLX runs Claude Code and is opt-in, so it is listed only when configured.
    const omlx = {
      ...provider,
      driver: ProviderDriverKind.make("omlx"),
      instanceId: ProviderInstanceId.make("omlx_studio"),
    };
    expect(
      projectCapabilityProviders([provider, second, unsupported, omlx]).map(
        ({ key, provider: entry }) => [key, entry?.driver],
      ),
    ).toEqual([
      [provider.instanceId, "codex"],
      [second.instanceId, "codex"],
      ["missing:claudeAgent", undefined],
      [omlx.instanceId, "omlx"],
      ["missing:omp", undefined],
    ]);
    expect(projectCapabilityProviders([provider]).map(({ key }) => key)).not.toContain(
      "missing:omlx",
    );
    expect(projectCapabilityProviders(null)).toEqual([]);
  });
});

describe("getProviderSkillsForSlashMenu", () => {
  it("shows one row when enabled skills share a name", () => {
    const skills = [
      {
        name: "babysit-pr",
        path: "/Users/matt/.codex/skills/babysit-pr/SKILL.md",
        enabled: true,
      },
      {
        name: "browser",
        path: "/Users/matt/.agents/skills/browser/SKILL.md",
        enabled: true,
      },
      {
        name: "babysit-pr",
        path: "/Users/matt/.agents/skills/babysit-pr/SKILL.md",
        enabled: true,
      },
    ];

    expect(getProviderSkillsForSlashMenu(skills, true).map((skill) => skill.name)).toEqual([
      "babysit-pr",
      "browser",
    ]);
  });

  it("keeps an enabled skill when a disabled duplicate appears first", () => {
    const enabledSkill = {
      name: "babysit-pr",
      path: "/Users/matt/.agents/skills/babysit-pr/SKILL.md",
      enabled: true,
    };
    const skills = [
      {
        name: "babysit-pr",
        path: "/Users/matt/.codex/skills/babysit-pr/SKILL.md",
        enabled: false,
      },
      enabledSkill,
    ];

    expect(getProviderSkillsForSlashMenu(skills, true)).toEqual([enabledSkill]);
  });
});

describe("activePromptChoices", () => {
  it("lists pins first, keeps a pin the provider dropped, and hides disabled skills", () => {
    const choices = activePromptChoices(
      ["Style", "gone"],
      [
        { name: "review", path: "/r/SKILL.md", enabled: true, description: "Review code" },
        { name: "style", path: "/s/SKILL.md", enabled: true },
        { name: "off", path: "/o/SKILL.md", enabled: false },
        // A disabled duplicate listed first does not hide the enabled one (same rule as the server).
        { name: "shared", path: "/off/SKILL.md", enabled: false },
        { name: "Shared", path: "/shared/SKILL.md", enabled: true, description: "Shared rule" },
      ],
    );
    expect(
      choices.map(({ name, pinned, available, description }) => [
        name,
        pinned,
        available,
        description,
      ]),
    ).toEqual([
      ["Style", true, true, undefined],
      ["gone", true, false, undefined],
      ["review", false, true, "Review code"],
      ["Shared", false, true, "Shared rule"],
    ]);
  });
});

describe("workspace provider snapshots", () => {
  it("uses the cwd snapshot after a provider session has populated it", () => {
    expect(resolveProviderSkillsForCwd(provider, "/workspace/project-a")).toEqual([
      { name: "project", path: "/workspace/project-a/SKILL.md", enabled: true },
    ]);
    expect(resolveProviderSlashCommandsForCwd(provider, "/workspace/project-a")).toEqual([
      { name: "project" },
    ]);
  });

  it("keeps the machine snapshot before this cwd has a provider snapshot", () => {
    expect(resolveProviderSkillsForCwd(provider, "/workspace/project-b")).toEqual(provider.skills);
    expect(resolveProviderSlashCommandsForCwd(provider, null)).toEqual(provider.slashCommands);
  });

  it("uses partial workspace skills and commands while keeping discovery retryable", () => {
    const partial = {
      ...provider,
      workspaceSnapshots: provider.workspaceSnapshots.map((snapshot) => ({
        ...snapshot,
        slashCommands: [{ name: "compact" }],
        slashCommandsPending: true,
      })),
    } satisfies ServerProvider;
    expect(resolveProviderSkillsForCwd(partial, "/workspace/project-a")).toEqual(
      provider.workspaceSnapshots[0]?.skills,
    );
    expect(resolveProviderSlashCommandsForCwd(partial, "/workspace/project-a")).toEqual([
      { name: "compact" },
    ]);
    expect(hasCompleteProviderWorkspaceSnapshot(partial, "/workspace/project-a")).toBe(false);
    expect(hasCompleteProviderWorkspaceSnapshot(provider, "/workspace/project-a")).toBe(true);
    expect(hasCompleteProviderWorkspaceSnapshot(provider, "/workspace/project-b")).toBe(false);
    expect(hasCompleteProviderWorkspaceSnapshot(undefined, "/workspace/project-a")).toBe(false);
    expect(hasCompleteProviderWorkspaceSnapshot(provider, null)).toBe(false);
  });

  it("lists a project's own models only for that project", () => {
    const projectModel = {
      slug: "uni/medium-gpt",
      name: "Medium GPT",
      isCustom: false,
      capabilities: null,
    } satisfies ServerProvider["models"][number];
    const withProjectModels = {
      ...provider,
      workspaceSnapshots: provider.workspaceSnapshots.map((snapshot) => ({
        ...snapshot,
        models: [projectModel],
      })),
    } satisfies ServerProvider;
    const providers = [provider, withProjectModels];

    expect(resolveProvidersForCwd(providers, "/workspace/project-a").map((p) => p.models)).toEqual([
      [],
      [projectModel],
    ]);
    expect(resolveProvidersForCwd(providers, "/workspace/project-a")[0]).toBe(provider);
    expect(resolveProvidersForCwd(providers, "/workspace/project-b")).toBe(providers);
  });
});

describe("provider workspace snapshot refresh atom", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const cwd = "/workspace/project-a";
  const environmentId = EnvironmentId.make("env");
  const withSnapshot = (
    checkedAt: string,
    slashCommandsPending?: boolean,
  ): ReadonlyArray<ServerProvider> => [
    {
      ...provider,
      workspaceSnapshots: [
        {
          ...provider.workspaceSnapshots[0]!,
          checkedAt,
          ...(slashCommandsPending ? { slashCommandsPending } : {}),
        },
      ],
    },
  ];
  const noSnapshot: ReadonlyArray<ServerProvider> = [{ ...provider, workspaceSnapshots: [] }];

  type Response = () =>
    | ReadonlyArray<ServerProvider>
    | null
    | Promise<ReadonlyArray<ServerProvider> | null>;

  function setup(
    initialProviders: ReadonlyArray<ServerProvider>,
    initialResponses?: Response[],
    // The client drops a reply whose provider changed while it was in flight.
    options?: { readonly droppedReplies?: number },
  ) {
    let droppedReplies = options?.droppedReplies ?? 0;
    const providersAtom = Atom.make<ReadonlyArray<ServerProvider> | null>(initialProviders);
    const responses: Response[] = [...(initialResponses ?? [])];
    const run = vi.fn(() =>
      Effect.promise(async () => (responses.shift() ?? (() => null))()).pipe(
        Effect.flatMap((providers) => {
          if (providers === null) return Effect.fail("offline");
          if (droppedReplies > 0) droppedReplies -= 1;
          else registry.set(providersAtom, providers);
          return Effect.succeed({ providers });
        }),
      ),
    );
    const family = createProviderWorkspaceSnapshotRefreshAtomFamily({
      providers: () => providersAtom,
      refreshProviders: { label: "refresh", run },
    });
    const registry = AtomRegistry.make();
    const atom = family({ environmentId, instanceId: provider.instanceId, cwd });
    const unmount = registry.mount(atom);
    return { registry, atom, family, providersAtom, responses, run, unmount };
  }

  it("scans a missing snapshot once and skips a repeat inside the TTL", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const { registry, atom, family, responses, run, unmount } = setup(noSnapshot);
    // A second composer on the same target shares the scan.
    registry.mount(family({ environmentId, instanceId: provider.instanceId, cwd }))();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(expect.anything(), {
      environmentId,
      input: { instanceId: provider.instanceId, cwd },
    });
    responses.push(() => withSnapshot("2026-01-01T00:00:00.000Z"));
    await vi.advanceTimersByTimeAsync(0);
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(1);
    unmount();
  });

  it.each(["already expired", "expires during discovery"])(
    "retries an unchanged catalog that %s after the short cooldown",
    async (expiry) => {
      const start = Date.parse("2026-01-01T00:05:00.000Z");
      vi.useFakeTimers({ now: expiry === "expires during discovery" ? start - 1 : start });
      const stale = withSnapshot("2026-01-01T00:00:00.000Z");
      const { registry, atom, responses, run, unmount } = setup(
        expiry === "expires during discovery"
          ? withSnapshot("2026-01-01T00:00:00.000Z", true)
          : stale,
        [
          () => {
            if (expiry === "expires during discovery") vi.setSystemTime(start + 1);
            return stale;
          },
        ],
      );
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(9_999);
      registry.refresh(atom);
      expect(run).toHaveBeenCalledTimes(1);
      responses.push(() => withSnapshot("2026-01-01T00:05:10.000Z"));
      await vi.advanceTimersByTimeAsync(1);
      registry.refresh(atom);
      expect(run).toHaveBeenCalledTimes(2);
      unmount();
    },
  );

  it("asks again at once when the client dropped a complete reply", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const scanned = withSnapshot("2026-01-01T00:00:00.000Z");
    const { registry, atom, run, unmount } = setup(noSnapshot, [() => scanned, () => scanned], {
      droppedReplies: 1,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(2);
    expect(isProviderWorkspaceSnapshotScanning(registry.get(atom))).toBe(false);
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(2);
    unmount();
  });

  it("keeps the TTL guard for a newly scanned catalog when the client clock is ahead", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T01:00:00.000Z") });
    const { registry, atom, run, unmount } = setup(withSnapshot("2026-01-01T00:00:00.000Z"), [
      () => withSnapshot("2026-01-01T00:01:00.000Z"),
    ]);
    await vi.advanceTimersByTimeAsync(10_000);
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("bounds retries when discovery repeatedly returns the same expired catalog", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:05:00.000Z") });
    const stale = withSnapshot("2026-01-01T00:00:00.000Z");
    const { registry, atom, run, unmount } = setup(stale, [() => stale, () => stale, () => stale]);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10_000);
    registry.refresh(atom);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10_000);
    registry.refresh(atom);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10_000);
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(3);
    unmount();
  });

  it("does not rescan a current snapshot, and rescans once it ages past the TTL", () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:01:00.000Z") });
    const { registry, atom, run, unmount } = setup(withSnapshot("2026-01-01T00:00:00.000Z"));
    expect(run).not.toHaveBeenCalled();
    vi.setSystemTime(Date.parse("2026-01-01T00:05:00.000Z"));
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("cools down a failed scan, then retries on its own while the scan stays pending", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const { registry, atom, run, unmount } = setup(withSnapshot("2026-01-01T00:00:00.000Z", true));
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    unmount();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["modelsPending", "skillsPending"] as const)(
    "rescans a current snapshot with %s",
    (pending) => {
      vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
      const [current] = withSnapshot("2026-01-01T00:00:00.000Z");
      const { run, unmount } = setup([
        {
          ...current!,
          workspaceSnapshots: current!.workspaceSnapshots!.map((snapshot) => ({
            ...snapshot,
            [pending]: true,
          })),
        },
      ]);
      expect(run).toHaveBeenCalledTimes(1);
      unmount();
    },
  );

  it("stops retrying after three failed scans until the TTL lapses", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const { registry, atom, run, unmount } = setup(withSnapshot("2026-01-01T00:00:00.000Z", true));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(3);
    registry.refresh(atom);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(Date.parse("2026-01-01T00:10:00.000Z"));
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(4);
    unmount();
  });

  it("reports skills loading while a missing snapshot is scanned, until it arrives", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const scanned = withSnapshot("2026-01-01T00:00:00.000Z");
    const { registry, atom, providersAtom, unmount } = setup(noSnapshot, [() => scanned]);
    expect(isProviderWorkspaceSnapshotScanning(registry.get(atom))).toBe(true);
    registry.set(providersAtom, scanned);
    await vi.advanceTimersByTimeAsync(0);
    expect(isProviderWorkspaceSnapshotScanning(registry.get(atom))).toBe(false);
    unmount();
  });

  it("stops reporting skills loading when the scan fails", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const { registry, atom, unmount } = setup(noSnapshot);
    expect(isProviderWorkspaceSnapshotScanning(registry.get(atom))).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(isProviderWorkspaceSnapshotScanning(registry.get(atom))).toBe(false);
    unmount();
  });

  it("keeps reporting skills loading while the scan returns a pending snapshot", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const pending = withSnapshot("2026-01-01T00:00:00.000Z", true);
    const { registry, atom, providersAtom, unmount } = setup(pending, [() => pending]);
    await vi.advanceTimersByTimeAsync(0);
    expect(isProviderWorkspaceSnapshotScanning(registry.get(atom))).toBe(true);
    registry.set(providersAtom, withSnapshot("2026-01-01T00:00:00.000Z"));
    expect(isProviderWorkspaceSnapshotScanning(registry.get(atom))).toBe(false);
    unmount();
  });

  it("stops retrying a pending snapshot until the server drops its catalog", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const { registry, atom, providersAtom, responses, run, unmount } = setup(
      withSnapshot("2026-01-01T00:00:00.000Z", true),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(3);
    expect(isProviderWorkspaceSnapshotScanning(registry.get(atom))).toBe(false);
    const updated = withSnapshot("2026-01-01T00:01:00.000Z");
    responses.push(() => updated);
    registry.set(providersAtom, noSnapshot);
    await vi.advanceTimersByTimeAsync(0);
    expect(registry.get(providersAtom)).toEqual(updated);
    expect(run).toHaveBeenCalledTimes(4);
    unmount();
  });

  it("does not report skills loading for a current snapshot", () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:01:00.000Z") });
    const { registry, atom, unmount } = setup(withSnapshot("2026-01-01T00:00:00.000Z"));
    expect(isProviderWorkspaceSnapshotScanning(registry.get(atom))).toBe(false);
    unmount();
  });

  it("does not retry on a timer when the failed scan left no pending snapshot", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const { registry, atom, run, unmount } = setup(noSnapshot);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(1);
    registry.refresh(atom);
    expect(run).toHaveBeenCalledTimes(2);
    unmount();
  });

  it("rescans at once when the server drops the snapshot, lifting TTL and cooldown", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const { registry, providersAtom, run, unmount } = setup(noSnapshot);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    registry.set(providersAtom, withSnapshot("2026-01-01T00:00:00.000Z"));
    expect(run).toHaveBeenCalledTimes(1);
    registry.set(providersAtom, noSnapshot);
    expect(run).toHaveBeenCalledTimes(2);
    unmount();
  });

  it("does not scan again when a scan fails after the last subscriber left", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { run, unmount } = setup(withSnapshot("2026-01-01T00:00:00.000Z", true), [
      async () => {
        await gate;
        return null;
      },
    ]);
    expect(run).toHaveBeenCalledTimes(1);
    unmount();
    await vi.advanceTimersByTimeAsync(0);
    release();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores provider updates that leave the snapshot status unchanged", () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:01:00.000Z") });
    const { registry, providersAtom, run, unmount } = setup(
      withSnapshot("2026-01-01T00:00:00.000Z"),
    );
    vi.setSystemTime(Date.parse("2026-01-01T00:06:00.000Z"));
    registry.set(providersAtom, withSnapshot("2026-01-01T00:00:00.000Z"));
    expect(run).not.toHaveBeenCalled();
    unmount();
  });
});

describe("native capability inventory", () => {
  it("distinguishes missing, empty, stale and offline inventory", () => {
    const inventory = {
      mcp: {
        coverage: "complete",
        authority: "codex-config",
        checkedAt: "2026-01-01T00:01:00.000Z",
        entries: [],
      },
      plugins: { coverage: "unsupported", authority: "none", checkedAt: null, entries: [] },
    } as const;
    const now = Date.parse("2026-01-01T00:02:00.000Z");
    expect(
      observedProjectCapabilities(inventory, true, now).map((group) => [
        group.coverage,
        group.stale,
      ]),
    ).toEqual([
      ["complete", false],
      ["unsupported", false],
    ]);
    expect(observedProjectCapabilities(undefined, true, now)[0]?.coverage).toBe("unknown");
    expect(observedProjectCapabilities(inventory, false, now)[0]?.stale).toBe(true);
    expect(observedProjectCapabilities(inventory, true, now + 300_000)[0]?.stale).toBe(true);
  });
});

describe("resolveEffectiveActivePrompts", () => {
  const projectA = ProjectId.make("project-a");
  const projectB = ProjectId.make("project-b");
  const serverSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    defaultActivePromptSkills: ["env-rule"],
    projectSettingsOverrides: {
      [projectA]: { defaultActivePromptSkills: ["project-rule"] },
    },
  };

  it("distinguishes thread overrides, empty overrides, project defaults, and environment defaults", () => {
    expect(
      resolveEffectiveActivePrompts({
        threadPins: undefined,
        serverSettings,
        projectId: projectA,
      }),
    ).toMatchObject({
      effective: ["project-rule"],
      hasThreadOverride: false,
      source: "project",
      defaultSource: "project",
    });

    expect(
      resolveEffectiveActivePrompts({
        threadPins: undefined,
        serverSettings,
        projectId: projectB,
      }),
    ).toMatchObject({
      effective: ["env-rule"],
      hasThreadOverride: false,
      source: "environment",
      defaultSource: "environment",
    });

    expect(
      resolveEffectiveActivePrompts({
        threadPins: [],
        serverSettings,
        projectId: projectA,
      }),
    ).toMatchObject({
      effective: [],
      hasThreadOverride: true,
      source: "thread",
    });

    expect(
      resolveEffectiveActivePrompts({
        threadPins: ["custom"],
        serverSettings,
        projectId: projectA,
      }),
    ).toMatchObject({
      effective: ["custom"],
      hasThreadOverride: true,
      source: "thread",
    });
  });

  it("opens Settings managers on the project's default provider, never a disabled one", () => {
    const provider = (instanceId: string, enabled = true) =>
      ({ instanceId: ProviderInstanceId.make(instanceId), enabled }) as ServerProvider;
    const providers = [provider("codex"), provider("claudeAgent"), provider("cursor", false)];
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt" },
      projectSettingsOverrides: {
        [projectA]: {
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "sonnet",
          },
        },
        [projectB]: {
          providerInstances: { [ProviderInstanceId.make("codex")]: { enabled: false } },
        },
      },
    } as ServerSettings;
    const resolve = (input: {
      readonly projectId: ProjectId | null;
      readonly chosen?: string;
      readonly thread?: string;
    }) =>
      resolveActivePromptsManagerProviders({
        threadInstanceId:
          input.thread === undefined ? undefined : ProviderInstanceId.make(input.thread),
        chosenInstanceId:
          input.chosen === undefined ? undefined : ProviderInstanceId.make(input.chosen),
        providers,
        serverSettings: settings,
        projectId: input.projectId,
      });
    expect(resolve({ projectId: projectA }).provider?.instanceId).toBe("claudeAgent");
    expect(resolve({ projectId: null }).provider?.instanceId).toBe("codex");
    // Disabled for this project: the environment default is skipped, not offered.
    const disabledHere = resolve({ projectId: projectB });
    expect(disabledHere.provider?.instanceId).toBe("claudeAgent");
    expect(disabledHere.available.map((entry) => entry.instanceId)).toEqual(["claudeAgent"]);
    expect(resolve({ projectId: projectA, chosen: "codex" }).provider?.instanceId).toBe("codex");
    expect(resolve({ projectId: projectA, chosen: "cursor" }).provider?.instanceId).toBe(
      "claudeAgent",
    );
    expect(resolve({ projectId: projectA, thread: "cursor" }).provider?.instanceId).toBe("cursor");
  });

  it("includes path and scope on activePromptChoices", () => {
    const choices = activePromptChoices(
      ["review", "missing"],
      [
        {
          name: "review",
          path: "/repo/.claude/skills/review/SKILL.md",
          scope: "project",
          enabled: true,
        },
        {
          name: "style",
          path: "/home/.claude/skills/style/SKILL.md",
          scope: "user",
          enabled: true,
        },
      ],
    );
    expect(choices).toEqual([
      {
        name: "review",
        description: undefined,
        path: "/repo/.claude/skills/review/SKILL.md",
        scope: "project",
        pinned: true,
        available: true,
      },
      {
        name: "missing",
        description: undefined,
        path: undefined,
        scope: undefined,
        pinned: true,
        available: false,
      },
      {
        name: "style",
        description: undefined,
        path: "/home/.claude/skills/style/SKILL.md",
        scope: "user",
        pinned: false,
        available: true,
      },
    ]);
  });
});

describe("environment skill catalog", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const claude = ProviderInstanceId.make("claudeAgent");
  const codex = ProviderInstanceId.make("codex");
  const omp = ProviderInstanceId.make("omp");
  const copyOf = (
    path: string,
    scope: ActivePromptCatalogCopy["scope"],
    listings: ReadonlyArray<readonly [ProviderInstanceId, string, boolean]>,
    description?: string,
  ): ActivePromptCatalogCopy => ({
    origin: "provider",
    id: `file:${path}`,
    path,
    scope,
    enabled: listings.some(([, , enabled]) => enabled),
    ...(description === undefined ? {} : { description }),
    instanceIds: listings.map(([instanceId]) => instanceId),
    listings: listings.map(([instanceId, name, enabled]) => ({ instanceId, name, path, enabled })),
  });
  const catalog = (pending: boolean): ActivePromptListSkillsResult => ({
    skills: [
      {
        name: "personal",
        copies: [
          copyOf(
            "/home/me/.claude/skills/personal/SKILL.md",
            "personal",
            [[claude, "personal", true]],
            "Mine",
          ),
        ],
      },
      {
        name: "agent-only",
        copies: [copyOf("omp:skill:agent-only", "other", [[omp, "agent-only", true]])],
      },
      {
        name: "off",
        copies: [copyOf("/x/off", "personal", [[codex, "off", false]])],
      },
      // One file Claude lists enabled and Codex turned off.
      {
        name: "mixed",
        copies: [
          copyOf("/home/me/.agents/skills/mixed/SKILL.md", "personal", [
            [codex, "mixed", false],
            [claude, "mixed", true],
          ]),
        ],
      },
    ],
    instances: [
      { instanceId: claude, status: "ready" },
      { instanceId: codex, status: "ready" },
      { instanceId: omp, status: pending ? "pending" : "ready" },
    ],
  });

  it("marks how each pin reaches the thread's provider and lists every enabled skill", () => {
    const choices = activePromptCatalogChoices({
      pinned: ["Personal", "agent-only", "nowhere"],
      catalog: catalog(false),
      instanceId: codex,
    });
    expect(choices.map((choice) => [choice.name, choice.pinned, choice.delivery])).toEqual([
      // T3 reads Claude's file for a Codex turn.
      ["personal", true, "elsewhere"],
      // Only OMP can read it; nothing else is tried for a Codex turn.
      ["agent-only", true, "missing"],
      ["nowhere", true, "missing"],
      ["mixed", false, "disabled"],
    ]);
    // Codex turned these off: not delivered, and shown apart from missing.
    expect(
      activePromptCatalogChoices({
        pinned: ["off", "mixed"],
        catalog: catalog(false),
        instanceId: codex,
      })
        .slice(0, 2)
        .map((choice) => [choice.delivery, choice.available]),
    ).toEqual([
      ["disabled", false],
      ["disabled", false],
    ]);
    expect(choices[0]).toMatchObject({
      description: "Mine",
      scope: "personal",
      instanceIds: [claude],
      available: true,
    });
    // On its own provider the same pin is its own; defaults count any provider listing it.
    expect(
      activePromptCatalogChoices({
        pinned: ["agent-only"],
        catalog: catalog(false),
        instanceId: omp,
      })[0]?.delivery,
    ).toBe("own");
    expect(
      activePromptCatalogChoices({ pinned: [], catalog: catalog(false), instanceId: null }).map(
        (choice) => [choice.name, choice.delivery],
      ),
    ).toEqual([
      ["personal", "own"],
      ["agent-only", "own"],
      ["mixed", "own"],
    ]);
  });

  it("selects a copy by its id and reads it through an instance that lists it enabled", () => {
    const [mixed] = activePromptCatalogChoices({
      pinned: ["mixed"],
      catalog: catalog(false),
      instanceId: null,
    });
    const copy = activePromptSelectedCopy(mixed, "file:/home/me/.agents/skills/mixed/SKILL.md");
    expect(copy?.id).toBe("file:/home/me/.agents/skills/mixed/SKILL.md");
    expect(activePromptSelectedCopy(mixed, "file:/gone")).toBe(mixed?.copy);
    // Codex lists it first but turned it off, so Claude reads it even on a Codex thread.
    expect(activePromptCopyInstance(copy, codex)).toBe(claude);
    expect(activePromptCopyInstance(copy, null)).toBe(claude);

    // Copy identity matching handles folder locators, symlinked paths, and resolved SKILL.md paths.
    const symlinkAndFolderCopy: ActivePromptCatalogCopy = {
      origin: "provider",
      id: "file:/repo/.agents/skills/review/SKILL.md",
      path: "/repo/.claude/skills/review/SKILL.md",
      scope: "project",
      enabled: true,
      instanceIds: [claude, codex],
      listings: [
        {
          instanceId: claude,
          name: "review",
          path: "/repo/.claude/skills/review/SKILL.md",
          enabled: false,
        },
        {
          instanceId: codex,
          name: "review",
          path: "/repo/.agents/skills/review",
          enabled: true,
        },
      ],
    };
    expect(
      activePromptCopyMatchesFilePath(symlinkAndFolderCopy, "/repo/.agents/skills/review/SKILL.md"),
    ).toBe(true);
    expect(
      activePromptCopyMatchesFilePath(symlinkAndFolderCopy, "/repo/.agents/skills/review"),
    ).toBe(true);
    expect(
      activePromptCopyMatchesFilePath(symlinkAndFolderCopy, "/repo/.claude/skills/review/SKILL.md"),
    ).toBe(true);
    expect(
      activePromptCopyMatchesFilePath(symlinkAndFolderCopy, "/repo/.claude/skills/review"),
    ).toBe(true);
    expect(
      activePromptCopyMatchesFilePath(
        symlinkAndFolderCopy,
        "/home/me/.agents/skills/review/SKILL.md",
      ),
    ).toBe(false);
    // Windows backslashes match forward-slash lexical ids.
    const winCopy: ActivePromptCatalogCopy = {
      origin: "provider",
      id: "file:C:\\repo\\.agents\\skills\\review\\SKILL.md",
      path: "C:\\repo\\.agents\\skills\\review/SKILL.md",
      scope: "project",
      enabled: true,
      instanceIds: [codex],
      listings: [
        {
          instanceId: codex,
          name: "review",
          path: "C:\\repo\\.agents\\skills\\review",
          enabled: true,
        },
      ],
    };
    expect(
      activePromptCopyMatchesFilePath(winCopy, "C:\\repo\\.agents\\skills\\review\\SKILL.md"),
    ).toBe(true);
  });

  it("keeps an older server's single-provider rows, and unpins after a delete as before", () => {
    const partial: ServerProvider = {
      ...provider,
      instanceId: codex,
      skills: [{ name: "global", path: "/home/me/.agents/skills/global", enabled: true }],
      workspaceSnapshots: [
        {
          cwd: "/repo",
          checkedAt: "2026-06-11T00:00:00.000Z",
          slashCommands: [],
          slashCommandsPending: true,
          skills: [
            { name: "zeta", path: "/repo/.agents/skills/zeta", enabled: true },
            { name: "alpha", path: "/repo/.agents/skills/alpha", enabled: true },
          ],
        },
      ],
    };
    const input = {
      pinned: ["gone"],
      catalog: null,
      providers: [partial],
      provider: partial,
      cwd: "/repo",
      instanceId: codex,
    };
    // Without the capability, a pin the provider does not list is missing even mid-scan, and
    // rows keep the provider's own order.
    expect(
      activePromptManagerChoices({ ...input, catalogCapability: false }).map((choice) => [
        choice.name,
        choice.delivery,
        choice.available,
      ]),
    ).toEqual([
      ["gone", "missing", false],
      ["zeta", "own", true],
      ["alpha", "own", true],
    ]);
    // With it, the same partial list cannot rule the pin out yet.
    expect(
      activePromptManagerChoices({ ...input, catalogCapability: true }).map((choice) => [
        choice.name,
        choice.delivery,
      ]),
    ).toEqual([
      ["gone", "unknown"],
      ["alpha", "own"],
      ["zeta", "own"],
    ]);
    expect(unpinsAfterActivePromptDelete(false, {})).toBe(true);
    expect(unpinsAfterActivePromptDelete(false, { remaining: "unknown" })).toBe(false);
    expect(unpinsAfterActivePromptDelete(false, { remaining: "some" })).toBe(false);
    expect(unpinsAfterActivePromptDelete(true, { remaining: "none" })).toBe(true);
    expect(unpinsAfterActivePromptDelete(true, { remaining: "some" })).toBe(false);
    expect(unpinsAfterActivePromptDelete(true, { remaining: "unknown" })).toBe(false);
    expect(unpinsAfterActivePromptDelete(true, {})).toBe(false);
  });

  it("does not call a pin missing while a list that may hold it is still being read", () => {
    const [nowhere] = activePromptCatalogChoices({
      pinned: ["nowhere"],
      catalog: catalog(true),
      instanceId: codex,
    });
    expect(nowhere).toMatchObject({ delivery: "unknown", available: true });
  });

  it("keeps parent-folder and worktree-source skills in an older server's complete snapshot", () => {
    const cwd = "/workspace/project-a";
    const snapshot = provider.workspaceSnapshots[0]!;
    const completed = {
      ...provider,
      workspaceSnapshots: [
        {
          ...snapshot,
          skills: [
            ...provider.skills,
            ...snapshot.skills,
            {
              name: "parent",
              path: "/workspace/.agents/skills/parent",
              scope: "repo",
              enabled: true,
            },
            {
              name: "source",
              path: "/checkout/.agents/skills/source",
              scope: "repo",
              enabled: true,
            },
          ],
        },
      ],
    };
    const local = localActivePromptCatalog(
      [completed, { ...provider, instanceId: claude, workspaceSnapshots: [] }],
      cwd,
    );
    expect(local.instances).toEqual([
      { instanceId: codex, status: "ready" },
      { instanceId: claude, status: "pending" },
    ]);
    expect(
      local.skills.map((skill) => [skill.name, skill.copies.map((copy) => copy.scope)]),
    ).toEqual([
      ["global", ["personal"]],
      ["parent", ["project"]],
      ["project", ["project"]],
      ["source", ["project"]],
    ]);
    const choices = activePromptManagerChoices({
      catalogCapability: false,
      catalog: null,
      pinned: ["parent", "source"],
      providers: [completed],
      provider: completed,
      cwd,
      instanceId: codex,
    });
    expect(choices.slice(0, 2).map(({ name, delivery }) => [name, delivery])).toEqual([
      ["parent", "own"],
      ["source", "own"],
    ]);
  });

  it("keeps unscoped provider health skills out of the machine catalog while it loads", () => {
    const launchSkills = [
      {
        name: "launch-project",
        path: "/repo/.opencode/skills/launch-project/SKILL.md",
        enabled: true,
      },
      {
        name: "known-project",
        path: "/repo/.opencode/skills/known-project/SKILL.md",
        enabled: true,
        scope: "project",
      },
      {
        name: "personal",
        path: "/home/me/.config/opencode/skills/personal/SKILL.md",
        enabled: true,
        scope: "user",
      },
    ];
    const initial = localActivePromptCatalog([{ ...provider, skills: launchSkills }], null);
    expect(initial.skills.map(({ name }) => name)).toEqual(["personal"]);
  });

  it.each(["slashCommandsPending", "modelsPending", "skillsPending"] as const)(
    "keeps held project skills in the folder that listed them (%s)",
    (pending) => {
      const cwd = "/workspace/project-a";
      const otherCwd = "/workspace/project-b";
      const skills = [
        { name: "launch-project", path: `${cwd}/SKILL.md`, enabled: true, scope: "repo" },
        { name: "personal", path: "/home/skills/personal/SKILL.md", enabled: true, scope: "user" },
        { name: "plugin", path: "/home/plugins/helper/SKILL.md", enabled: true, scope: "plugin" },
        { name: "system", path: "/system/skills/helper/SKILL.md", enabled: true, scope: "system" },
      ];
      const held = {
        ...provider,
        skills,
        workspaceSnapshots: [
          { ...provider.workspaceSnapshots[0]!, [pending]: true as const, skills },
          {
            cwd: otherCwd,
            checkedAt: provider.checkedAt,
            slashCommands: [],
            [pending]: true as const,
            skills,
          },
        ],
      };
      const local = (directory: string) =>
        localActivePromptCatalog([held], directory).skills.map(({ name }) => name);
      const shared = ["personal", "plugin", "system"];
      expect(local(cwd)).toEqual(["launch-project", ...shared]);
      expect(local(otherCwd)).toEqual(shared);
      expect(local("/workspace/not-yet-read")).toEqual(shared);
      expect(localActivePromptCatalog([held], cwd).instances[0]?.status).toBe("pending");
      const legacyChoices = (directory: string, pinned: ReadonlyArray<string> = []) =>
        activePromptManagerChoices({
          catalogCapability: false,
          catalog: null,
          pinned,
          providers: [held],
          provider: held,
          cwd: directory,
          instanceId: codex,
        });
      expect(legacyChoices(cwd, ["launch-project"])[0]).toMatchObject({
        name: "launch-project",
        pinned: true,
        available: true,
        delivery: "own",
      });
      expect(legacyChoices(otherCwd).map(({ name }) => name)).toEqual(shared);
    },
  );

  it.each([
    { pending: "slashCommandsPending", status: "ready" },
    { pending: "modelsPending", status: "ready" },
    { pending: "skillsPending", status: "pending" },
  ] as const)(
    "keeps an observed project skill outside cwd with $pending",
    ({ pending, status }) => {
      const cwd = "/workspace/project-a";
      const inherited = {
        name: "shared-project-skill",
        path: "/workspace/.agents/skills/shared/SKILL.md",
        scope: "project",
        enabled: true,
      };
      const scanned: ServerProvider = {
        ...provider,
        workspaceSnapshots: [
          {
            ...provider.workspaceSnapshots[0]!,
            skills: [inherited],
            skillsObservedInWorkspace: true,
            [pending]: true,
          },
        ],
      };
      const local = localActivePromptCatalog([scanned], cwd);
      expect(local.skills.map(({ name }) => name)).toEqual([inherited.name]);
      expect(local.instances[0]?.status).toBe(status);
    },
  );

  it("hides file mutations for managed skills even when an older preview offers them", () => {
    const oldPreview = { editable: true, deletable: true };
    expect(activePromptSkillFileActions({ managed: "plugin" }, oldPreview, true)).toEqual({
      editable: false,
      deletable: false,
    });
    expect(
      activePromptSkillFileActions(undefined, { ...oldPreview, managed: "builtIn" }, true),
    ).toEqual({ editable: false, deletable: false });
    expect(activePromptSkillFileActions(undefined, oldPreview, true)).toEqual(oldPreview);
    expect(activePromptSkillFileActions(undefined, oldPreview, false)).toEqual({
      editable: false,
      deletable: false,
    });
  });

  it("asks once more while lists are still being read, then settles", async () => {
    vi.useFakeTimers();
    const answers = [catalog(true), catalog(true), catalog(false)];
    const run = vi.fn(
      (_registry: unknown, _call: { readonly input: { readonly cwd: string | null } }) =>
        Effect.succeed(answers.shift()!),
    );
    const family = createActivePromptCatalogAtomFamily({ listSkills: { label: "list", run } });
    const registry = AtomRegistry.make();
    const atom = family({ environmentId: EnvironmentId.make("env"), cwd: "/repo" });
    const unmount = registry.mount(atom);
    try {
      expect(registry.get(atom)).toEqual({ catalog: null, loading: true, failed: false });
      await vi.advanceTimersByTimeAsync(0);
      // The follow-up answered pending too; nothing asks a third time on its own.
      expect(run).toHaveBeenCalledTimes(2);
      expect(run.mock.calls.map(([, call]) => call.input)).toEqual([
        { cwd: "/repo" },
        { cwd: "/repo", waitForPending: true },
      ]);
      expect(registry.get(atom)).toEqual({ catalog: catalog(true), loading: false, failed: false });
      registry.refresh(atom);
      // A refresh keeps showing the last answer until the new one arrives.
      expect(registry.get(atom)).toEqual({ catalog: catalog(true), loading: true, failed: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(registry.get(atom).catalog).toEqual(catalog(false));
      expect(run).toHaveBeenCalledTimes(3);
    } finally {
      unmount();
      registry.dispose();
    }
  });

  it("keeps held rows and only rechecks a settling catalog while the manager is open", async () => {
    vi.useFakeTimers();
    const plugin = {
      name: "plugin",
      path: "/home/me/.codex/plugin/SKILL.md",
      enabled: true,
      scope: "user",
    };
    const scopedProvider = { ...provider, skills: [{ ...provider.skills[0]!, scope: "user" }] };
    const claudeProvider = { ...provider, instanceId: claude, skills: [] };
    const providers = Atom.make<ReadonlyArray<ServerProvider>>([
      { ...provider, skills: [plugin] },
      { ...claudeProvider, skills: [{ ...plugin, name: "removed" }] },
    ]);
    const partial = {
      ...localActivePromptCatalog([scopedProvider, claudeProvider], null),
      instances: [
        { instanceId: codex, status: "pending" as const, retryAfterMs: 2_000 },
        { instanceId: claude, status: "ready" as const },
      ],
    };
    const ready = localActivePromptCatalog([scopedProvider, claudeProvider], null);
    const answers = [
      partial,
      {
        ...partial,
        instances: [
          { ...partial.instances[0]!, retryAfterMs: 5_000 },
          ...partial.instances.slice(1),
        ],
      },
      ready,
      partial,
    ];
    const run = vi.fn(() => Effect.succeed(answers.shift()!));
    const family = createActivePromptCatalogAtomFamily({
      listSkills: { label: "list", run },
      providers: () => providers,
    });
    const registry = AtomRegistry.make();
    const atom = family({ environmentId: EnvironmentId.make("env"), cwd: null });
    const close = registry.mount(atom);
    try {
      expect(registry.get(atom).catalog?.skills.map(({ name }) => name)).toEqual([
        "plugin",
        "removed",
      ]);
      await vi.advanceTimersByTimeAsync(0);
      expect(run).toHaveBeenCalledTimes(1);
      expect(registry.get(atom).catalog?.skills.map(({ name }) => name)).toEqual([
        "global",
        "plugin",
      ]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(run).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(registry.get(atom).catalog).toEqual(ready);

      registry.set(atom, ACTIVE_PROMPT_CATALOG_REFRESH);
      await vi.advanceTimersByTimeAsync(0);
      expect(registry.get(atom).catalog?.instances[0]?.status).toBe("pending");
      close();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(run).toHaveBeenCalledTimes(4);
    } finally {
      close();
      registry.dispose();
    }
  });

  it("rereads a warm open catalog when the provider publishes a skill invalidation", async () => {
    vi.useFakeTimers();
    const acpProvider: ServerProvider = {
      ...provider,
      instanceId: ProviderInstanceId.make("acpRegistry"),
      driver: ProviderDriverKind.make("acpRegistry"),
      workspaceSnapshots: [],
      skills: [],
    };
    const providers = Atom.make<ReadonlyArray<ServerProvider>>([provider, acpProvider]);
    const run = vi.fn(() => Effect.succeed(catalog(false)));
    const family = createActivePromptCatalogAtomFamily({
      listSkills: { label: "list", run },
      providers: () => providers,
    });
    const registry = AtomRegistry.make();
    const atom = family({ environmentId: EnvironmentId.make("env"), cwd: "/repo" });
    const close = registry.mount(atom);
    try {
      await vi.advanceTimersByTimeAsync(0);
      const health = { ...provider, checkedAt: "2026-11-23T09:00:00Z" };
      registry.set(providers, [health, acpProvider]);
      await vi.advanceTimersByTimeAsync(0);
      expect(run).toHaveBeenCalledTimes(1);
      const rescan = { ...health, workspaceRescannedAt: "2026-11-23T09:01:00Z" };
      registry.set(providers, [rescan, acpProvider]);
      await vi.advanceTimersByTimeAsync(0);
      expect(run).toHaveBeenCalledTimes(2);
      registry.set(providers, [
        rescan,
        { ...acpProvider, skills: [{ name: "live", enabled: true, path: "acp:skill:live" }] },
      ]);
      await vi.advanceTimersByTimeAsync(0);
      expect(run).toHaveBeenCalledTimes(3);
    } finally {
      close();
      registry.dispose();
    }
  });

  it("rereads every list once when asked to refresh, then reads as usual", async () => {
    vi.useFakeTimers();
    const run = vi.fn(
      (
        _registry: unknown,
        _call: { readonly input: { readonly cwd: string | null; readonly refresh?: boolean } },
      ) => Effect.succeed(catalog(false)),
    );
    const family = createActivePromptCatalogAtomFamily({ listSkills: { label: "list", run } });
    const registry = AtomRegistry.make();
    const atom = family({ environmentId: EnvironmentId.make("env"), cwd: "/repo" });
    const unmount = registry.mount(atom);
    try {
      await vi.advanceTimersByTimeAsync(0);
      registry.set(atom, ACTIVE_PROMPT_CATALOG_REFRESH);
      await vi.advanceTimersByTimeAsync(0);
      registry.refresh(atom);
      await vi.advanceTimersByTimeAsync(0);
      expect(run.mock.calls.map(([, call]) => call.input)).toEqual([
        { cwd: "/repo" },
        { cwd: "/repo", refresh: true },
        { cwd: "/repo" },
      ]);
    } finally {
      unmount();
      registry.dispose();
    }
  });

  it("keeps the last catalog when a refresh fails", async () => {
    vi.useFakeTimers();
    const answers: Array<ActivePromptListSkillsResult | null> = [catalog(false), null];
    const run = vi.fn(() => {
      const answer = answers.shift();
      return answer ? Effect.succeed(answer) : Effect.fail("offline");
    });
    const family = createActivePromptCatalogAtomFamily({ listSkills: { label: "list", run } });
    const registry = AtomRegistry.make();
    const atom = family({ environmentId: EnvironmentId.make("env"), cwd: null });
    const unmount = registry.mount(atom);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(registry.get(atom).catalog).toEqual(catalog(false));
      registry.refresh(atom);
      await vi.advanceTimersByTimeAsync(0);
      expect(registry.get(atom)).toEqual({ catalog: catalog(false), loading: false, failed: true });
    } finally {
      unmount();
      registry.dispose();
    }
  });
});
