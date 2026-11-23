import "~/index.css";
import {
  type ActivePromptListSkillsResult,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  ThreadInstructionsReadError,
  type ServerProviderSkill,
  type ThreadInstructionsReadResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const environmentId = EnvironmentId.make("env-active-prompts");
const projectId = ProjectId.make("proj-active-prompts");
const threadId = ThreadId.make("thread-active-prompts");
const instanceId = ProviderInstanceId.make("claudeAgent");
const isThreadInstructionsReadError = Schema.is(ThreadInstructionsReadError);

const instructionText = "# Runtime metadata\n\n  Use the environment for this thread.";
const instructions = {
  source: "resolved-settings",
  driver: ProviderDriverKind.make("claudeAgent"),
  sections: [
    {
      id: "runtime-info",
      channel: "system-prompt-append",
      conditions: ["always"],
      text: instructionText,
      utf8Bytes: 58,
    },
  ],
} satisfies ThreadInstructionsReadResult;

const state = vi.hoisted(() => ({
  threadInstructionsRead: false,
  threadPins: undefined as ReadonlyArray<string> | undefined,
  envDefaults: [] as ReadonlyArray<string>,
  projectDefaults: undefined as ReadonlyArray<string> | undefined,
  projectDisabledProviders: [] as ReadonlyArray<ProviderInstanceId>,
  skills: [] as ReadonlyArray<ServerProviderSkill>,
  skillBodies: {} as Record<string, { raw: string; body: string; filePath: string }>,
  setActivePromptsCalls: [] as Array<ReadonlyArray<string> | null>,
  updateSettingsCalls: [] as Array<unknown>,
  writeSkillCalls: [] as Array<{ skillName: string; expectedRevision: string; content: string }>,
  createSkillCalls: [] as Array<{ name: string; scope: string; body: string }>,
  catalogCapability: false,
  extraProviders: [] as Array<Record<string, unknown>>,
  readSkillCalls: [] as Array<{ instanceId: string; skillName: string }>,
  deleteSkillCalls: [] as Array<{
    skillName: string;
    expectedFileId?: string;
    expectedRevision?: string;
  }>,
  catalogAnswer: undefined as
    | {
        promise: Promise<unknown>;
        resolve: (value: unknown) => void;
        reject: (error: unknown) => void;
      }
    | undefined,
  catalogResponses: [] as Array<
    | { readonly ok: true; readonly value: ActivePromptListSkillsResult }
    | { readonly ok: false; readonly error: Error }
  >,
  instructionsResponses: [] as Array<ThreadInstructionsReadResult | ThreadInstructionsReadError>,
}));

function setup(overrides?: {
  threadInstructionsRead?: boolean;
  threadPins?: ReadonlyArray<string> | undefined;
  envDefaults?: ReadonlyArray<string>;
  projectDefaults?: ReadonlyArray<string> | undefined;
  projectDisabledProviders?: ReadonlyArray<ProviderInstanceId>;
}) {
  state.threadInstructionsRead = overrides?.threadInstructionsRead ?? false;
  state.threadPins = overrides?.threadPins;
  state.envDefaults = overrides?.envDefaults ?? [];
  state.projectDefaults = overrides?.projectDefaults;
  state.projectDisabledProviders = overrides?.projectDisabledProviders ?? [];
  state.skills = [
    {
      name: "review",
      description: "Check edge cases and tests",
      path: "/repo/.claude/skills/review/SKILL.md",
      scope: "project",
      enabled: true,
    },
    {
      name: "concise",
      description: "Keep replies short",
      path: "/home/.claude/skills/concise/SKILL.md",
      scope: "user",
      enabled: true,
    },
  ];
  state.skillBodies = {
    review: {
      raw: "---\nname: review\ndescription: Check edge cases and tests\n---\n\nAlways verify edge cases.",
      body: "Always verify edge cases.",
      filePath: "/repo/.claude/skills/review/SKILL.md",
    },
    concise: {
      raw: "---\nname: concise\n---\n\nKeep answers brief.",
      body: "Keep answers brief.",
      filePath: "/home/.claude/skills/concise/SKILL.md",
    },
  };
  state.setActivePromptsCalls = [];
  state.updateSettingsCalls = [];
  state.writeSkillCalls = [];
  state.createSkillCalls = [];
  state.catalogCapability = false;
  state.extraProviders = [];
  state.readSkillCalls = [];
  state.deleteSkillCalls = [];
  state.catalogAnswer = undefined;
  state.catalogResponses = [];
  state.instructionsResponses = [];
}

vi.mock(import("~/state/entities"), () => ({
  useQuietThreadShell: (() => ({
    id: threadId,
    environmentId,
    projectId,
    providerInstanceId: instanceId,
    source: state.threadPins === undefined ? {} : { activePromptSkills: state.threadPins },
  })) as never,
  useServerConfigs: (() =>
    new Map([
      [
        environmentId,
        {
          environment: {
            capabilities: {
              activePrompts: true,
              activePromptsManage: true,
              activePromptsCatalog: state.catalogCapability,
              threadInstructionsRead: state.threadInstructionsRead,
            },
          },
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            activePromptsEnabled: true,
            defaultActivePromptSkills: [...state.envDefaults],
            projectSettingsOverrides:
              state.projectDefaults === undefined && state.projectDisabledProviders.length === 0
                ? {}
                : {
                    [projectId]: {
                      ...(state.projectDefaults === undefined
                        ? {}
                        : { defaultActivePromptSkills: [...state.projectDefaults] }),
                      ...(state.projectDisabledProviders.length === 0
                        ? {}
                        : {
                            providerInstances: Object.fromEntries(
                              state.projectDisabledProviders.map((id) => [id, { enabled: false }]),
                            ),
                          }),
                    },
                  },
          },
        },
      ],
    ])) as never,
}));

