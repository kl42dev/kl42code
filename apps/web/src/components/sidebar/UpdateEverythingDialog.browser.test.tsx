import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { createRef } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import type { RunningWorkItem } from "~/state/runningWork";
import type { ServerUpdateAvailability } from "@t3tools/client-runtime/state/server";
import { act, render } from "../../../test/render";
import { startMachineUpdate } from "./machineUpdates";
import { UpdateEverythingDialog } from "./UpdateEverythingDialog";
import type { MachineUpdateRow } from "./updateEverything.logic";
import { setUpdateEverythingRun, useUpdateEverythingRun } from "./updateEverythingRun";

const mocks = vi.hoisted(() => ({
  work: new Map<string, ReadonlyArray<RunningWorkItem>>(),
  availability: new Map<string, ServerUpdateAvailability>(),
}));
vi.mock("~/state/runningWork", () => ({
  runningWorkAtom: Atom.family((id: string) => Atom.make(() => mocks.work.get(id) ?? [])),
}));
vi.mock("~/state/serverUpdateAvailability", () => ({
  serverUpdateAvailabilityAtom: (id: string) =>
    Atom.make(() => mocks.availability.get(id) ?? { status: "available" }),
}));

const FROM = "0.1.12-nightly.20261121.kl42-900012.1";
const TO = "0.1.12-nightly.20261121.kl42-900012.2";

function server(label: string, overrides: Partial<MachineUpdateRow> = {}): MachineUpdateRow {
  const environmentId = EnvironmentId.make(label);
  return {
    environmentId,
    label,
    connected: true,
    app: "server",
    currentVersion: FROM,
    targetVersion: TO,
    server: { environmentId, serverLabel: label, selfUpdate: "boot-service", targetVersion: TO },
    providers: [],
    reason: null,
    ...overrides,
  };
}

function setup({
  work = {},
  availability = {},
}: {
  work?: Record<string, ReadonlyArray<RunningWorkItem>>;
  availability?: Record<string, ServerUpdateAvailability>;
} = {}) {
  mocks.work = new Map(Object.entries(work));
  mocks.availability = new Map(Object.entries(availability));
  setUpdateEverythingRun(() => null);
}

function View({
  rows,
  onStart,
}: {
  readonly rows: ReadonlyArray<MachineUpdateRow>;
  readonly onStart: (row: MachineUpdateRow, installable: boolean) => void;
}) {
  return (
    <UpdateEverythingDialog
      open
      onOpenChange={() => {}}
      rows={rows}
      run={useUpdateEverythingRun()}
      local={null}
      localReady={false}
      onStart={onStart}
      onRetry={() => {}}
      triggerRef={createRef<HTMLButtonElement>()}
    />
  );
}

const renderView = (
  rows: ReadonlyArray<MachineUpdateRow>,
  onStart: (row: MachineUpdateRow, installable: boolean) => void = () => {},
) =>
  render(
    <RegistryContext value={appAtomRegistry}>
      <View rows={rows} onStart={onStart} />
    </RegistryContext>,
  );

const row = (label: string) => page.getByRole("listitem", { name: label, exact: true });

describe("UpdateEverythingDialog", () => {
  it("offers no server update that the machine cannot install, and still offers its providers", async () => {
    setup({ availability: { rack: { status: "unpublished" }, mini: { status: "unpublished" } } });
    const started = vi.fn();
    const mini = server("mini", {
      providers: [{ name: "Codex", currentVersion: "1.0.0", targetVersion: "1.1.0" }],
    });
    await using _screen = await renderView([server("studio"), server("rack"), mini], started);

    await expect.element(row("rack").getByText(/no such release is published/)).toBeVisible();
    expect(row("rack").getByRole("button").elements()).toEqual([]);
    await userEvent.click(page.getByRole("button", { name: "Update all" }));
    expect(started.mock.calls.map(([target, installable]) => [target.label, installable])).toEqual([
      ["studio", true],
      ["mini", false],
    ]);
  });

  it("names the running work and interrupts it only after Force update", async () => {
    setup({
      work: {
        studio: [
          {
            key: "thread",
            kind: "thread",
            title: "Fix login",
            project: "T3",
            provider: "Codex",
            startedAt: null,
            resumes: true,
          },
          {
            key: "terminal",
            kind: "terminal",
            title: "vp run dev",
            project: "T3",
            provider: null,
            startedAt: null,
            resumes: false,
          },
        ],
      },
    });
    const restart = vi.fn(async () => ({ status: "updated" }) as const);
    const studio = server("studio");
    await using _screen = await renderView([studio]);
    await act(() => {
      startMachineUpdate(
        {
          environmentId: studio.environmentId!,
          label: "studio",
          server: studio.server,
          fromVersion: FROM,
          providers: [],
        },
        { restart, hasRunningWork: async () => true, whenIdle: () => new Promise(() => {}) },
      );
    });

    const question = page.getByRole("group", { name: "Running work on studio" });
    await expect.element(question.getByText("Fix login")).toBeVisible();
    await expect.element(question.getByText("can resume")).toBeVisible();
    await expect.element(question.getByText("vp run dev")).toBeVisible();
    await expect.element(question.getByText("stops")).toBeVisible();
    await expect.element(page.getByText("0 of 1 updated · 1 needs a decision")).toBeVisible();
    expect(restart).not.toHaveBeenCalled();

    await userEvent.click(question.getByRole("button", { name: "Force update studio" }));
    await vi.waitFor(() => expect(restart).toHaveBeenCalledWith({ force: true }));
  });
});
