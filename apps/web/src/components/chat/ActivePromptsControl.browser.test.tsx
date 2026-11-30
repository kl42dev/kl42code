import "~/index.css";
import { skillsManagerFixture as fixtures } from "@t3tools/client-runtime/state/skillsManager.fixture";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { mockSkillsFocus, skillsTestAdapter } from "../../../test/skillsAdapter";
import { ActivePromptsControl } from "./ActivePromptsControl";
import { ActivePromptsManagerDialog } from "./ActivePromptsManagerDialog";

const { create } = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@t3tools/client-runtime/state/skillsManager", () => ({ createSkillsManager: create }));

function ThreadSkills({ fixture }: { readonly fixture: "inventory" | "draft" | "savedWorktree" }) {
  const [open, setOpen] = useState(false);
  const { context } = fixtures[fixture];
  return (
    <>
      <ActivePromptsControl onOpen={() => setOpen(true)} />
      {open ? <ActivePromptsManagerDialog target={{ context }} onOpenChange={setOpen} /> : null}
    </>
  );
}

function setup(key: "inventory" | "draft" | "savedWorktree") {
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
  await editor.fill("# Updated\n");
  await dialog.getByRole("button", { name: "Save skill file" }).click();
  expect(adapter.saveFile).toHaveBeenCalledWith("# Updated\n");
  await dialog.getByRole("button", { name: "Delete prompt" }).click();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(adapter.deleteFile).not.toHaveBeenCalled();
  await dialog.getByRole("button", { name: "Delete prompt" }).click();
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  expect(adapter.deleteFile).toHaveBeenCalledWith(undefined);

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
          sections: [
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
  await dialog.getByText("future.instruction", { exact: true }).click();
  await expect.element(dialog.getByText("Instruction body", { exact: true })).toBeVisible();
});

it("creates in the draft checkout and makes pin-on-discovery opt-in", async () => {
  using _focus = mockSkillsFocus();
  const { adapter } = setup("draft");
  adapter.createSkill.mockResolvedValueOnce({
    ok: true,
    value: { name: "test-skill", discovered: true, pinned: false, pinError: "stale" },
  });
  await using screen = await render(<ThreadSkills fixture="draft" />);
  await screen.getByRole("button", { name: "Skills" }).click();
  const dialog = page.getByRole("dialog", { name: "Skills" });
  await dialog.getByText("Create new prompt skill", { exact: true }).click();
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
      scope: "project",
      body: "Read this first.",
    },
    true,
  );
  await expect.element(dialog.getByRole("textbox", { name: "Skill name" })).toHaveValue("");
});
