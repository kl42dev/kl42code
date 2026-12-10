import "~/index.css";
import {
  skillsManagerFixture as fixtures,
  skillsManagerFixtureResults as results,
  skillsManagerParityFixture as parity,
  skillsOperationFixture as operation,
  skillsOperationHistoryFixture as history,
} from "@t3tools/client-runtime/state/skillsManager.fixture";
import type {
  SkillsFileOpenTarget,
  SkillsOperationOffer,
  SkillsOperationResult,
} from "@t3tools/client-runtime/state/skillsManager";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { StrictMode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { mockSkillsFocus, skillsTestAdapter } from "../../../test/skillsAdapter";
import { toastManager, ToastProvider } from "../ui/toast";
import { skillsReasonLabels } from "./SkillsFeedback";
import { SkillsManager } from "./SkillsManager";

const { create } = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock(import("@t3tools/client-runtime/state/skillsManager"), async (original) => ({
  ...(await original()),
  createSkillsManager: create,
}));
vi.mock(import("../settings/LibrarySettings"), () => ({
  LibrarySettings: (props) => (
    <div
      data-testid="connect-tools-widget"
      data-scope={props?.scope}
      data-enabled={props?.enabled}
    />
  ),
}));
vi.mock(import("../settings/ProjectLibrary"), () => ({
  ProjectLibrary: ({ connected }) => (
    <div data-testid="local-tools-widget" data-connected={connected} />
  ),
}));
vi.mock(import("../settings/LibraryMcpAuthor"), () => ({ LibraryMcpAuthor: () => null }));

function setup(key: keyof typeof fixtures) {
  const mock = skillsTestAdapter(fixtures[key]);
  create.mockReset().mockReturnValue(mock.adapter);
  return mock;
}

const fixtureNames = Object.keys(fixtures) as (keyof typeof fixtures)[];
const rawLabels = new Set([
  ...Object.keys(skillsReasonLabels),
  "manifest-invalid",
  "manifest-missing",
  "account-synced",
  "worktree-missing",
  "home-relative",
  "host-override",
  "windows-home",
  "server-relative",
  "resolved-settings",
  "live-mcp-session",
  "system-prompt-append",
  "no-match",
  "nothing-here",
  "selected",
  "dependency",
  "thread",
  "environment",
  "private",
]);

it.each(fixtureNames)("renders the published %s snapshot without wire labels", async (key) => {
  using _focus = mockSkillsFocus();
  setup(key);
  await using screen = await render(<SkillsManager context={fixtures[key].context} />);
  const surface = screen.getByRole("region", { name: "Skills", exact: true });
  await expect.element(surface.getByRole("heading", { name: "Results" })).toBeVisible();
  const text = (surface.element() as HTMLElement).innerText;
  const names = Array.from(surface.element().querySelectorAll("[aria-label]"), (node) =>
    node.getAttribute("aria-label"),
  );
  expect([text, ...names].filter((value) => /team:[0-9a-f]{8}-/.test(value ?? ""))).toEqual([]);
  expect(surface.getByRole("button", { name: "Back to first results" }).elements()).toHaveLength(
    fixtures[key].window > 0 ? 1 : 0,
  );
  const untranslated = text.split(/\n|\s+·\s+/).filter((line) => rawLabels.has(line.trim()));
  expect(untranslated).toEqual([]);
});

function LocalizedReasons() {
  const resolve = useMessages();
  return (
    <ul>
      {Object.entries(skillsReasonLabels).map(([code, label]) => (
        <li key={code} data-reason={code}>
          {resolve(label)}
        </li>
      ))}
    </ul>
  );
}

it("localizes every typed reason", async () => {
  await using screen = await render(<LocalizedReasons />);
  const translations = screen.getByRole("listitem").elements();
  expect(translations).toHaveLength(Object.keys(skillsReasonLabels).length);
  for (const reason of translations) {
    expect(reason.textContent?.trim()).toBeTruthy();
    expect(reason.textContent).not.toBe(reason.getAttribute("data-reason"));
  }
  expect(
    screen
      .getByText("This Connect space is not available in your account.", { exact: true })
      .elements(),
  ).toHaveLength(1);
});

it("suspends on document hide, revalidates on return and closes only on host exit", async () => {
  using focus = mockSkillsFocus();
  const { adapter, listeners } = setup("inventory");
  const content = (visible: boolean) => (
    <StrictMode>
      <SkillsManager context={fixtures.inventory.context} visible={visible} />
    </StrictMode>
  );
  await using screen = await render(content(true));
  expect(adapter.setVisible.mock.calls).toEqual([[true]]);
  const editor = screen.getByRole("textbox", { name: "Skill file" });
  await editor.fill("# Unsaved\n");
  focus.focused.mockReturnValue(false);
  await act(() => window.dispatchEvent(new Event("blur")));
  expect(adapter.setVisible.mock.calls).toEqual([[true]]);
  expect(adapter.setSuspended).not.toHaveBeenCalled();
  expect(adapter.revalidate).not.toHaveBeenCalled();

  focus.visibility.mockReturnValue("hidden");
  await act(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(adapter.setSuspended.mock.calls).toEqual([[true]]);
  focus.focused.mockReturnValue(true);
  await act(() => window.dispatchEvent(new Event("focus")));
  expect(adapter.revalidate).not.toHaveBeenCalled();
  expect(adapter.setVisible.mock.calls).toEqual([[true]]);
  expect(editor.element()).toHaveValue("# Unsaved\n");

  focus.visibility.mockReturnValue("visible");
  await act(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(adapter.setSuspended.mock.calls).toEqual([[true], [false]]);
  expect(editor.element()).toHaveValue("# Unsaved\n");
  const beforeFocus = adapter.revalidate.mock.calls.length;
  await act(() => window.dispatchEvent(new Event("focus")));
  expect(adapter.revalidate).toHaveBeenCalledTimes(beforeFocus + 1);

  await screen.rerender(content(false));
  expect(adapter.setVisible.mock.calls).toEqual([[true], [false]]);
  await act(() => window.dispatchEvent(new Event("focus")));
  expect(adapter.revalidate).toHaveBeenCalledTimes(beforeFocus + 1);
  await screen.unmount();
  expect(adapter.dispose).toHaveBeenCalledOnce();
  expect(listeners.size).toBe(0);
});

it("keeps a file draft through stale detail and a rejected target change", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, replace } = setup("inventory");
  const { target, context } = fixtures.inventory;
  adapter.saveFile.mockResolvedValueOnce(results.targetChanged);
  await using screen = await render(<SkillsManager context={context} />);
  const editor = screen.getByRole("textbox", { name: "Skill file" });
  await editor.fill("# Unsaved\n");
  await act(() => replace(fixtures.recoverableFileConflict));
  expect(editor.element()).toHaveValue("# Unsaved\n");
  expect(screen.getByRole("button", { name: "Save skill file" }).element()).toBeDisabled();
  await screen.getByRole("button", { name: "Reload skill file" }).click();
  expect(adapter.rereadFile).toHaveBeenCalledOnce();
  await act(() =>
    replace({
      ...fixtures.inventory,
      target: fixtures.draft.target,
    }),
  );
  await screen.getByRole("button", { name: "Save skill file" }).click();
  expect(adapter.saveFile).toHaveBeenCalledWith("# Unsaved\n", target.id);
  expect(editor.element()).toHaveValue("# Unsaved\n");
  await expect.element(screen.getByText("The target changed. Your draft was kept.")).toBeVisible();
});

it("ignores whitespace search and captures a fresh target after reverting a file edit", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, update } = setup("inventory");
  await using screen = await render(<SkillsManager context={fixtures.inventory.context} />);
  await screen.getByRole("searchbox", { name: "Search skills" }).fill("   ");
  expect.soft(screen.getByRole("textbox", { name: "Exact package ID" }).elements()).toHaveLength(0);
  expect.soft(screen.getByText("Search teams", { exact: true }).elements()).toHaveLength(0);

  const editor = screen.getByRole("textbox", { name: "Skill file" });
  await editor.fill("# Review\nX");
  await editor.fill("# Review\n");
  expect
    .soft(screen.getByRole("button", { name: "Discard", exact: true }).element())
    .toBeDisabled();
  expect(screen.getByText("Unsaved changes", { exact: true }).elements()).toHaveLength(0);
  await act(() => update({ target: fixtures.draft.target }));
  await editor.fill("# Fresh edit on new target\n");
  await screen.getByRole("button", { name: "Save skill file" }).click();
  expect(adapter.saveFile).toHaveBeenCalledExactlyOnceWith(
    "# Fresh edit on new target\n",
    fixtures.draft.target.id,
  );
});