vi.mock(import("~/state/environments"), () => ({
  useEnvironmentProviders: (() =>
    new Map([
      [
        environmentId,
        [
          {
            instanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            installed: true,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-11-22T00:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: state.skills.filter(({ scope }) => scope !== "project"),
            workspaceSnapshots: [
              {
                cwd: "/repo",
                checkedAt: "2026-11-22T00:00:00.000Z",
                slashCommands: [],
                skills: state.skills,
              },
            ],
          },
          ...state.extraProviders,
        ],
      ],
    ])) as never,
}));

vi.mock(import("~/state/session"), () => ({
  useEnvironmentScope: () => true,
}));

vi.mock(import("./useProviderWorkspaceSnapshotRefresh"), () => ({
  useProviderWorkspaceSnapshotRefresh: () => ({ refresh: () => {}, scanning: false }),
}));

vi.mock(import("~/components/ChatMarkdown"), (() => ({
  default: ({ text }: { text: string }) => <div data-testid="markdown-preview">{text}</div>,
})) as never);

vi.mock(import("~/state/threads"), (() => ({
  threadEnvironment: { setActivePrompts: "setActivePrompts" },
})) as never);

vi.mock(import("~/state/server"), (async () => {
  const Effect = await import("effect/Effect");
  return {
    serverEnvironment: {
      // A real command, so the catalog flows through the shared atom as in the app.
      listActivePromptSkills: {
        label: "list",
        run: () => {
          const queued = state.catalogResponses.shift();
          if (queued !== undefined) {
            return queued.ok ? Effect.succeed(queued.value) : Effect.fail(queued.error);
          }
          return Effect.promise(() => {
            state.catalogAnswer ??= Promise.withResolvers<unknown>();
            return state.catalogAnswer.promise;
          });
        },
      },
      updateSettings: "updateSettings",
      readThreadInstructions: {
        label: "read",
        permissionAtom: () => Atom.make(true),
        run: () => {
          const next = state.instructionsResponses.shift() ?? instructions;
          return isThreadInstructionsReadError(next) ? Effect.fail(next) : Effect.succeed(next);
        },
      },
      readActivePromptSkill: "readActivePromptSkill",
      writeActivePromptSkill: "writeActivePromptSkill",
      createActivePromptSkill: "createActivePromptSkill",
      deleteActivePromptSkill: "deleteActivePromptSkill",
    },
  };
}) as never);

vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: ((command: unknown) => async (target: { input: Record<string, unknown> }) => {
    if (command === "setActivePrompts") {
      state.setActivePromptsCalls.push(target.input.skillNames as ReadonlyArray<string> | null);
      return { _tag: "Success", value: { sequence: 1 } };
    }
    if (command === "updateSettings") {
      state.updateSettingsCalls.push(target.input.patch);
      return { _tag: "Success", value: {} };
    }
    if (command === "readActivePromptSkill") {
      const name = String(target.input.skillName);
      state.readSkillCalls.push({ instanceId: String(target.input.instanceId), skillName: name });
      const entry =
        state.skillBodies[`${String(target.input.instanceId)}:${name}`] ?? state.skillBodies[name];
      if (!entry) {
        return {
          _tag: "Success",
          value: {
            found: false,
            name,
            filePath: null,
            editable: false,
            deletable: false,
            rawContent: null,
            body: null,
            truncated: false,
            unavailableReason: "missing",
          },
        };
      }
      return {
        _tag: "Success",
        value: {
          found: true,
          name,
          filePath: entry.filePath,
          editable: true,
          deletable: true,
          rawContent: entry.raw,
          body: entry.body,
          truncated: false,
          revision: `rev:${name}`,
          fileId: `fid:${name}`,
        },
      };
    }
    if (command === "writeActivePromptSkill") {
      const skillName = String(target.input.skillName);
      const content = String(target.input.content);
      const expectedRevision = String(target.input.expectedRevision);
      state.writeSkillCalls.push({ skillName, expectedRevision, content });
      return {
        _tag: "Success",
        value: {
          filePath: state.skillBodies[skillName]?.filePath ?? "",
          body: content,
          revision: "rev:saved",
        },
      };
    }
    if (command === "createActivePromptSkill") {
      const name = String(target.input.name);
      const scope = String(target.input.scope);
      const body = String(target.input.body);
      state.createSkillCalls.push({ name, scope, body });
      // The server creates the skill under the provider's name for it.
      const created = name.toLowerCase().replaceAll(" ", "-");
      return {
        _tag: "Success",
        value: {
          name: created,
          filePath: `/repo/.claude/skills/${created}/SKILL.md`,
          scope,
          discovered: true,
        },
      };
    }
    if (command === "deleteActivePromptSkill") {
      state.deleteSkillCalls.push({
        skillName: String(target.input.skillName),
        ...(target.input.expectedFileId === undefined
          ? {}
          : { expectedFileId: String(target.input.expectedFileId) }),
        ...(target.input.expectedRevision === undefined
          ? {}
          : { expectedRevision: String(target.input.expectedRevision) }),
      });
      return { _tag: "Success", value: { deleted: true, filePath: "" } };
    }
    return { _tag: "Success", value: { deleted: true, filePath: "" } };
  }) as never,
}));

import { act, render } from "../../../test/render";
import { ActivePromptsControl } from "./ActivePromptsControl";

