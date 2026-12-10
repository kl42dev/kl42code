import "~/index.css";
import {
  skillsManagerFixture as fixtures,
  skillsManagerParityFixture as parity,
} from "@t3tools/client-runtime/state/skillsManager.fixture";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ThreadId,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { mockSkillsFocus, skillsTestAdapter } from "../../../test/skillsAdapter";
import { makeThreadFixture } from "../../test-fixtures";
import { useRightPanelStore } from "../../rightPanelStore";
import { serverEnvironment } from "../../state/server";
import { ActivePromptsControl } from "./ActivePromptsControl";
import { ActivePromptsManagerDialog } from "./ActivePromptsManagerDialog";

const { create } = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock(import("@t3tools/client-runtime/state/skillsManager"), async (original) => ({
  ...(await original()),
  createSkillsManager: create,
}));

const held = vi.hoisted(() => ({
  thread: null as EnvironmentThreadShell | null,
  config: undefined as ServerConfig | undefined,
  providers: [] as readonly ServerProvider[],
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: (ref) => (ref ? held.thread : null),
  useServerConfigs: () =>
    held.config && held.thread ? new Map([[held.thread.environmentId, held.config]]) : new Map(),
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentProviders: () =>
    held.thread ? new Map([[held.thread.environmentId, held.providers]]) : new Map(),
}));

function ThreadSkills({
  fixture,
  workspaceRoot,
}: {
  readonly fixture: "inventory" | "draft" | "savedWorktree" | "creationOptions" | "heldFilePath";
  readonly workspaceRoot?: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  const { context } = fixtures[fixture];
  return (
    <>
      <ActivePromptsControl onOpen={() => setOpen(true)} />
      {open ? (
        <ActivePromptsManagerDialog
          target={{ context }}
          rightPanelThreadId={context.savedThreadId ?? ThreadId.make("draft-thread")}
          workspaceRoot={workspaceRoot}
          onOpenChange={setOpen}
        />
      ) : null}
    </>
  );
}

function setup(key: "inventory" | "draft" | "savedWorktree" | "creationOptions" | "heldFilePath") {
  held.thread = null;
  held.config = undefined;
  held.providers = [];
  const harness = skillsTestAdapter(fixtures[key]);
  create.mockReset().mockReturnValue(harness.adapter);
  return harness;
}

it.each(["savedWorktree", "draft"] as const)(
  "opens only on demand with the %s context",
  async (key) => {
    using _focus = mockSkillsFocus();
    const { adapter } = setup(key);
    await using screen = await render(<ThreadSkills fixture={key} />);
    expect(create).not.toHaveBeenCalled();
    await screen.getByRole("button", { name: "Skills" }).click();
    const dialog = page.getByRole("dialog", { name: "Skills" });
    await expect.element(dialog.getByRole("searchbox", { name: "Search skills" })).toBeVisible();
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ context: fixtures[key].context }),
    );
    expect(adapter.setVisible.mock.calls).toEqual([[true]]);

    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(adapter.setVisible.mock.calls).toEqual([[true], [false]]);
    expect(adapter.dispose).toHaveBeenCalledOnce();
  },
);