it("uses the published Reload capability and describes fields with the disabled reason alone", async () => {
  using _focus = mockSkillsFocus();
  const { replace, update } = setup("heldFilePath");
  await using screen = await render(<SkillsManager context={fixtures.heldFilePath.context} />);
  const reload = screen.getByRole("button", { name: "Reload skill file" });
  expect(reload.elements()).toHaveLength(0);
  expect
    .soft(screen.getByRole("textbox", { name: "Skill file" }).element())
    .toHaveAccessibleDescription("Read-only");
  await act(() =>
    update({
      controls: {
        ...fixtures.heldFilePath.controls,
        rereadFile: fixtures.recoverableFileConflict.controls.rereadFile,
      },
    }),
  );
  expect.soft(reload.elements()).toHaveLength(1);

  await act(() => replace(fixtures.lockedProjectReset));
  expect
    .soft(screen.getByRole("textbox", { name: "Skill pin key" }).element())
    .toHaveAccessibleDescription("Managed by policy");
  await act(() => replace(fixtures.suspendedLocalSelection));
  expect(
    screen.getByRole("textbox", { name: "Exact package ID" }).element(),
  ).toHaveAccessibleDescription("Return to Skills to continue.");
});

it("keeps exact package input until the model applies or clears it", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, replace } = setup("creationOptions");
  await using screen = await render(<SkillsManager context={fixtures.creationOptions.context} />);

  const field = screen.getByRole("textbox", { name: "Exact package ID" });
  const clear = screen.getByRole("button", { name: "Clear filter", exact: true });
  expect(field.elements()).toHaveLength(0);
  await act(() => replace(fixtures.exactPackageFilterOffered));
  expect(field.elements()).toHaveLength(1);
  expect(clear.elements()).toHaveLength(0);
  const input = field.element();
  await field.fill("  review-kit  ");
  await screen.getByRole("button", { name: "Filter", exact: true }).click();
  expect(adapter.setLocalPackageFilter).toHaveBeenCalledExactlyOnceWith("review-kit");
  expect(input).toHaveValue("  review-kit  ");

  await act(() => replace(fixtures.exactPackageFilterApplied));
  expect(field.element()).toBe(input);
  expect(input).toHaveValue("review-kit");
  await field.fill("next-package");
  await act(() => replace(fixtures.exactPackageFilterSuspended));
  expect(input).toHaveValue("next-package");
  expect(input).toHaveAttribute("readonly");
  expect(clear.element()).toBeDisabled();

  await act(() => replace(fixtures.exactPackageFilterApplied));
  await clear.click();
  expect(adapter.setLocalPackageFilter).toHaveBeenNthCalledWith(2, null);
  expect(input).toHaveValue("next-package");
  await act(() => replace(fixtures.exactPackageFilterOffered));
  expect(field.element()).toBe(input);
  expect(input).toHaveValue("");
  expect(clear.elements()).toHaveLength(0);
});

it("offers Retry teams only from the directory retry capability", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, replace } = setup("namedToolsOpened");
  await using screen = await render(<SkillsManager context={fixtures.namedToolsOpened.context} />);
  const retry = screen.getByRole("button", { name: "Retry teams", exact: true });
  expect(retry.elements()).toHaveLength(0);
  await act(() => replace(fixtures.failedTeamDirectoryRetry));
  await retry.click();
  expect(adapter.retryTeams).toHaveBeenCalledOnce();
  await act(() => replace(fixtures.suspendedTeamDirectoryRetry));
  expect(retry.element()).toBeDisabled();
  expect(retry.element()).toHaveAccessibleDescription("Return to Skills to continue.");
});

it("uses published space labels for sources, Team choices and publish destinations", async () => {
  using _focus = mockSkillsFocus();
  const { update } = setup("local");
  const { sources, teams } = fixtures.coalesced;
  const team = teams[1]!;
  const spaceLabel = { kind: "team", displayName: "Published Team" } as const;
  update({
    query: "review",
    sources: sources.map((source) =>
      source.id === team.ref.scope ? { ...source, spaceLabel } : source,
    ),
    teams: [{ ...team, spaceLabel }],
  });
  await using screen = await render(<SkillsManager context={fixtures.local.context} />);
  const sourcePanel = screen.getByRole("region", { name: "Skill sources" });
  const names = [
    sourcePanel.getByRole("list").getByText("Published Team", { exact: true }),
    sourcePanel.getByRole("button", { name: "Retry Published Team" }),
    sourcePanel.getByRole("button", { name: "Load more from Published Team" }),
    sourcePanel.getByRole("checkbox", { name: "Published Team" }),
    sourcePanel.getByRole("button", { name: "Package tools for Published Team" }),
    screen.getByRole("button", { name: "Review publish to Published Team" }),
  ];
  for (const name of names) expect.soft(name.elements()).toHaveLength(1);
});