it("shows clear Off/On status, previews and edits content, and manages defaults without closing", async () => {
  await page.viewport(1200, 800);
  setup({ projectDefaults: ["review"] });
  // Trigger + modal tests do not depend on TanStack Router routes.
  await using screen = await render(
    <ActivePromptsControl
      environmentId={environmentId}
      threadId={threadId}
      projectId={projectId}
      projectName="Demo"
      gitCwd="/repo"
    />,
    { router: false },
  );

  // Trigger displays the inherited project prompt and explicit "1 on" status pill.
  const trigger = screen.getByRole("button", { name: "Active prompts" });
  await expect.element(trigger.getByText("review")).toBeVisible();
  await expect.element(trigger.getByText("1 on")).toBeVisible();

  // Open manager modal: active and available prompts are separated, and preview loads automatically.
  await userEvent.click(trigger);
  await expect
    .element(page.getByText("Inherited from project defaults. Applied to every turn."))
    .toBeVisible();
  await expect.element(page.getByText("Active (1)")).toBeVisible();
  await expect.element(page.getByText("Available (1)")).toBeVisible();
  await expect.element(page.getByTestId("markdown-preview")).toBeVisible();
  expect(page.getByTestId("markdown-preview").element().textContent).toContain(
    "Always verify edge cases.",
  );

  // Flipping a switch enables the second prompt and keeps the dialog open.
  await act(async () => {
    (page.getByRole("switch", { name: "Enable concise" }).element() as HTMLElement).click();
  });
  expect(state.setActivePromptsCalls).toEqual([["review", "concise"]]);
  await expect.element(page.getByRole("dialog")).toBeVisible();

  // Editing and saving updates the skill file via RPC.
  await userEvent.click(page.getByRole("button", { name: "Edit" }));
  const editor = page.getByRole("textbox", { name: "Prompt markdown content" });
  await userEvent.clear(editor);
  await userEvent.type(editor, "Updated standing instructions.");
  await userEvent.click(page.getByRole("button", { name: "Save" }));
  // The save names the revision it was read at, so the server refuses a file changed since.
  expect(state.writeSkillCalls).toEqual([
    {
      skillName: "review",
      expectedRevision: "rev:review",
      content: "Updated standing instructions.",
    },
  ]);

  // Deleting sends the previewed fileId and updated revision so in-place edits fail with conflict.
  await userEvent.click(page.getByRole("button", { name: "Delete prompt" }));
  await userEvent.click(page.getByRole("button", { name: "Delete", exact: true }));
  expect(state.deleteSkillCalls).toEqual([
    {
      skillName: "review",
      expectedFileId: "fid:review",
      expectedRevision: "rev:saved",
    },
  ]);

  // Creating a new prompt writes via createSkill and enables it under the name the server returned.
  await userEvent.click(page.getByRole("button", { name: "New" }));
  await userEvent.type(page.getByLabelText("Name"), "Security Audit");
  await expect.element(page.getByText(".claude/skills/security-audit/SKILL.md")).toBeVisible();
  await userEvent.type(page.getByLabelText("Instructions (Markdown)"), "Check auth boundaries.");
  await userEvent.click(page.getByRole("button", { name: "Create prompt" }));
  expect(state.createSkillCalls).toEqual([
    { name: "Security Audit", scope: "project", body: "Check auth boundaries." },
  ]);
  expect(state.setActivePromptsCalls.at(-1)).toEqual(["review", "security-audit"]);

  // Switching to Project defaults tab lets the user save project-level defaults.
  await userEvent.click(page.getByRole("tab", { name: /Project defaults/ }));
  await act(async () => {
    (page.getByRole("switch", { name: "Enable concise" }).element() as HTMLElement).click();
  });
  expect(state.updateSettingsCalls).toEqual([
    {
      projectSettingsOverrides: {
        [projectId]: { defaultActivePromptSkills: ["review", "concise"] },
      },
    },
  ]);
});