it("reads supplied instruction IDs and routes a file edit and confirmed delete through the adapter", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, update } = setup("inventory");
  await using screen = await render(<ThreadSkills fixture="inventory" />);
  await screen.getByRole("button", { name: "Skills" }).click();
  const dialog = page.getByRole("dialog", { name: "Skills" });
  const editor = dialog.getByRole("textbox", { name: "Skill file" });
  const save = dialog.getByRole("button", { name: "Save skill file" });
  await expect.element(save).toBeDisabled();
  await editor.fill("# Discard this");
  await expect.element(dialog.getByText("Unsaved changes")).toBeVisible();
  await dialog.getByRole("button", { name: "Discard", exact: true }).click();
  await expect.element(editor).toHaveValue("# Review\n");
  await expect
    .element(dialog.getByRole("heading", { name: "Review", exact: true }).last())
    .toBeVisible();
  await dialog.getByRole("button", { name: "Show raw SKILL.md" }).click();
  expect(dialog.element().querySelector("pre")?.textContent).toBe("# Review\n");
  await editor.fill("# Updated\n");
  const failed = Promise.withResolvers<Awaited<ReturnType<typeof adapter.saveFile>>>();
  adapter.saveFile.mockImplementationOnce(() => {
    update({ controls: fixtures.checkingDetail.controls });
    return failed.promise;
  });
  await save.click();
  await expect.element(editor).toHaveAttribute("readonly");
  await act(() => {
    update({ controls: fixtures.inventory.controls });
    failed.resolve({ ok: false, error: "conflict" });
  });
  await expect.element(editor).toHaveValue("# Updated\n");
  await save.click();
  expect(adapter.saveFile).toHaveBeenLastCalledWith("# Updated\n", fixtures.inventory.target.id);
  await dialog.getByRole("button", { name: "Delete prompt" }).click();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(adapter.deleteFile).not.toHaveBeenCalled();
  await dialog.getByRole("button", { name: "Delete prompt" }).click();
  await expect.element(dialog.getByText("Pin list to check · Thread")).toBeVisible();
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  expect(adapter.deleteFile).toHaveBeenCalledWith();

  await dialog.getByRole("button", { name: "T3 instructions", exact: true }).click();
  expect(adapter.openInstructions).toHaveBeenCalledOnce();
  const detail = fixtures.instructions.detail;
  if (detail?.kind !== "instructions") throw new Error("Missing instructions fixture");
  await act(() =>
    update({
      detail: {
        ...detail,
        value: {
          ...detail.value,
          driver: ProviderDriverKind.make("claudeAgent"),
          source: "resolved-settings",
          sections: [
            {
              id: "runtime-info",
              channel: "system-prompt-append",
              conditions: ["always"],
              text: "Runtime rules",
              utf8Bytes: 13,
            },
            {
              id: "future.instruction",
              channel: "future-channel",
              conditions: ["always"],
              text: "Instruction body",
              utf8Bytes: 16,
            },
          ],
        },
      },
    }),
  );
  await expect.element(dialog.getByText("2 sections · 29 B")).toBeVisible();
  const panel = dialog.getByRole("region", { name: "Skill details" });
  expect(panel.element().textContent).toContain("Based on settings for the next session.");
  await dialog.getByText("Agent runtime", { exact: true }).click();
  await expect.element(dialog.getByText("System prompt addition · Always included")).toBeVisible();
  await panel.getByRole("button", { name: "Refresh" }).click();
  expect(adapter.openInstructions).toHaveBeenCalledTimes(2);
  await dialog.getByText("future.instruction", { exact: true }).click();
  await expect.element(dialog.getByText("Instruction body", { exact: true })).toBeVisible();
  expect(panel.element().textContent).toContain("future-channel · Always included");
});

it("resets the create draft and its opt-in pin after success", async () => {
  using _focus = mockSkillsFocus();
  const { adapter } = setup("creationOptions");
  adapter.createSkill.mockResolvedValueOnce({
    ok: true,
    value: {
      name: "test-skill",
      discovered: false,
      pinned: false,
      createdCopy: { kind: "not-discovered-yet" },
    },
  });
  await using screen = await render(<ThreadSkills fixture="creationOptions" />);
  await screen.getByRole("button", { name: "Skills" }).click();
  const dialog = page.getByRole("dialog", { name: "Skills" });
  await dialog.getByText("Create new prompt skill", { exact: true }).click();
  const location = dialog.getByRole("combobox", { name: "Skill location" });
  await expect.element(location).toHaveTextContent("Project");
  await location.click();
  await page.getByRole("option", { name: "Personal" }).click();
  await expect.element(location).toHaveTextContent("Personal");
  const pin = dialog.getByRole("checkbox", { name: "Pin if the provider discovers this skill" });
  await expect.element(pin).not.toBeChecked();
  await pin.click();
  await dialog.getByRole("textbox", { name: "Skill name" }).fill("test-skill");
  await dialog.getByRole("textbox", { name: "Skill instructions" }).fill("Read this first.");
  await dialog.getByRole("button", { name: "Create prompt" }).click();
  expect(adapter.createSkill).toHaveBeenCalledWith(
    {
      instanceId: "codex",
      name: "test-skill",
      scope: "user",
      body: "Read this first.",
    },
    true,
    fixtures.creationOptions.target.id,
  );
  await expect.element(dialog.getByRole("textbox", { name: "Skill name" })).toHaveValue("");
  await expect.element(location).toHaveTextContent("Project");
  await expect.element(pin).not.toBeChecked();
});