it("sizes two results to their rows and keeps 1,000 rows bounded", async () => {
  using _focus = mockSkillsFocus();
  using warn = vi.spyOn(console, "warn");
  using error = vi.spyOn(console, "error");
  using events = new DisposableStack();
  const observationErrors: string[] = [];
  const observeError = (event: ErrorEvent) => {
    observationErrors.push(event.message);
  };
  window.addEventListener("error", observeError);
  events.defer(() => window.removeEventListener("error", observeError));
  const { update } = setup("publish");
  const row = fixtures.local.rows[0]!;
  const rows = Array.from({ length: 1_000 }, (_, i) => ({
    ...row,
    id: `row-${i}`,
    name: `Skill ${i} ${"long".repeat(75)}`,
    description: "An ordinary description that wraps at word boundaries.",
  }));
  const shortRows = rows
    .slice(0, 2)
    .map((item, index) => ({ ...item, name: `Short skill ${index}` }));
  update({ rows: shortRows });
  const container = document.createElement("div");
  container.style.width = "420px";
  await using screen = await render(<SkillsManager context={fixtures.publish.context} />, {
    container,
  });
  const list = screen.getByRole("list", { name: "Skill results" });
  await expect
    .element(list.getByRole("button", { name: "Short skill 1", exact: true }))
    .toBeVisible();
  const shortHeight = list.element().getBoundingClientRect().height;
  const items = list.getByRole("listitem").elements();
  expect(items).toHaveLength(2);
  expect(shortHeight).toBeGreaterThan(0);
  expect(shortHeight).toBeCloseTo(
    items.reduce((height, item) => height + item.getBoundingClientRect().height, 0),
    1,
  );

  await act(() => update({ rows }));
  await expect.element(list.getByRole("button", { name: /^Skill 0 / })).toBeVisible();
  expect(list.getByRole("listitem").elements().length).toBeLessThan(80);
  const viewport = list.element();
  const rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  const cap = Math.min(window.innerHeight * 0.6, rootFontSize * 32);
  expect(viewport.getBoundingClientRect().height).toBeCloseTo(cap, 0);
  await act(() => {
    viewport.scrollTop = viewport.scrollHeight;
  });
  await expect.element(list.getByRole("button", { name: /^Skill 999 / })).toBeVisible();
  expect(list.getByRole("listitem").elements().length).toBeLessThan(80);
  await screen.getByRole("searchbox", { name: "Search skills" }).fill("Skill");
  expect(list.getByRole("listitem").elements().length).toBeLessThan(80);
  expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth);
  container.style.width = "1080px";
  await screen.getByRole("searchbox", { name: "Search skills" }).fill("Skill 9");
  expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth);
  const layoutWarnings = /List height is 0|ResizeObserver loop|No unused container available/;
  const messages = [...warn.mock.calls.flat(), ...error.mock.calls.flat(), ...observationErrors];
  expect(messages.map(String).filter((message) => layoutWarnings.test(message))).toEqual([]);
});

it("keeps keyboard focus across the short and virtualized results lists", async () => {
  using _focus = mockSkillsFocus();
  const { update } = setup("local");
  const row = fixtures.local.rows[0]!;
  const rows = Array.from({ length: 11 }, (_, i) => ({
    ...row,
    id: JSON.stringify(["local", i]),
    name: `Skill ${i}`,
  }));
  update({ rows: rows.slice(0, 10), detail: null });
  await using screen = await render(<SkillsManager context={fixtures.local.context} />);
  const list = screen.getByRole("list", { name: "Skill results" });
  const opener = list.getByRole("button", { name: "Skill 0", exact: true });

  for (const count of [11, 10]) {
    (opener.element() as HTMLElement).focus();
    await act(() => update({ rows: rows.slice(0, count) }));
    await expect.element(opener).toBeVisible();
    expect.soft(opener.element()).toHaveFocus();
  }

  const search = screen.getByRole("searchbox", { name: "Search skills" });
  (search.element() as HTMLElement).focus();
  await act(() => update({ rows }));
  expect(search.element()).toHaveFocus();

  (opener.element() as HTMLElement).focus();
  await act(() => update({ rows: rows.slice(1) }));
  expect.soft(list.element()).toHaveFocus();
});

it("keeps the file receipt after details close and the target changes", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, update } = setup("savedFileReceipt");
  await using screen = await render(<SkillsManager context={fixtures.savedFileReceipt.context} />);
  const result = screen.getByRole("status", { name: "Skill file result" });
  await expect.element(result.getByText("Skill file saved", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Close details" }).click();
  await act(() => update({ target: fixtures.draft.target }));
  expect(screen.getByRole("region", { name: "Skill details" }).elements()).toHaveLength(0);
  expect(result.element().textContent).toContain("review · host · /worktree");
  await screen.getByRole("button", { name: "Dismiss", exact: true }).click();
  expect(adapter.dismissFileReceipt).toHaveBeenCalledOnce();
  await expect.element(result).not.toBeInTheDocument();
});

it("uses published copy pins and harness edit intents", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, replace } = setup("inventory");
  await using screen = await render(<SkillsManager context={fixtures.inventory.context} />);
  const results = screen.getByRole("list", { name: "Skill results" });
  const detail = screen.getByRole("region", { name: "Skill details" });
  await results.getByRole("button", { name: "Pin review" }).click();
  expect(adapter.togglePin).toHaveBeenLastCalledWith(fixtures.inventory.rows[0]!.ref, "review");
  await act(() => replace(fixtures.savedFileReceipt));
  await detail.getByRole("button", { name: "Unpin review" }).click();
  expect(adapter.togglePin).toHaveBeenLastCalledWith(
    fixtures.savedFileReceipt.rows[0]!.ref,
    "review",
  );

  await act(() => replace(fixtures.unlockedDriverPins));
  await detail.getByRole("textbox", { name: "Skill pin key" }).fill("concise");
  await detail.getByRole("button", { name: "Pin skill" }).click();
  expect(adapter.addPin).toHaveBeenCalledWith("concise");
  await detail.getByRole("button", { name: "Unpin review" }).click();
  expect(adapter.removePin).toHaveBeenCalledWith("review");
  await detail.getByRole("button", { name: "Turn pins off" }).click();
  expect(adapter.turnOffPins).toHaveBeenCalledOnce();
  expect(adapter.setPins).not.toHaveBeenCalled();
  await act(() => replace(fixtures.configuredPinsNoMatch));
  await expect.element(screen.getByText("Not in this inventory", { exact: true })).toBeVisible();
});

it("keeps create input and sends the target captured at the first keystroke", async () => {
  using focus = mockSkillsFocus();
  const { adapter, replace } = setup("creationOptions");
  const { target, context } = fixtures.creationOptions;
  adapter.createSkill.mockImplementationOnce(async () => ({ ok: false, error: "target-changed" }));
  await using screen = await render(<SkillsManager context={context} />);
  await screen.getByText("Create new prompt skill", { exact: true }).click();
  const name = screen.getByRole("textbox", { name: "Skill name" });
  const body = screen.getByRole("textbox", { name: "Skill instructions" });
  const scope = screen.getByRole("combobox", { name: "Skill location" });
  await name.fill("unfinished");
  await body.fill("Keep these instructions.");
  await expect
    .element(screen.getByText("/worktree/.agents/skills/unfinished/SKILL.md", { exact: true }))
    .toBeVisible();
  focus.visibility.mockReturnValue("hidden");
  await act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
    replace(fixtures.suspendedCreationOptions);
  });
  expect(name.element()).toHaveValue("unfinished");
  expect(name.element()).toHaveAttribute("readonly");
  focus.visibility.mockReturnValue("visible");
  await act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
    replace({ ...fixtures.creationOptions, target: fixtures.draft.target });
  });
  await scope.click();
  await page.getByRole("option", { name: "Personal", exact: true }).click();
  await expect
    .element(screen.getByText("~/.agents/skills/unfinished/SKILL.md", { exact: true }))
    .toBeVisible();
  await screen.getByRole("button", { name: "Create prompt" }).click();
  expect(adapter.createSkill).toHaveBeenCalledWith(
    { instanceId: "codex", name: "unfinished", body: "Keep these instructions.", scope: "user" },
    false,
    target.id,
  );
  expect(body.element()).toHaveValue("Keep these instructions.");
  await expect.element(screen.getByText("The target changed. Your draft was kept.")).toBeVisible();
});

it("uses the published creation default even when the project has a root", async () => {
  using _focus = mockSkillsFocus();
  const { replace } = setup("creationOptions");
  const snapshot = fixtures.creationOptions;
  replace({
    ...snapshot,
    creatableInstances: [{ ...snapshot.creatableInstances[0]!, defaultLocation: "user" }],
  });
  await using screen = await render(<SkillsManager context={snapshot.context} />);
  await screen.getByText("Create new prompt skill", { exact: true }).click();
  expect(screen.getByRole("combobox", { name: "Skill location" }).element()).toHaveTextContent(
    "Personal",
  );
});

