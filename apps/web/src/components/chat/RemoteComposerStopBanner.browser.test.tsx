import "~/index.css";

import type { ComposerStopSnapshot } from "@t3tools/client-runtime/state/remote-composer-stop";
import fixture from "@t3tools/client-runtime/state/remote-composer-stop.fixture.json" with { type: "json" };
import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import stylesheet from "~/index.css?inline";
import { m } from "~/i18n/messages";
import { act, render } from "../../../test/render";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { remoteComposerStopBannerItem } from "./ThreadActivityBanners";

const headlineCopy = {
  pending: "Stopping remote work…",
  confirmed: "Remote Stop confirmed",
  unverified: "Could not confirm remote Stop",
};
const noticeCopy = {
  local_work: "This thread also has local work. Press Stop again to stop it here.",
  unsupported: "Stop could not be sent this way. Press Stop again.",
  disconnected: "Disconnected while checking remote Stop.",
};
const reasonCopy = {
  removed: "The queued run was removed.",
  cancelled: "The run was cancelled before it started.",
  phase_unsupported: "The run was at a stage this Stop cannot handle.",
  unproven_binding: "The exact run could not be verified.",
  stale_generation: "The original work changed before Stop arrived.",
  mode_limit: "The current thread mode does not allow this Stop.",
  thread_deleted: "The child thread was deleted.",
  already_ended: "The run had already ended.",
  peer_offline: "The destination could not be reached.",
  peer_unsupported: "The destination does not support this Stop.",
  cohort_exceeded: "Too many remote targets for one Stop.",
  local_work: "This Stop only handles remote work.",
  unverified: "No Stop was confirmed for this work.",
};
const entryCopy = { pending: "Pending", confirmed: "Confirmed", unverified: "Unverified" };

it.each(Object.entries(fixture))("renders the %s feedback snapshot", async (_key, value) => {
  const snapshot = value as ComposerStopSnapshot;
  const dismiss = vi.fn();
  const item = remoteComposerStopBannerItem(snapshot, EnvironmentId.make("parent"), dismiss);
  if (snapshot.feedback?.entries.length === 0 && snapshot.notice === null) {
    expect(item).not.toHaveProperty("children");
  }
  await using screen = await render(<ComposerBannerStack items={item ? [item] : []} detached />);

  if (snapshot.feedback === null) {
    expect(screen.container.childElementCount).toBe(0);
    return;
  }
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent(headlineCopy[snapshot.feedback.headline]);
  const rows = screen.getByRole("listitem").elements();
  expect(rows).toHaveLength(snapshot.feedback.entries.length);
  for (const [index, entry] of snapshot.feedback.entries.entries()) {
    const row = rows[index]!;
    expect(row.querySelector("strong")).toHaveTextContent(entryCopy[entry.state]);
    if (entry.reason !== null)
      expect(row.querySelector("p")).toHaveTextContent(reasonCopy[entry.reason]);
    if (entry.destinationLabel === null) expect(row.textContent).not.toContain("Running on");
    else expect(row.textContent).toContain(`Running on ${entry.destinationLabel}`);
    const link = row.querySelector("a");
    if (entry.reverseAction.kind === "open_child") {
      expect(link).toHaveTextContent("Open the child thread to stop it there");
      expect(link).toHaveAttribute("href", "/linked/parent/peer/child");
    } else {
      expect(link).toBeNull();
    }
  }
  if (snapshot.notice !== null) {
    await expect.element(screen.getByText(noticeCopy[snapshot.notice])).toBeVisible();
  }
  const button = screen.getByRole("button", { name: "Dismiss Stop result" });
  if (snapshot.canDismiss) {
    await act(() => (button.element() as HTMLButtonElement).click());
    expect(dismiss).toHaveBeenCalledOnce();
  } else {
    expect(button.query()).toBeNull();
  }
});

it("wraps the German child Stop link within a narrow banner", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  await page.viewport(360, 700);
  const german = "Öffne den untergeordneten Thread, um die Arbeit dort zu stoppen";
  const item = remoteComposerStopBannerItem(
    fixture.phase_unsupported as ComposerStopSnapshot,
    EnvironmentId.make("parent"),
    () => {},
    ((message, variables) => {
      const english = m(message, variables);
      return english === "Open the child thread to stop it there" ? german : english;
    }) as typeof m,
  );
  await using screen = await render(
    <div style={{ width: "328px", maxWidth: "100%" }}>
      <ComposerBannerStack items={item ? [item] : []} detached />
    </div>,
  );
  const banner = screen.container.querySelector("[data-slot=composer-banner]")!;
  const link = screen.getByRole("link", { name: german }).element();
  expect(link.getBoundingClientRect().right).toBeLessThanOrEqual(
    banner.getBoundingClientRect().right,
  );
});