it("shows held pin count and missing evidence before making any Skills read", async () => {
  using _focus = mockSkillsFocus();
  const { adapter } = setup("savedWorktree");
  const thread = makeThreadFixture();
  held.thread = thread;
  held.config = {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      activePromptsEnabled: true,
      defaultActivePromptSkills: ["known", "missing"],
    },
    environment: { capabilities: { activePromptsCatalog: false } },
  } as unknown as ServerConfig;
  held.providers = [
    {
      instanceId: thread.providerInstanceId,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [{ name: "known", path: "/skills/known/SKILL.md", enabled: true }],
    },
  ];
  using listInventory = vi.spyOn(serverEnvironment.listSkillInventory, "run");
  using readFile = vi.spyOn(serverEnvironment.readSkillInventoryFile, "run");
  await using screen = await render(
    <ActivePromptsControl
      threadRef={{ environmentId: thread.environmentId, threadId: thread.id }}
      onOpen={() => {}}
    />,
  );
  const button = screen.getByRole("button", { name: "Skills" });
  await expect.element(button.getByText("2 on")).toBeVisible();
  expect(button.element().querySelector('[aria-label="1 missing"]')).not.toBeNull();
  expect(create).not.toHaveBeenCalled();
  expect(adapter.setVisible).not.toHaveBeenCalled();
  expect(listInventory).not.toHaveBeenCalled();
  expect(readFile).not.toHaveBeenCalled();
});

it("opens the adapter's host path in the saved thread's file viewer", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, update } = setup("heldFilePath");
  const detail = fixtures.heldFilePath.detail;
  const offered = parity.threadOpenFile.detail;
  const { environmentId, savedThreadId } = fixtures.heldFilePath.context;
  if (
    detail?.kind !== "inventory" ||
    offered?.kind !== "inventory" ||
    !offered.openFile ||
    !savedThreadId
  ) {
    throw new Error("Missing saved thread file offer");
  }
  update({ detail: { ...detail, openFile: offered.openFile } });
  const path = "/user/review-helper/SKILL.md";
  const openInventoryFile = vi.fn(
    () =>
      ({
        ok: true,
        value: { kind: "thread", environmentId, threadId: savedThreadId, path },
      }) as const,
  );
  Object.assign(adapter, { openInventoryFile });
  await using screen = await render(<ThreadSkills fixture="heldFilePath" />);
  using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile").mockImplementation(() => {});
  await screen.getByRole("button", { name: "Skills" }).click();
  const dialog = page.getByRole("dialog", { name: "Skills" });
  await dialog.getByRole("button", { name: "Open file", exact: true }).click();
  expect(openInventoryFile).toHaveBeenCalledExactlyOnceWith(offered.openFile.id);
  expect(openFile).toHaveBeenCalledExactlyOnceWith(
    { environmentId, threadId: savedThreadId },
    path,
  );
  await expect.element(dialog).not.toBeInTheDocument();
});

it.each([
  { workspaceRoot: "/repo/.wt/feature", expectedPath: "/repo/.agents/skills/review/SKILL.md" },
  { workspaceRoot: "/repo", expectedPath: ".agents/skills/review/SKILL.md" },
])(
  "maps draft open-file paths against viewer workspaceRoot ($workspaceRoot)",
  async ({ workspaceRoot, expectedPath }) => {
    using _focus = mockSkillsFocus();
    const { adapter, update } = setup("draft");
    const offered = parity.draftOpenFile.detail;
    const draftProject = parity.draftOpenFile.target.project;
    if (offered?.kind !== "inventory" || !offered.openFile || !draftProject) {
      throw new Error("Missing draft file offer");
    }
    update({ detail: offered });
    const { environmentId } = fixtures.draft.context;
    const openInventoryFile = vi.fn(
      () =>
        ({
          ok: true,
          value: {
            kind: "draft",
            environmentId,
            projectId: draftProject.projectId,
            cwd: "/repo",
            path: "/repo/.agents/skills/review/SKILL.md",
          },
        }) as const,
    );
    Object.assign(adapter, { openInventoryFile });
    await using screen = await render(
      <ThreadSkills fixture="draft" workspaceRoot={workspaceRoot} />,
    );
    using openFile = vi
      .spyOn(useRightPanelStore.getState(), "openFile")
      .mockImplementation(() => {});
    await screen.getByRole("button", { name: "Skills" }).click();
    const dialog = page.getByRole("dialog", { name: "Skills" });
    await dialog.getByRole("button", { name: "Open file", exact: true }).click();
    expect(openFile).toHaveBeenCalledExactlyOnceWith(
      { environmentId, threadId: ThreadId.make("draft-thread") },
      expectedPath,
    );
    await expect.element(dialog).not.toBeInTheDocument();
  },
);