it("opens the exact created copy from Create feedback and the live receipt", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, replace } = setup("creationOptions");
  const { context } = fixtures.creationOptions;
  const created = fixtures.discoveredCreateReceipt.fileReceipt;
  if (created?.kind !== "created" || created.createdCopy.kind !== "discovered")
    throw new Error("Missing discovered Create receipt");
  const { createdCopy } = created;
  adapter.createSkill.mockResolvedValueOnce({
    ok: true,
    value: { name: created.name, discovered: true, pinned: false, createdCopy },
  });
  await using screen = await render(
    <ToastProvider timeout={0}>
      <SkillsManager context={context} />
    </ToastProvider>,
  );
  await screen.getByText("Create new prompt skill", { exact: true }).click();
  await screen.getByRole("textbox", { name: "Skill name" }).fill(created.name);
  await screen.getByRole("button", { name: "Create prompt", exact: true }).click();

  const immediateOpen = page.getByRole("button", { name: "Open", exact: true });
  expect(immediateOpen.elements()).toHaveLength(1);
  await immediateOpen.click();
  expect(adapter.openCreatedSkill).toHaveBeenCalledExactlyOnceWith(createdCopy.ref);

  await act(() => replace(fixtures.discoveredCreateReceipt));
  const receiptOpen = screen.getByRole("button", { name: "Open", exact: true });
  await receiptOpen.click();
  expect(adapter.openCreatedSkill).toHaveBeenNthCalledWith(2, createdCopy.ref);
  await act(() => replace(fixtures.createdCopyDetail));
  const detail = screen.getByRole("region", { name: "Skill details" });
  expect(detail.getByRole("heading", { name: created.name }).element()).toBeVisible();

  await act(() => replace(fixtures.createdCopyOtherTarget));
  expect(receiptOpen.element()).toBeDisabled();
  expect(receiptOpen.element()).toHaveAccessibleDescription("These details are out of date.");

  const undiscovered = fixtures.undiscoveredCreateReceipt;
  const incompleteReceipt = undiscovered.fileReceipt;
  if (incompleteReceipt?.kind !== "created") throw new Error("Missing undiscovered Create receipt");
  await act(() =>
    replace({
      ...undiscovered,
      fileReceipt: {
        ...incompleteReceipt,
        discovered: true,
        pin: { kind: "not-attempted", reason: "not-requested" },
      },
    }),
  );
  expect(receiptOpen.elements()).toHaveLength(0);
  expect(
    screen.getByText("The provider has not reported this skill yet.", { exact: true }).element(),
  ).toBeVisible();
});

it.each([
  [fixtures.draft.target, "target-changed", "The target changed. Your draft was kept."],
  [
    fixtures.creationOptions.target,
    "no-providers",
    "No provider instance is available for skill creation.",
  ],
] as const)(
  "keeps a create draft whose provider is missing (%s)",
  async (target, error, message) => {
    using _focus = mockSkillsFocus();
    const { adapter, replace } = setup("creationOptions");
    const { context, creatableInstances } = fixtures.creationOptions;
    const original = creatableInstances[0]!;
    adapter.createSkill.mockResolvedValueOnce({ ok: false, error });
    await using screen = await render(<SkillsManager context={context} />);
    await screen.getByText("Create new prompt skill", { exact: true }).click();
    const name = screen.getByRole("textbox", { name: "Skill name" });
    const description = screen.getByRole("textbox", { name: "Description" });
    const body = screen.getByRole("textbox", { name: "Skill instructions" });
    const location = screen.getByRole("combobox", { name: "Skill location" });
    const pin = screen.getByRole("checkbox", { name: "Pin if the provider discovers this skill" });
    const submit = screen.getByRole("button", { name: "Create prompt" });
    await name.fill("my-draft");
    await description.fill("A draft description");
    await body.fill("Keep these instructions.");
    await pin.click();
    await act(() =>
      replace({
        ...fixtures.creationOptions,
        target,
        creatableInstances: [
          {
            ...original,
            instanceId: ProviderInstanceId.make("claude-other"),
            driver: ProviderDriverKind.make("claudeAgent"),
            label: "Claude Other",
          },
        ],
      }),
    );
    expect(submit.elements()).toHaveLength(1);
    expect(location.element()).toHaveTextContent("Project");
    expect(pin.element()).toBeChecked();
    expect(
      screen.getByText("The draft's provider is unavailable on this target.").element(),
    ).toBeVisible();
    await submit.click();
    expect(adapter.createSkill).toHaveBeenCalledWith(
      {
        instanceId: original.instanceId,
        scope: "project",
        name: "my-draft",
        description: "A draft description",
        body: "Keep these instructions.",
      },
      true,
      fixtures.creationOptions.target.id,
    );
    await expect.element(screen.getByRole("alert").getByText(message)).toBeVisible();
    expect(name.element()).toHaveValue("my-draft");
    expect(description.element()).toHaveValue("A draft description");
    expect(body.element()).toHaveValue("Keep these instructions.");
  },
);

it("reviews model selection intents and keeps the review on a rejected target change", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, replace } = setup("local");
  const { context, target } = fixtures.local;
  adapter.commitSelection.mockResolvedValueOnce(results.targetChanged);
  await using screen = await render(<SkillsManager context={context} />);
  const detail = screen.getByRole("region", { name: "Skill details" });
  await detail.getByRole("button", { name: "Select component" }).click();
  expect(adapter.previewSelectionIntent).toHaveBeenLastCalledWith("component");
  await act(() => replace(fixtures.localComponentReview));
  await expect.element(detail.getByText(/Blocked MCP/)).toBeVisible();
  await expect
    .element(detail.getByRole("button", { name: "Save reviewed selection" }))
    .toBeDisabled();
  await detail.getByRole("button", { name: "Remove review-kit" }).click();
  expect(adapter.previewRemoveSelection).toHaveBeenCalledWith(
    expect.objectContaining({ packageId: "review-kit" }),
  );
  await detail.getByRole("button", { name: "Select whole package" }).click();
  expect(adapter.previewSelectionIntent).toHaveBeenLastCalledWith("whole");
  await act(() => replace({ ...fixtures.localReviewReady, target: fixtures.draft.target }));
  await detail.getByRole("button", { name: "Save reviewed selection" }).click();
  expect(adapter.commitSelection).toHaveBeenCalledWith(target.id);
  await expect.element(detail.getByText("The target changed. Your draft was kept.")).toBeVisible();
  await expect.element(detail.getByText("Review selection changes")).toBeVisible();
  await detail.getByRole("button", { name: "Discard selection review" }).click();
  expect(adapter.discardSelectionReview).toHaveBeenCalledOnce();
  expect(adapter.previewSelection).not.toHaveBeenCalled();
});

it("explains disabled Connect tools and retries the model's failed detail in place", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, replace } = setup("noRegistryConfig");
  await using screen = await render(<SkillsManager context={fixtures.noRegistryConfig.context} />);
  const tools = screen.getByRole("button", { name: "Package tools", exact: true });
  await expect.element(tools).toBeDisabled();
  await expect
    .element(tools)
    .toHaveAccessibleDescription("The Connect registry is not configured.");
  await act(() => replace(fixtures["pullError-incompatible"]));
  const detail = screen.getByRole("region", { name: "Skill details" });
  await expect
    .element(detail.getByRole("alert"))
    .toHaveTextContent("Update the server to use this feature.");
  await detail.getByRole("button", { name: "Retry", exact: true }).click();
  expect(adapter.retryDetail).toHaveBeenCalledOnce();
  expect(adapter.openDetail).not.toHaveBeenCalled();
  expect(adapter.previewPull).not.toHaveBeenCalled();
});

