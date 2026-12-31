import { RegistryContext } from "@effect/atom-react";
import { type DesktopUpdateState, EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { MachineUpdatesView } from "./MachineUpdatesView";
import { SidebarUpdatePill } from "./SidebarUpdatePill";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import type { MachineUpdateRow } from "./updateEverything.logic";
import { setMachineUpdatesOpen, setUpdateEverythingRun } from "./updateEverythingRun";

const mocks = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    update: null as DesktopUpdateState | null,
    hasUpdates: false,
    rows: [] as ReadonlyArray<MachineUpdateRow>,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify: () => {
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("../../state/desktopUpdate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/desktopUpdate")>()),
  useDesktopUpdateState: (await import("react")).useSyncExternalStore.bind(
    null,
    mocks.subscribe,
    () => mocks.update,
  ),
}));
// The pill only renders in the desktop app.
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  isElectron: true,
}));
vi.mock("./useUpdateEverything", () => ({
  useUpdateEverything: () => ({
    hasUpdates: mocks.hasUpdates,
    summary: "Update everything",
    machineRows: mocks.rows,
    start: vi.fn(),
  }),
}));

function nightlyUpdate(releaseNotes: DesktopUpdateState["releaseNotes"]): DesktopUpdateState {
  return {
    enabled: true,
    status: "available",
    channel: "nightly",
    currentVersion: "0.0.50-nightly.1",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: "0.0.50-nightly.2",
    downloadedVersion: null,
    releaseNotes,
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

const RELEASE_NOTES: DesktopUpdateState["releaseNotes"] = [
  { version: "0.0.50-nightly.2", items: ["Faster sidebar."], totalItems: 1 },
];

function setup(
  update: DesktopUpdateState | null,
  {
    hasUpdates = false,
    rows = [],
  }: { hasUpdates?: boolean; rows?: ReadonlyArray<MachineUpdateRow> } = {},
) {
  mocks.update = update;
  mocks.hasUpdates = hasUpdates;
  mocks.rows = rows;
  setUpdateEverythingRun(() => null);
  setMachineUpdatesOpen(false);
}

function publish(update: DesktopUpdateState | null) {
  return act(() => {
    mocks.update = update;
    mocks.notify();
  });
}

// The run and the view live in the app's registry, outside React.
const pill = (
  <RegistryContext value={appAtomRegistry}>
    <SidebarUpdatePill />
    <MachineUpdatesView />
  </RegistryContext>
);

const releaseNotes = () => document.querySelector('[aria-label="Update release notes"]');

describe("SidebarUpdatePill release notes", () => {
  it("closes when the release notes stop applying", async () => {
    setup(nightlyUpdate(RELEASE_NOTES));
    await using _screen = await render(pill);
    await userEvent.tab();
    await vi.waitFor(() => expect(releaseNotes()).not.toBeNull());

    await publish(nightlyUpdate([]));
    await vi.waitFor(() => expect(releaseNotes()).toBeNull());
  });

  it("opens when release notes arrive while the trigger has keyboard focus", async () => {
    setup(nightlyUpdate([]));
    await using _screen = await render(pill);
    await userEvent.tab();
    expect(releaseNotes()).toBeNull();

    await publish(
      nightlyUpdate([
        {
          version: "0.0.50-nightly.2",
          items: ["**One-time tasks.** Pick a date."],
          totalItems: 1,
          stats: "3 changes from 2 contributors",
          footer: "Plus 2 more bug fixes.",
        },
      ]),
    );
    await expect.element(page.getByText("One-time tasks.", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Plus 2 more bug fixes.")).toBeVisible();
  });
});

describe("SidebarUpdatePill machine updates", () => {
  const openUpdates = (screen: Awaited<ReturnType<typeof render>>) => {
    const button = screen.getByRole("button", { name: "Update everything" });
    return { button, opened: userEvent.click(button) };
  };
  const dialog = () => document.querySelector('[role="dialog"]');

  it("does not refocus the update button after a pointer close", async () => {
    setup(null, { hasUpdates: true });
    await using screen = await render(pill);
    const { button, opened } = openUpdates(screen);
    await opened;
    await userEvent.click(page.getByRole("button", { name: "Close" }).first());

    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(document.activeElement).not.toBe(button.element());
  });

  it("returns focus to the update button after Escape", async () => {
    setup(null, { hasUpdates: true });
    await using screen = await render(pill);
    const { button, opened } = openUpdates(screen);
    await opened;
    await expect.element(page.getByRole("dialog")).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(document.activeElement).toBe(button.element()));
  });

  it("stays open when a run starts, and reopens from the progress it left in the sidebar", async () => {
    setup(null, { hasUpdates: true });
    await using screen = await render(pill);
    await openUpdates(screen).opened;
    await expect.element(page.getByRole("dialog")).toBeVisible();
    const opened = dialog();

    const environmentId = EnvironmentId.make("studio");
    await act(() =>
      setUpdateEverythingRun(() => ({
        localVersion: null,
        phase: "updating",
        restartAt: null,
        machines: [
          {
            environmentId,
            label: "studio",
            updatesProviders: false,
            server: null,
            handedOffVersion: "1.1.0",
            startedAt: 0,
            result: null,
            failure: null,
            providerFailure: null,
          },
        ],
      })),
    );
    // The same element: a remounted view would drop focus and scroll.
    expect(dialog()).toBe(opened);

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(dialog()).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: /studio restarting/ }));
    await expect.element(page.getByRole("dialog")).toBeVisible();
  });
});