it("lists every provider's skills on all tabs once the server answers, and reads the copy picked", async () => {
  await page.viewport(1200, 800);
  setup({ threadPins: ["review"] });
  const codex = ProviderInstanceId.make("codex");
  state.catalogCapability = true;
  state.extraProviders = [
    {
      instanceId: codex,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-22T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    },
  ];
  state.skillBodies = {
    ...state.skillBodies,
    "codex:review": {
      raw: "Personal review.",
      body: "Personal review.",
      filePath: "/home/.agents/skills/review/SKILL.md",
    },
  };
  const listing = (id: ProviderInstanceId, name: string, path: string) => ({
    instanceId: id,
    name,
    path,
    enabled: true,
  });
  const copy = (
    id: ProviderInstanceId,
    name: string,
    path: string,
    scope: "project" | "personal",
  ) => ({
    origin: "provider" as const,
    id: `file:${path}`,
    path,
    scope,
    enabled: true,
    instanceIds: [id],
    listings: [listing(id, name, path)],
  });
  const answer: ActivePromptListSkillsResult = {
    skills: [
      {
        name: "personal-only",
        copies: [
          copy(codex, "personal-only", "/home/.agents/skills/personal-only/SKILL.md", "personal"),
        ],
      },
      {
        name: "review",
        copies: [
          copy(codex, "review", "/home/.agents/skills/review/SKILL.md", "personal"),
          copy(instanceId, "review", "/repo/.claude/skills/review/SKILL.md", "project"),
        ],
      },
    ],
    instances: [
      { instanceId, status: "ready" },
      { instanceId: codex, status: "ready" },
    ],
  };
  await using screen = await render(
    <ActivePromptsControl
      environmentId={environmentId}
      threadId={threadId}
      projectId={projectId}
      projectName="Demo"
      gitCwd="/repo"
    />,
    { router: false },
  );
  await userEvent.click(screen.getByRole("button", { name: "Active prompts" }));
  // Before the answer the client's own lists stand in, still loading.
  await expect.element(page.getByText(/still loading/)).toBeVisible();
  expect(page.getByText("personal-only").elements()).toHaveLength(0);

  await act(async () => {
    state.catalogAnswer?.resolve(answer);
  });
  await expect.element(page.getByText("Skills from 2 providers")).toBeVisible();
  // A skill only Codex lists reaches this Claude thread through T3.
  await expect.element(page.getByText("personal-only")).toBeVisible();
  // The thread's own copy is shown first, read through its own provider.
  await expect.element(page.getByText("Copies (2)")).toBeVisible();
  await vi.waitFor(() =>
    expect(state.readSkillCalls.at(-1)).toEqual({ instanceId, skillName: "review" }),
  );

  // Picking the other copy reads that file through the provider listing it.
  await userEvent.click(page.getByRole("button", { name: /\/home\/\.agents\/skills\/review/ }));
  await vi.waitFor(() =>
    expect(state.readSkillCalls.at(-1)).toEqual({ instanceId: codex, skillName: "review" }),
  );
  await expect.element(page.getByTestId("markdown-preview")).toHaveTextContent("Personal review.");

  // Defaults tabs list the same environment catalog.
  for (const tab of [/Project defaults/, /Environment defaults/]) {
    await userEvent.click(page.getByRole("tab", { name: tab }));
    await expect.element(page.getByRole("option", { name: /personal-only/ })).toBeVisible();
  }

  // A failed refresh after an earlier load keeps the list and says so next to Retry.
  state.catalogResponses = [{ ok: false, error: new Error("refresh failed") }];
  await userEvent.click(page.getByRole("button", { name: "Refresh skills" }));
  await expect.element(page.getByText(/Could not refresh/)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect.element(page.getByRole("option", { name: /personal-only/ })).toBeVisible();
});

it("marks a provider-disabled pin as Off rather than Missing on the control and detail header", async () => {
  await page.viewport(1200, 800);
  setup({ threadPins: ["off-skill"] });
  const codex = ProviderInstanceId.make("codex");
  state.catalogCapability = true;
  state.skills = [
    {
      name: "off-skill",
      description: "Turned off in Claude",
      path: "/home/.agents/skills/off-skill/SKILL.md",
      scope: "user",
      enabled: false,
    },
  ];
  state.extraProviders = [
    {
      instanceId: codex,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-22T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [
        {
          name: "off-skill",
          description: "Turned off in Claude",
          path: "/home/.agents/skills/off-skill/SKILL.md",
          scope: "user",
          enabled: true,
        },
      ],
    },
  ];
  state.skillBodies = {
    "codex:off-skill": {
      raw: "Off skill body.",
      body: "Off skill body.",
      filePath: "/home/.agents/skills/off-skill/SKILL.md",
    },
  };
  state.catalogResponses = [
    {
      ok: true,
      value: {
        skills: [
          {
            name: "off-skill",
            copies: [
              {
                origin: "provider",
                id: "file:/home/.agents/skills/off-skill/SKILL.md",
                path: "/home/.agents/skills/off-skill/SKILL.md",
                scope: "personal",
                enabled: true,
                instanceIds: [instanceId, codex],
                listings: [
                  {
                    instanceId,
                    name: "off-skill",
                    path: "/home/.agents/skills/off-skill/SKILL.md",
                    enabled: false,
                  },
                  {
                    instanceId: codex,
                    name: "off-skill",
                    path: "/home/.agents/skills/off-skill/SKILL.md",
                    enabled: true,
                  },
                ],
              },
            ],
          },
        ],
        instances: [
          { instanceId, status: "ready" },
          { instanceId: codex, status: "ready" },
        ],
      },
    },
  ];
  await using screen = await render(
    <ActivePromptsControl
      environmentId={environmentId}
      threadId={threadId}
      projectId={projectId}
      projectName="Demo"
      gitCwd="/repo-off"
    />,
    { router: false },
  );

  // Trigger shows "1 on" without a warning missing-count badge.
  const trigger = screen.getByRole("button", { name: "Active prompts" });
  await expect.element(trigger.getByText("1 on")).toBeVisible();
  expect(trigger.getByText("1", { exact: true }).elements()).toHaveLength(0);

  await userEvent.click(trigger);
  await expect.element(page.getByText("Skills from 2 providers")).toBeVisible();
  expect(page.getByText("1 missing").elements()).toHaveLength(0);
  const heading = page.getByRole("heading", { name: "off-skill" });
  await expect.element(heading).toBeVisible();
  // Detail header badge says Off, never Missing.
  const headerBadges = heading.element().parentElement?.textContent ?? "";
  expect(headerBadges).toContain("Off");
  expect(headerBadges).not.toContain("Missing");
});

it("builds the pending local catalog from every globally enabled provider and matches selection case-insensitively", async () => {
  await page.viewport(1200, 800);
  const codex = ProviderInstanceId.make("codex");
  setup({ projectDisabledProviders: [codex] });
  state.catalogCapability = true;
  state.extraProviders = [
    {
      instanceId: codex,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-22T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [
        {
          name: "codex-only",
          description: "From a provider disabled on this project",
          path: "/home/.agents/skills/codex-only/SKILL.md",
          scope: "user",
          enabled: true,
        },
      ],
    },
  ];
  await using screen = await render(
    <ActivePromptsControl
      environmentId={environmentId}
      threadId={threadId}
      projectId={projectId}
      projectName="Demo"
      gitCwd="/repo-parity"
    />,
    { router: false },
  );

  await userEvent.click(screen.getByRole("button", { name: "Active prompts" }));
  // Before the server catalog answers, globally enabled codex still contributes to the local catalog.
  await expect.element(page.getByRole("option", { name: /codex-only/ })).toBeVisible();

  // Select "concise" locally, then resolve a server catalog whose casing is "Concise" after "alpha".
  await userEvent.click(page.getByRole("button", { name: /^concise\b/ }));
  await expect.element(page.getByRole("heading", { name: "concise" })).toBeVisible();

  await act(async () => {
    state.catalogAnswer?.resolve({
      skills: [
        {
          name: "alpha",
          copies: [
            {
              origin: "provider",
              id: "file:/repo/.claude/skills/alpha/SKILL.md",
              path: "/repo/.claude/skills/alpha/SKILL.md",
              scope: "project",
              enabled: true,
              instanceIds: [instanceId],
              listings: [
                {
                  instanceId,
                  name: "alpha",
                  path: "/repo/.claude/skills/alpha/SKILL.md",
                  enabled: true,
                },
              ],
            },
          ],
        },
        {
          name: "Concise",
          copies: [
            {
              origin: "provider",
              id: "file:/home/.claude/skills/concise/SKILL.md",
              path: "/home/.claude/skills/concise/SKILL.md",
              scope: "personal",
              enabled: true,
              instanceIds: [instanceId],
              listings: [
                {
                  instanceId,
                  name: "Concise",
                  path: "/home/.claude/skills/concise/SKILL.md",
                  enabled: true,
                },
              ],
            },
          ],
        },
      ],
      instances: [
        { instanceId, status: "ready" },
        { instanceId: codex, status: "ready" },
      ],
    } satisfies ActivePromptListSkillsResult);
  });

  // Selection follows the normalised skill key instead of resetting to "alpha".
  await expect.element(page.getByRole("heading", { name: "Concise" })).toBeVisible();
});

it("shows T3 instructions in the thread detail pane and clears selection on scope changes", async () => {
  await page.viewport(1200, 800);
  setup({ threadInstructionsRead: true });
  // The manager is mounted by the thread control without using a route.
  await using screen = await render(
    <ActivePromptsControl
      environmentId={environmentId}
      threadId={threadId}
      projectId={projectId}
      projectName="Demo"
      gitCwd="/repo"
    />,
    { router: false },
  );
  await userEvent.click(screen.getByRole("button", { name: "Active prompts" }));
  const t3 = page.getByRole("region", { name: "T3", exact: true });
  await expect.element(t3.getByText("1 section · 58 B")).toBeVisible();
  await expect.element(t3.getByText("Based on settings for the next session.")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: /^review\b/ }));
  await vi.waitFor(() => expect(state.readSkillCalls.at(-1)?.skillName).toBe("review"));
  state.readSkillCalls = [];
  await userEvent.click(t3.getByRole("button", { name: /Agent runtime/ }));
  await expect.element(page.getByRole("heading", { name: "Agent runtime" })).toBeVisible();
  expect(page.getByRole("option", { selected: true }).elements()).toHaveLength(0);
  expect(state.readSkillCalls).toEqual([]);
  await expect.element(page.getByText("System prompt addition")).toBeVisible();
  expect(page.getByText(/Use the environment for this thread/).element().textContent).toBe(
    instructionText,
  );
  await expect
    .element(page.getByRole("button", { name: "Edit", exact: true }))
    .not.toBeInTheDocument();

  await userEvent.click(page.getByRole("tab", { name: /Project defaults/ }));
  await expect.element(t3).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("tab", { name: /This thread/ }));
  await expect.element(t3).toBeVisible();
  await expect
    .element(page.getByRole("heading", { name: "Agent runtime" }))
    .not.toBeInTheDocument();

  state.instructionsResponses = [
    new ThreadInstructionsReadError({ threadId, reason: "provider" }),
    { ...instructions, source: "live-mcp-session" },
    { ...instructions, source: "future-source" },
  ];
  await userEvent.click(t3.getByRole("button", { name: "Refresh" }));
  await expect.element(t3.getByText("This thread's provider is not available.")).toBeVisible();
  await userEvent.click(t3.getByRole("button", { name: "Retry" }));
  await expect.element(t3.getByText("Based on the running session.")).toBeVisible();
  await userEvent.click(t3.getByRole("button", { name: "Refresh" }));
  await expect.element(t3.getByText("Based on the running session.")).not.toBeInTheDocument();
  await expect
    .element(t3.getByText("Based on settings for the next session."))
    .not.toBeInTheDocument();
});