it("keeps a named Connect launch pending through account and directory startup", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, replace } = setup("namedToolsBeforeObservation");
  const { context } = fixtures.namedToolsBeforeObservation;
  const localPackageFilter = fixtures.exactPackageFilterApplied.localPackageFilter!;
  await using screen = await render(
    <SkillsManager context={context} localPackageFilter={localPackageFilter} />,
  );
  expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ context }));
  expect(adapter.setLocalPackageFilter).toHaveBeenCalledExactlyOnceWith(localPackageFilter);
  expect(adapter.setLocalPackageFilter.mock.invocationCallOrder[0]).toBeLessThan(
    adapter.setVisible.mock.invocationCallOrder[0]!,
  );
  const pending = screen.getByRole("status", { name: "Package tools" });
  const tools = screen.getByRole("region", { name: "Package tools" });
  expect(pending.elements()).toHaveLength(1);
  expect(pending.element()).toHaveTextContent("Team · Loading Connect spaces…");
  expect(tools.elements()).toHaveLength(0);

  await act(() => replace(fixtures.namedToolsWaitingForSession));
  expect(pending.element()).toHaveTextContent("Sign in to Connect to open Team.");
  expect(tools.elements()).toHaveLength(0);
  expect(screen.getByRole("button", { name: "Dismiss", exact: true }).elements()).toHaveLength(1);

  await act(() => replace(fixtures.namedToolsWaitingForDirectory));
  expect(pending.element()).toHaveTextContent("Team · Loading Connect spaces…");
  expect(tools.elements()).toHaveLength(0);

  await act(() => replace(fixtures.namedToolsWaitingForKnownTeam));
  expect(pending.element()).toHaveTextContent("Team · Could not load Connect spaces.");
  const retry = screen.getByRole("button", { name: "Retry teams", exact: true });
  expect(retry.elements()).toHaveLength(1);
  expect(pending.element().parentElement).toContainElement(retry.element());
  await retry.click();
  expect(adapter.retryTeams).toHaveBeenCalledOnce();

  await act(() => replace(fixtures.namedToolsOpened));
  expect(pending.elements()).toHaveLength(0);
  expect(tools.getByRole("heading", { name: "QA Team" }).element()).toBeVisible();
  expect(adapter.openConnectTools).not.toHaveBeenCalled();

  await act(() => replace(fixtures.namedToolsWaitingForSession));
  await screen.getByRole("button", { name: "Dismiss", exact: true }).click();
  expect(adapter.closePackageTools).toHaveBeenCalledOnce();
  expect(pending.elements()).toHaveLength(0);
});

it("shows the model's rejected Connect link without opening account tools", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, replace } = setup("namedToolsWaitingForSession");
  const context = { ...fixtures.namedToolsWaitingForSession.context, packageTools: true };
  await using screen = await render(<SkillsManager context={context} />);

  await act(() => replace(fixtures.namedToolsWaitingForDirectory));
  await act(() => replace(fixtures.namedToolsSpaceNotFound));
  const rejected = screen.getByRole("alert", { name: "Package tools" });
  expect(rejected.elements()).toHaveLength(1);
  expect(rejected.element()).toHaveTextContent(
    "Team · This Connect space is not available in your account.",
  );
  expect(screen.getByRole("region", { name: "Package tools" }).elements()).toHaveLength(0);
  expect(adapter.openConnectTools).not.toHaveBeenCalled();
  const close = screen.getByRole("button", { name: "Dismiss", exact: true });
  expect(close.elements()).toHaveLength(1);
  await close.click();
  expect(adapter.closePackageTools).toHaveBeenCalledOnce();
  expect(rejected.elements()).toHaveLength(0);
});

it("keeps package widgets wired to the open detail's tools capability", async () => {
  using _focus = mockSkillsFocus();
  const { replace } = setup("scopedPackageToolsDirectoryLoading");
  const { detailStatus: _detailStatus, ...loading } = fixtures.scopedPackageToolsDirectoryLoading;
  replace({ ...loading, teams: fixtures.namedToolsWaitingForDirectory.teams });
  await using screen = await render(<SkillsManager context={loading.context} />);

  const tools = screen.getByRole("region", { name: "Package tools" });
  const widget = tools.getByTestId("connect-tools-widget");
  expect(
    tools.getByText("Checking that these details are still current…", { exact: true }).elements(),
  ).toHaveLength(1);
  expect(widget.element()).toHaveAttribute("data-enabled", "false");
  expect(widget.element().parentElement).toHaveAttribute("inert");

  await act(() => replace(fixtures.namedToolsOpened));
  expect(widget.element()).toHaveAttribute("data-scope", loading.context.connectScope!);
  expect(widget.element()).toHaveAttribute("data-enabled", "true");
  expect(widget.element().parentElement).not.toHaveAttribute("inert");

  const local = fixtures.registeredCheckoutTools;
  const target = local.toolsTarget;
  if (target?.kind !== "local") throw new Error("Missing Local tools target");
  await act(() =>
    replace({
      ...local,
      detail: {
        kind: "package",
        target,
        revisions: [],
        nextCursor: null,
        error: null,
        actions: [],
        tools: { enabled: false, reason: "denied" },
      },
    }),
  );
  expect(tools.getByTestId("local-tools-widget").element()).toHaveAttribute(
    "data-connected",
    "false",
  );
  expect(
    tools
      .getByText("This action is unavailable for the current connection or target.", {
        exact: true,
      })
      .elements(),
  ).toHaveLength(1);
});

it.each(["pull", "publish"] as const)(
  "uses the published space label in the %s review",
  async (key) => {
    using _focus = mockSkillsFocus();
    const { update } = setup(key);
    const { context, detail } = fixtures[key];
    if (detail?.kind !== "pull" && detail?.kind !== "publish")
      throw new Error("Missing relay review");
    update({
      detail: { ...detail, spaceLabel: { kind: "team", displayName: "Reviewed Team" } },
      teams: [],
    });
    await using screen = await render(<SkillsManager context={context} />);
    const review = screen.getByRole("region", { name: "Skill details" });
    expect(review.getByText("Reviewed Team", { exact: true }).elements()).toHaveLength(1);
    const environment =
      detail.kind === "pull" ? detail.destinationLabel : detail.sourceEnvironmentLabel;
    expect(review.getByText(environment, { exact: true }).elements()).toHaveLength(1);
  },
);

it("restores keyboard focus to a result, or the Results heading if it has gone", async () => {
  using _focus = mockSkillsFocus();
  const { update } = setup("coalesced");
  const connect = fixtures.connect.detail;
  if (connect?.kind !== "connect") throw new Error("Missing Connect fixture");
  await using screen = await render(<SkillsManager context={fixtures.coalesced.context} />);
  const opener = screen.getByRole("button", { name: "Remote Review", exact: true });
  await opener.click();
  const detail = screen.getByRole("region", { name: "Skill details" });
  await act(() => update({ detail: connect, controls: fixtures.connect.controls }));
  expect(document.activeElement).toBe(detail.element());
  await screen.getByRole("searchbox", { name: "Search skills" }).click();
  await detail.getByRole("button", { name: "Close details" }).click();
  expect(document.activeElement).toBe(opener.element());
  await opener.click();
  await act(() => update({ detail: connect }));
  await act(() => update({ detail: { ...connect, row: { ...connect.row, id: "another" } } }));
  expect(document.activeElement).toBe(detail.element());
  await act(() => update({ rows: [], emptyReason: "no-match" }));
  await detail.getByRole("button", { name: "Close details" }).click();
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Results" }).element());
});

