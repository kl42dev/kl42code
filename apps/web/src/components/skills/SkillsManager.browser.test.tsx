import "~/index.css";
import { skillsManagerFixture as fixtures } from "@t3tools/client-runtime/state/skillsManager.fixture";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { mockSkillsFocus, skillsTestAdapter } from "../../../test/skillsAdapter";
import { SkillsManager } from "./SkillsManager";

const { create } = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@t3tools/client-runtime/state/skillsManager", () => ({ createSkillsManager: create }));

const fixtureText = {
  savedWorktree: "Thread worktree · /worktree",
  draft: "Registered checkout · /registered",
  scratch: "Active prompt pins",
  groupPicker: "Choose project checkout",
  heldOfflineQuery: "Stale results",
  truncatedHead: "Continue revision",
  nextResultWindow: "Back to first results",
  policyClear: "Reset to inherited pins",
  coalesced: "Remote Review",
  scopedEviction: "Access denied",
  globalEviction: "Sign in to browse Connect skills.",
  loading: "Loading skill details…",
  inventory: "Skill pin key",
  instructions: "No instructions were reported.",
  checkout: "Worktree locks are read-only here.",
  connect: "Review pull",
  pull: "Import confirmed revision",
  package: "Personal · review-kit",
  local: "Saved project selection",
  publish: "Publish revision",
  error: "Offline",
} satisfies Record<keyof typeof fixtures, string>;

function setup(key: keyof typeof fixtures) {
  const mock = skillsTestAdapter(fixtures[key]);
  create.mockReset().mockReturnValue(mock.adapter);
  return mock;
}

describe("Skills renders the shared snapshots", () => {
  it.each(Object.keys(fixtureText) as (keyof typeof fixtureText)[])("%s", async (key) => {
    using _focus = mockSkillsFocus();
    const { adapter } = setup(key);
    await using screen = await render(<SkillsManager context={fixtures[key].context} />);

    const detail = screen.getByRole("region", {
      name: key === "package" ? "Package tools" : "Skill details",
      exact: true,
    });
    const expected = fixtures[key].detail ? detail : screen;
    await expect.element(expected.getByText(fixtureText[key], { exact: true })).toBeVisible();

    switch (key) {
      case "groupPicker": {
        expect(
          screen
            .getByRole("region", { name: "Skill sources" })
            .getByText("Unavailable", { exact: true })
            .elements(),
        ).toHaveLength(3);
        await screen.getByRole("combobox", { name: "Choose project checkout" }).click();
        await page.getByRole("option", { name: "/second" }).click();
        expect(adapter.selectProject).toHaveBeenCalledWith(
          fixtures.groupPicker.launch.choices[1]?.projectId,
        );
        break;
      }
      case "heldOfflineQuery":
        await expect.element(screen.getByRole("button", { name: "review-helper" })).toBeVisible();
        await expect.element(screen.getByText("Showing held provider observations.")).toBeVisible();
        await screen.getByRole("button", { name: "Retry Personal" }).click();
        expect(adapter.retry).toHaveBeenCalledWith("private");
        break;
      case "truncatedHead":
        await screen.getByRole("button", { name: "Continue revision" }).click();
        expect(adapter.continueHead).toHaveBeenCalledWith(
          fixtures.truncatedHead.rows[0]?.chips[0]?.ref,
        );
        await screen.getByRole("button", { name: "Load more from Personal" }).click();
        expect(adapter.loadMore).toHaveBeenCalledWith("private");
        break;
      case "nextResultWindow":
        await expect.element(screen.getByRole("button", { name: "Skill 1000" })).toBeVisible();
        await screen.getByRole("button", { name: "Back to first results" }).click();
        expect(adapter.backToFirstResults).toHaveBeenCalledOnce();
        break;
      case "policyClear":
        await expect.element(detail.getByRole("button", { name: "Pin skill" })).toBeDisabled();
        await expect
          .element(detail.getByText("Turn on Active prompts in Labs to add pins."))
          .toBeVisible();
        await expect.element(detail.getByText("Managed by policy").first()).toBeVisible();
        await detail.getByRole("button", { name: "Reset to inherited pins" }).click();
        expect(adapter.setPins).toHaveBeenCalledWith(null);
        break;
      case "coalesced":
        await screen.getByRole("button", { name: "Remote Review in QA Team" }).click();
        expect(adapter.openDetail).toHaveBeenCalledWith(
          fixtures.coalesced.rows[0]?.ref,
          fixtures.coalesced.rows[0]?.chips[1]?.ref.source,
        );
        break;
      case "scopedEviction":
        await expect
          .element(screen.getByRole("button", { name: "Remote Review in Personal" }))
          .toBeVisible();
        await expect
          .element(screen.getByRole("button", { name: "Remote Review in QA Team" }))
          .not.toBeInTheDocument();
        break;
      case "globalEviction":
        await expect
          .element(screen.getByRole("list", { name: "Skill results" }))
          .not.toBeInTheDocument();
        await expect.element(detail).not.toBeInTheDocument();
        await expect
          .element(screen.getByRole("button", { name: "Close Package tools" }))
          .not.toBeInTheDocument();
        break;
      case "pull":
        await detail.getByRole("button", { name: "Cancel" }).click();
        await expect.element(detail).not.toBeInTheDocument();
        expect(adapter.closeDetail).toHaveBeenCalledOnce();
        break;
      default:
        break;
    }
  });
});

