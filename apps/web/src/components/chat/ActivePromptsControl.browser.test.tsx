import "~/index.css";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProviderSkill,
  type ThreadInstructionsReadResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const environmentId = EnvironmentId.make("env-active-prompts");
const projectId = ProjectId.make("proj-active-prompts");
const threadId = ThreadId.make("thread-active-prompts");
const instanceId = ProviderInstanceId.make("claudeAgent");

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
  skills: [] as ReadonlyArray<ServerProviderSkill>,
  skillBodies: {} as Record<string, { raw: string; body: string; filePath: string }>,
  setActivePromptsCalls: [] as Array<ReadonlyArray<string> | null>,
  updateSettingsCalls: [] as Array<unknown>,
  writeSkillCalls: [] as Array<{ skillName: string; expectedRevision: string; content: string }>,
  createSkillCalls: [] as Array<{ name: string; scope: string; body: string }>,
}));

function setup(overrides?: {
  threadInstructionsRead?: boolean;
  threadPins?: ReadonlyArray<string> | undefined;
  envDefaults?: ReadonlyArray<string>;
  projectDefaults?: ReadonlyArray<string> | undefined;
}) {
  state.threadInstructionsRead = overrides?.threadInstructionsRead ?? false;
  state.threadPins = overrides?.threadPins;
  state.envDefaults = overrides?.envDefaults ?? [];
  state.projectDefaults = overrides?.projectDefaults;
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
              threadInstructionsRead: state.threadInstructionsRead,
            },
          },
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            activePromptsEnabled: true,
            defaultActivePromptSkills: [...state.envDefaults],
            projectSettingsOverrides:
              state.projectDefaults === undefined
                ? {}
                : { [projectId]: { defaultActivePromptSkills: [...state.projectDefaults] } },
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
            skills: state.skills,
          },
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

vi.mock(import("~/state/server"), (() => ({
  serverEnvironment: {
    updateSettings: "updateSettings",
    readThreadInstructions: {
      label: "read",
      permissionAtom: () => Atom.make(true),
      run: () => Effect.succeed(instructions),
    },
    readActivePromptSkill: "readActivePromptSkill",
    writeActivePromptSkill: "writeActivePromptSkill",
    createActivePromptSkill: "createActivePromptSkill",
    deleteActivePromptSkill: "deleteActivePromptSkill",
  },
})) as never);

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
      const entry = state.skillBodies[name];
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

it("shows T3 instructions in the thread detail pane and clears selection on scope changes", async () => {
  await page.viewport(1200, 800);
  setup({ threadInstructionsRead: true });
  // The manager is mounted by the thread control without using a route.
  await using screen = await render(
    <ActivePromptsControl
      environmentId={environmentId}
      threadId={threadId}
      projectId={projectId}
      gitCwd="/repo"
    />,
    { router: false },
  );
  await userEvent.click(screen.getByRole("button", { name: "Active prompts" }));
  const t3 = page.getByRole("region", { name: "T3", exact: true });
  await expect.element(t3.getByText("1 section · 58 B")).toBeVisible();
  await expect.element(t3.getByText("Based on settings for the next session.")).toBeVisible();
  await userEvent.click(t3.getByRole("button", { name: /Agent runtime/ }));
  await expect.element(page.getByRole("heading", { name: "Agent runtime" })).toBeVisible();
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
});