it("chooses a published checkout and returns to the group", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, replace } = setup("groupPicker");
  await using screen = await render(<SkillsManager context={fixtures.groupPicker.context} />);
  const views = screen.getByRole("group", { name: "Skills views" });
  await screen.getByRole("button", { name: "/second", exact: true }).click();
  expect(adapter.selectProject).toHaveBeenCalledWith(
    fixtures.groupPicker.projectChoices[1]!.project.projectId,
  );
  await act(() => replace(fixtures.groupProjectSelected));
  await views.getByRole("button", { name: "Environment", exact: true }).click();
  expect(adapter.setTab).toHaveBeenCalledExactlyOnceWith("environment");
  await act(() =>
    replace({
      ...fixtures.groupProjectSelected,
      tab: "environment",
      target: { ...fixtures.groupProjectSelected.target, project: null, checkout: null },
    }),
  );
  expect(screen.getByText("Choose project checkout", { exact: true }).elements()).toHaveLength(0);
  await screen.getByRole("button", { name: "Choose another checkout" }).click();
  expect(adapter.returnToGroup).toHaveBeenCalledOnce();
  await screen.getByRole("button", { name: "Refresh", exact: true }).click();
  expect(adapter.refresh).toHaveBeenCalledOnce();

  await act(() => replace(fixtures.scratch));
  expect(views.getByRole("button", { name: "Project" }).elements()).toHaveLength(0);
  expect(screen.getByRole("button", { name: "Inspect checkout pin" }).elements()).toHaveLength(0);
});

it("labels a Team package without revisions from its published space", async () => {
  using _focus = mockSkillsFocus();
  const { replace } = setup("emptyNamedTeamPackage");
  const named = fixtures.emptyNamedTeamPackage;
  const teamRow = named.rows[0]!;
  await using screen = await render(<SkillsManager context={named.context} />);

  const row = screen.getByRole("list", { name: "Skill results" }).getByRole("listitem");
  expect.soft(row.getByText("QA Team", { exact: true }).elements()).toHaveLength(1);
  expect(row.getByText("Unknown source", { exact: true }).elements()).toHaveLength(0);
  await act(() => replace({ ...named, teams: [] }));
  const tools = screen.getByRole("region", { name: "Package tools" });
  expect.soft(tools.getByRole("heading", { name: "QA Team" }).elements()).toHaveLength(1);

  await act(() => replace(fixtures.emptyUnresolvedTeamPackage));
  expect.soft(row.getByText("Team", { exact: true }).elements()).toHaveLength(1);
  expect.soft(tools.getByRole("heading", { name: "Team", exact: true }).elements()).toHaveLength(1);
  expect(tools.element().textContent).not.toContain(named.context.connectScope);

  await act(() =>
    replace({
      ...named,
      teams: [],
      detail: { kind: "connect", row: teamRow, action: null, spaceLabel: teamRow.spaceLabel! },
    }),
  );
  expect(
    screen
      .getByRole("region", { name: "Skill details" })
      .getByText("QA Team", { exact: true })
      .elements(),
  ).toHaveLength(1);
});

it("places row-level Package tools from the published row capability", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, replace, update } = setup("rowToolsSearch");
  const { context, rows } = fixtures.rowToolsSearch;
  const [inventory, remote] = rows;
  await using screen = await render(<SkillsManager context={context} />);
  const results = screen.getByRole("list", { name: "Skill results" });
  const tools = results.getByRole("button", { name: "Package tools", exact: true });
  expect(tools.elements()).toHaveLength(1);
  await tools.click();
  expect(adapter.openPackageTools).toHaveBeenCalledExactlyOnceWith(remote!.ref);

  await act(() => replace(fixtures.suspendedRowTools));
  expect(tools.element()).toBeDisabled();
  expect(tools.element()).toHaveAccessibleDescription("Return to Skills to continue.");
  await act(() => update({ rows: [inventory!, { ...remote!, tools: inventory!.tools }] }));
  expect(tools.elements()).toHaveLength(0);
});

it("uses the chosen Connect chip, review destination and removal reference", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, replace, update } = setup("coalesced");
  const row = fixtures.coalesced.rows[0]!;
  const team = fixtures.coalesced.teams.find((entry) => entry.ref.scope !== "private")!;
  await using screen = await render(<SkillsManager context={fixtures.coalesced.context} />);
  const tools = screen.getByRole("button", { name: "Package tools for QA Team", exact: true });
  await tools.click();
  expect(adapter.openPackageTools).toHaveBeenCalledExactlyOnceWith(undefined, team.ref);
  expect(adapter.openConnectTools).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Remote Review in QA Team" }).click();
  expect(adapter.openDetail).toHaveBeenCalledWith(row.ref, row.connectActions[1]!.ref.source);
  await screen.getByRole("checkbox", { name: "QA Team" }).click();
  expect(adapter.setTeamScope).toHaveBeenCalledWith(team.ref.scope, false);
  await act(() => update({ teams: fixtures.checkout.teams }));
  expect(tools.element()).toBeDisabled();
  expect(tools.element()).toHaveAccessibleDescription("Select this team to use its skills.");
  await act(() => replace(fixtures.connect));
  const value = fixtures.connect.detail;
  if (value?.kind !== "connect") throw new Error("Missing Connect detail");
  const action = value.remoteActions?.find(({ ref }) => ref.source.scope === team.ref.scope);
  const personal = value.remoteActions?.find(({ ref }) => ref.source.scope === "private");
  if (!action || !personal) throw new Error("Missing Connect actions");
  const detail = screen.getByRole("region", { name: "Skill details" });
  await detail.getByRole("button", { name: /^Review pull to / }).click();
  expect(adapter.previewPull).toHaveBeenCalledExactlyOnceWith(
    action.ref,
    action.pull[0]!.environmentId,
  );
  await expect.element(detail.getByRole("button", { name: "Remove revision" })).toBeDisabled();
  await act(() => replace({ ...fixtures.connect, detail: { ...value, action: personal.ref } }));
  await detail.getByRole("button", { name: "Remove revision" }).click();
  expect(adapter.removeRevision).not.toHaveBeenCalled();
  await detail.getByRole("button", { name: "Confirm removal" }).click();
  expect(adapter.removeRevision).toHaveBeenCalledExactlyOnceWith(personal.ref);
  await act(() => replace(fixtures.pull));
  await detail.getByRole("button", { name: "Import confirmed revision" }).click();
  expect(adapter.confirmRelayReview).toHaveBeenCalledOnce();
  await act(() => replace(fixtures.publishTooLarge));
  await expect
    .element(detail.getByRole("button", { name: "Publish revision" }))
    .toHaveAccessibleDescription("This revision exceeds the registry limits.");
});