it("withdraws demand on hide, focus loss and unmount, including Strict Mode", async () => {
  using focus = mockSkillsFocus();
  const { adapter, listeners } = setup("draft");
  const content = (visible: boolean) => (
    <StrictMode>
      <SkillsManager context={fixtures.draft.context} visible={visible} />
    </StrictMode>
  );
  await using screen = await render(content(true));
  expect(adapter.setVisible.mock.calls).toEqual([[true]]);
  expect(adapter.dispose).not.toHaveBeenCalled();
  await screen.rerender(content(false));
  expect(adapter.setVisible.mock.calls).toEqual([[true], [false]]);
  await act(() => window.dispatchEvent(new Event("focus")));
  expect(adapter.setVisible).toHaveBeenCalledTimes(2);
  await screen.rerender(content(true));
  expect(adapter.setVisible.mock.calls).toEqual([[true], [false], [true]]);
  focus.focused.mockReturnValue(false);
  await act(() => window.dispatchEvent(new Event("blur")));
  focus.visibility.mockReturnValue("hidden");
  await act(() => document.dispatchEvent(new Event("visibilitychange")));
  focus.focused.mockReturnValue(true);
  await act(() => window.dispatchEvent(new Event("focus")));
  expect(adapter.setVisible.mock.calls).toEqual([[true], [false], [true], [false]]);
  focus.visibility.mockReturnValue("visible");
  await act(() => document.dispatchEvent(new Event("visibilitychange")));
  await screen.unmount();
  expect(adapter.setVisible.mock.calls).toEqual([
    [true],
    [false],
    [true],
    [false],
    [true],
    [false],
  ]);
  expect(adapter.dispose).toHaveBeenCalledOnce();
  expect(listeners.size).toBe(0);
});

it("renders 1,000 scrollable rows and long reviewed IDs without horizontal overflow", async () => {
  using _focus = mockSkillsFocus();
  const { update } = setup("publish");
  const row = fixtures.local.rows[0]!;
  const rows = Array.from({ length: 1_000 }, (_, i) => ({
    ...row,
    id: `row-${i}`,
    name: `Skill ${i} ${"long".repeat(75)}`,
    description: "An ordinary description that wraps at word boundaries.",
  }));
  const container = document.createElement("div");
  container.style.width = "420px";
  await using screen = await render(<SkillsManager context={fixtures.publish.context} />, {
    container,
  });
  await act(() => update({ rows }));
  const results = screen.getByRole("list", { name: "Skill results" });
  expect(results.getByRole("listitem").elements()).toHaveLength(1_000);
  expect(getComputedStyle(results.getByRole("listitem").last().element()).contentVisibility).toBe(
    "auto",
  );
  results.getByRole("listitem").last().element().scrollIntoView();
  await expect.element(results.getByRole("button", { name: /^Skill 999 / })).toBeVisible();
  expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth);
  container.style.width = "1080px";
  expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth);
});

it("routes pin edits and Local selection review actions through the adapter", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, update } = setup("draft");
  await using screen = await render(<SkillsManager context={fixtures.draft.context} />);
  await screen.getByRole("button", { name: "Active prompt pins" }).click();
  expect(adapter.openPins).toHaveBeenCalledWith("project");
  await act(() => update({ detail: { kind: "pins", scope: "project", stored: ["review"] } }));
  const detail = screen.getByRole("region", { name: "Skill details" });
  await detail.getByRole("textbox", { name: "Skill pin key" }).fill("concise");
  await detail.getByRole("button", { name: "Pin skill" }).click();
  expect(adapter.setPins).toHaveBeenLastCalledWith(["review", "concise"]);
  await detail.getByRole("button", { name: "Unpin review" }).click();
  expect(adapter.setPins).toHaveBeenLastCalledWith([]);
  await detail.getByRole("button", { name: "Close details" }).click();
  await expect.element(detail).not.toBeInTheDocument();

  const local = fixtures.local.detail;
  if (local?.kind !== "local" || !local.selection)
    throw new Error("Missing Local selection fixture");
  await act(() =>
    update({ tab: "library", detail: local, permissions: fixtures.local.permissions }),
  );
  await detail.getByRole("button", { name: "Select component" }).click();
  expect(adapter.previewSelection).toHaveBeenCalledWith([
    {
      packageId: local.ref.packageId,
      revisionId: local.ref.revisionId,
      componentIds: [local.ref.componentId],
    },
  ]);
  await act(() =>
    update({
      detail: {
        ...local,
        review: {
          entries: [{ packageId: local.ref.packageId, revisionId: local.ref.revisionId }],
          preview: {
            projectId: local.selection!.projectId,
            baseGeneration: 0,
            changes: [],
            conflicts: [],
            locked: [],
          },
        },
      },
    }),
  );
  await detail.getByRole("button", { name: "Clear selection draft" }).click();
  expect(adapter.previewSelection).toHaveBeenLastCalledWith([]);
  await detail.getByRole("button", { name: "Save reviewed selection" }).click();
  expect(adapter.commitSelection).toHaveBeenCalledOnce();
  await detail.getByRole("button", { name: "Discard selection review" }).click();
  expect(adapter.openDetail).toHaveBeenLastCalledWith(local.ref);
  await detail.getByRole("button", { name: "Package tools" }).click();
  expect(adapter.openPackageTools).toHaveBeenCalledWith(local.ref);
});