it("uses exact continuation capabilities for sources and revision heads", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, replace } = setup("truncatedHead");
  await using screen = await render(<SkillsManager context={fixtures.truncatedHead.context} />);
  await screen.getByRole("button", { name: "Load more from Personal" }).click();
  expect(adapter.loadMore).toHaveBeenCalledExactlyOnceWith("private");
  const row = screen.getByRole("list", { name: "Skill results" }).getByRole("listitem");
  await row.getByText("Revision actions").click();
  await row.getByRole("button", { name: "Continue revision" }).click();
  expect(adapter.continueHead).toHaveBeenCalledExactlyOnceWith(
    fixtures.truncatedHead.rows[0]!.connectActions[0]!.ref,
  );
  await act(() => replace(fixtures.suspendedWindow));
  const pager = screen.getByRole("button", { name: "Back to first results" });
  await expect.element(pager).toBeDisabled();
  await expect.element(pager).toHaveAccessibleDescription("Return to Skills to continue.");
  await act(() => replace(fixtures.nextResultWindow));
  await pager.click();
  expect(adapter.backToFirstResults).toHaveBeenCalledOnce();
});

it("uses published checkout diagnostics and lock actions and closes the nested detail", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, replace } = setup("checkout");
  await using screen = await render(<SkillsManager context={fixtures.checkout.context} />);
  const detail = screen.getByRole("region", { name: "Skill details" });
  expect(detail.getByRole("heading", { name: "Thread worktree" }).element()).toBeVisible();
  const writeActions = detail.getByRole("button", {
    name: /^(Write checkout lock|Generate lock|Regenerate lock)$/,
  });
  expect(writeActions.elements()).toHaveLength(0);
  for (const [fixture, writeLabel, diagnostic] of [
    ["lockCurrent", null, "Lock is current."],
    ["lockRegenerate", "Regenerate lock", "Lock is stale"],
    ["lockInvalid", "Regenerate lock", "Lock is invalid"],
    [
      "lockUnreadable",
      null,
      "Lock is unreadable. Fix or delete t3.library.lock.json, then generate it again.",
    ],
    ["lockBlockedMcp", null, "Remove blocked MCP components before writing the lock."],
    ["lockSelectionConflict", null, "Resolve selection conflicts before writing the lock."],
    ["lockUnwritable", null, "Worktree missing"],
  ] as const) {
    await act(() => replace(fixtures[fixture]));
    expect.soft(detail.getByText(diagnostic, { exact: true }).elements()).toHaveLength(1);
    expect
      .soft(writeActions.elements().map((button) => button.textContent))
      .toEqual(writeLabel ? [writeLabel] : []);
  }
  await act(() => replace(fixtures.lockNeedsInspection));
  const generate = detail.getByRole("button", { name: "Generate lock", exact: true });
  expect(generate.elements()).toHaveLength(1);
  expect(generate.element()).toBeDisabled();
  expect(generate.element()).toHaveAccessibleDescription(
    "Inspect the checkout again before writing the lock.",
  );
  await act(() => replace(fixtures.registeredCheckoutTools));
  expect(detail.getByRole("heading", { name: "Registered checkout" }).element()).toBeVisible();
  await generate.click();
  expect(adapter.writeLock).toHaveBeenCalledOnce();
  await detail.getByRole("button", { name: "Close details" }).click();
  expect(adapter.closeDetail).toHaveBeenCalledOnce();
  expect(adapter.closePackageTools).not.toHaveBeenCalled();
});

const available = { enabled: true, reason: null } as const;
const done = { ok: true, value: undefined } as const;
const installOffer = {
  id: "fixture-install" as SkillsOperationOffer["id"],
  intent: "install",
  destination: { kind: "project", projectName: "Example checkout" },
  skillName: "review",
  modes: operation.ready.choices.modes,
  capability: available,
  claudeAliasOption: false,
} satisfies SkillsOperationOffer;

function setupPlacement(key: keyof typeof fixtures = "inventory") {
  const mock = setup(key);
  const { update } = mock;
  const adapter = Object.assign(mock.adapter, {
    openOperation: vi.fn(async (): Promise<SkillsOperationResult> => {
      update({ operation: operation.ready });
      return done;
    }),
    setOperationChoice: vi.fn(async (): Promise<SkillsOperationResult> => done),
    confirmOperation: vi.fn(async (): Promise<SkillsOperationResult> => done),
    closeOperation: vi.fn(() => update({ operation: null })),
    openOperationHistory: vi.fn(async () => {
      update({ operation: null, operationHistory: history.view });
      return done;
    }),
    closeOperationHistory: vi.fn(() => update({ operationHistory: null })),
    loadMoreOperationHistory: vi.fn(async () => done),
    refreshOperation: vi.fn(async () => done),
    previewOperationUndo: vi.fn(async () => {
      update({ operation: operation.readyRepair });
      return done;
    }),
    reopenLocalTools: vi.fn(() => ({ ok: true, value: undefined }) as const),
    openInventoryFile: vi.fn(),
  });
  return { ...mock, adapter };
}

it("starts Install in Copy, switches preview mode, and confirms only the rendered token", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, update } = setupPlacement("local");
  const { detail, context } = fixtures.local;
  if (detail?.kind !== "local") throw new Error("Missing Local detail");
  update({ detail: { ...detail, operations: [installOffer] } });
  adapter.setOperationChoice.mockImplementation(async () => {
    update({
      operation: {
        ...operation.readyLink,
        confirmToken: "fixture-link-confirm" as typeof operation.ready.confirmToken,
      },
    });
    return done;
  });
  await using screen = await render(<SkillsManager context={context} />);
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  await screen.getByRole("button", { name: /^Install ·/ }).click();
  expect(adapter.openOperation).toHaveBeenCalledWith(installOffer.id, { mode: "copy" });
  expect(button("Copy").element()).toHaveAttribute("aria-pressed", "true");
  await act(() =>
    update({
      operation: {
        ...operation.ready,
        choices: {
          ...operation.ready.choices,
          modes: [
            operation.ready.choices.modes[0],
            { mode: "link", capability: { enabled: false, reason: "link-needs-registered" } },
          ],
        },
      },
    }),
  );
  expect(button("Link").element()).toBeDisabled();
  expect(button("Link").element()).toHaveAccessibleDescription(
    "Link requires a registered project checkout.",
  );
  await act(() => update({ operation: operation.ready }));
  await button("Link").click();
  expect(adapter.setOperationChoice).toHaveBeenCalledWith({ mode: "link" });
  await expect.element(screen.getByText(/some providers may ignore symlinks/i)).toBeVisible();
  await expect.element(screen.getByText(/Claude alias is missing/i)).toBeVisible();
  await button("Confirm").click();
  expect(adapter.confirmOperation).toHaveBeenCalledExactlyOnceWith("fixture-link-confirm");
});

it("shows History without Confirm or a resend when the operation result is unknown", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, update } = setupPlacement();
  update({ operation: { ...operation.interrupted, tryAgain: null } });
  await using screen = await render(<SkillsManager context={fixtures.inventory.context} />);
  const detail = screen.getByRole("region", { name: "Skill operation", exact: true });
  expect(detail.getByRole("button", { name: "Confirm", exact: true }).elements()).toHaveLength(0);
  expect(detail.getByRole("button", { name: "Try again", exact: true }).elements()).toHaveLength(0);
  await detail.getByRole("button", { name: "Operation History" }).click();
  expect(adapter.openOperationHistory).toHaveBeenCalledOnce();
});

it("renders overwrite, repair and setup disclosures and the corrective command", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, update } = setupPlacement();
  const command = "git rm --cached .agents/skills/review";
  update({ operation: { ...operation.refusedOverwrite, correctiveCommand: command } });
  await using screen = await render(<SkillsManager context={fixtures.inventory.context} />);
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  expect(screen.getByText(command, { exact: true }).element().tagName).toBe("CODE");
  using copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await button("Copy command").click();
  expect(copy).toHaveBeenCalledExactlyOnceWith(command);
  await button("Overwrite local edits").click();
  expect(adapter.setOperationChoice).toHaveBeenCalledWith({ overwriteEdited: true });
  await act(() => update({ operation: operation.readyOverwrite }));
  await expect.element(screen.getByText("This will overwrite local edits.")).toBeVisible();
  await act(() => update({ operation: operation.readyRepair }));
  expect(button("Restore saved copy").element()).toHaveAttribute("aria-pressed", "true");
  await button("Acknowledge").click();
  expect(adapter.setOperationChoice).toHaveBeenCalledWith({ disposition: "acknowledge" });
  await expect.element(screen.getByText("This checkout is no longer registered.")).toBeVisible();
  await act(() =>
    update({
      operation: {
        ...operation.ready,
        title: { intent: "setup", direction: "forward", mode: null, disposition: null },
        choices: {
          modes: [],
          selectedMode: null,
          dispositions: [],
          selectedDisposition: null,
          claudeAlias: { value: false, capability: available },
        },
        setupKeepsDirectories: true,
      },
    }),
  );
  await screen.getByRole("checkbox", { name: "Add the Claude alias" }).click();
  expect(adapter.setOperationChoice).toHaveBeenCalledWith({ claudeAlias: true });
  await expect.element(screen.getByText(/Undo keeps the directories/)).toBeVisible();
});

it("uses published parity actions and counts", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, replace } = setupPlacement();
  replace(parity.clearSelection);
  await using screen = await render(<SkillsManager context={parity.clearSelection.context} />);
  await screen.getByRole("button", { name: "Clear all", exact: true }).click();
  expect(adapter.previewSelectionIntent).toHaveBeenCalledWith("clear");
  await act(() => replace(parity.localToolsReopen));
  await screen.getByRole("button", { name: "Reopen Package tools for Review Kit" }).click();
  expect(adapter.reopenLocalTools).toHaveBeenCalledOnce();
  await act(() => replace(parity.tabCounts));
  await expect.element(screen.getByRole("button", { name: /^WS Connect.*1\+/ })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /^Project.*1/ })).toBeVisible();
  await act(() =>
    replace({
      ...parity.deliveredInventory,
      unlistedPlacements: [
        {
          id: "unlisted",
          name: { kind: "package", displayName: "Retired Review Kit" },
          mode: "link",
          intent: "unlinked",
          observation: "missing",
          operations: [{ ...installOffer, intent: "relink", modes: [] }],
        },
      ],
    }),
  );
  await expect.element(screen.getByText("Delivered by T3", { exact: true })).toBeVisible();
  const unlisted = screen.getByRole("region", { name: "Other placements" });
  expect(unlisted.getByText("Retired Review Kit").element()).toHaveAttribute("dir", "auto");
  await unlisted.getByRole("button", { name: /^Relink ·/ }).click();
  expect(adapter.openOperation).toHaveBeenCalledWith(installOffer.id);
});

it("discards file drafts for History and returns to History after closing its review", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, update } = setupPlacement();
  update({ controls: { ...fixtures.inventory.controls, openOperationHistory: available } });
  await using screen = await render(<SkillsManager context={fixtures.inventory.context} />);
  const editor = screen.getByRole("textbox", { name: "Skill file" });
  await editor.fill("# Unsaved\n");
  await screen.getByRole("button", { name: "Operation History" }).click();
  expect(editor.elements()).toHaveLength(0);
  const pane = screen.getByRole("region", { name: "Operation History" });
  await expect.element(pane.getByText("Install · Copy")).toBeVisible();
  await pane.getByRole("button", { name: "Load more" }).click();
  expect(adapter.loadMoreOperationHistory).toHaveBeenCalledOnce();
  await pane.getByRole("button", { name: "Refresh" }).click();
  const [{ opId }] = history.view.items;
  expect(adapter.refreshOperation).toHaveBeenCalledExactlyOnceWith(opId);
  await pane.getByRole("button", { name: "Undo" }).click();
  expect(adapter.previewOperationUndo).toHaveBeenCalledWith(opId, "undo");
  expect(pane.elements()).toHaveLength(0);
  await screen.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.element(pane).toBeVisible();
  await act(() =>
    update({
      operationHistory: { status: "error", error: "operation-failed", items: [], more: null },
    }),
  );
  await pane.getByRole("button", { name: "Retry" }).click();
  expect(adapter.openOperationHistory).toHaveBeenCalledTimes(2);
  await pane.getByRole("button", { name: "Close History" }).click();
  expect(editor.element()).toHaveValue("# Review\n");
});

it("opens the draft file target issued by the adapter", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, replace } = setupPlacement();
  const { detail, target, context } = parity.draftOpenFile;
  if (detail?.kind !== "inventory" || !detail.openFile || !target.project) {
    throw new Error("Missing draft file offer");
  }
  replace(parity.draftOpenFile);
  const value = {
    kind: "draft",
    environmentId: target.environmentId,
    projectId: target.project.projectId,
    cwd: "/checkout",
    path: "/checkout/.agents/skills/review/SKILL.md",
  } satisfies SkillsFileOpenTarget;
  adapter.openInventoryFile.mockReturnValue({ ok: true, value });
  const onOpenFile = vi.fn();
  await using screen = await render(<SkillsManager context={context} onOpenFile={onOpenFile} />);
  await screen.getByRole("button", { name: "Open file", exact: true }).click();
  expect(adapter.openInventoryFile).toHaveBeenCalledExactlyOnceWith(detail.openFile.id);
  expect(onOpenFile).toHaveBeenCalledExactlyOnceWith(value);
});

it("suppresses duplicate toasts on intentional preparing close and snapshot-visible failures", async () => {
  using _focus = mockSkillsFocus();
  const { adapter, update } = setupPlacement();
  const pendingPreview = Promise.withResolvers<SkillsOperationResult>();
  adapter.openOperation.mockImplementationOnce(() => {
    update({ operation: operation.preparing });
    return pendingPreview.promise;
  });
  update({ scopeOperations: [installOffer] });
  using toastSpy = vi.spyOn(toastManager, "add");
  await using screen = await render(<SkillsManager context={fixtures.inventory.context} />);
  await screen.getByRole("button", { name: /^Install ·/ }).click();
  await screen.getByRole("button", { name: "Close operation" }).click();
  await act(async () => {
    pendingPreview.resolve({ ok: false, error: "target-changed" });
    await pendingPreview.promise;
  });
  expect(toastSpy).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: /^Install ·/ }).click();
  adapter.confirmOperation.mockImplementationOnce(async () => {
    update({ operation: operation.interrupted });
    return { ok: false, error: "operation-failed" };
  });
  await screen.getByRole("button", { name: "Confirm", exact: true }).click();
  expect(toastSpy).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "Close operation" }).click();
  await screen.getByRole("button", { name: /^Install ·/ }).click();
  adapter.confirmOperation.mockResolvedValueOnce({ ok: false, error: "denied" });
  await screen.getByRole("button", { name: "Confirm", exact: true }).click();
  expect(toastSpy).toHaveBeenCalledOnce();
});
