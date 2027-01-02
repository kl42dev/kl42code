import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { SidebarProjectSnooze } from "../threads/SidebarProjectSnooze";
import * as Dialog from "../../components/ui/Dialog";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { DEFAULT_SNOOZE_PRESETS, INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ environments: new Set<string>(), update: vi.fn() }));

vi.mock("react-native", () => ({
  View: "div",
  Pressable: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) =>
    atom === "connected"
      ? [...mocks.environments]
      : atom === "configs"
        ? new Map()
        : mocks.environments,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../state/presentation", () => ({ connectedEnvironmentIdsAtom: "connected" }));
vi.mock("../../state/server", () => ({ environmentServerConfigsAtom: "configs" }));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: { get: () => mocks.environments },
}));
vi.mock("../../state/projects", () => ({ projectEnvironment: { update: "update" } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mocks.update }));
vi.mock("../../state/use-wake-project", () => ({ projectSnoozeEnvironmentsAtom: null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/ListRowLayout", () => ({ ListRowLayout: () => null }));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: (props: { label: string; description: string; onPress: () => void }) => (
    <button onClick={props.onPress}>{`${props.label}: ${props.description}`}</button>
  ),
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: (props: {
    title: string;
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
  }) => (
    <button onClick={() => props.onPressAction({ nativeEvent: { event: "snooze:indefinite" } })}>
      {props.title}
    </button>
  ),
}));
vi.mock("../threads/CustomSnoozeSheet", () => ({ CustomSnoozeSheet: () => null }));
vi.mock("../threads/thread-row-menu", () => ({ buildThreadRowSnoozePresetActions: () => [] }));

import { ProjectSnoozeRow, useProjectGroupSnooze } from "./ProjectSnoozeRow";

const archivedAt = "2026-01-02T00:00:00.000Z";
const snoozedUntil = INDEFINITE_SNOOZE_UNTIL;
const expired = { snoozedUntil: "2026-01-02T00:00:00.000Z" };
const WAKE_ALL = "Wake project: Snoozed until you wake it.";
const WAKE_ONE = "Wake project: Snoozed on 1 of 2 checkouts.";
const SNOOZE = "Snooze project";

function Harness(props: {
  readonly members: ReadonlyArray<EnvironmentProject>;
  readonly onChange: (members: ReadonlyArray<string>, snoozedUntil: string | null) => void;
}) {
  const snooze = useProjectGroupSnooze(props.members);
  return snooze ? (
    <ProjectSnoozeRow
      snooze={snooze}
      presets={DEFAULT_SNOOZE_PRESETS}
      disabled={false}
      onChange={(members, until) =>
        props.onChange(
          members.map(({ id }) => id),
          until,
        )
      }
    />
  ) : null;
}

type Patch = Partial<Pick<EnvironmentProject, "archivedAt" | "snoozedUntil">>;

const checkouts = (patches: ReadonlyArray<Patch | undefined>) =>
  patches.map((patch, index) => ({
    id: ProjectId.make("ab"[index]!),
    environmentId: EnvironmentId.make("ab"[index]!),
    archivedAt: null,
    snoozedUntil: null,
    ...patch,
  })) as unknown as ReadonlyArray<EnvironmentProject>;

/** Mounts the row for checkouts `a` and `b`. Disposing it also restores the real clock. */
function mountRow(readOnly?: string) {
  mocks.environments = new Set(["a", "b"].filter((id) => id !== readOnly));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const onChange = vi.fn();
  const buttons = () => [...container.querySelectorAll("button")];
  return {
    show: (members: ReadonlyArray<EnvironmentProject>) =>
      act(async () => root.render(<Harness members={members} onChange={onChange} />)),
    labels: () => buttons().map((button) => button.textContent),
    /** Each button's label with the change it made. */
    pressAll: async () => {
      const pressed = buttons();
      for (const button of pressed) await act(async () => button.click());
      return pressed.map((button, index) => [button.textContent, ...onChange.mock.calls[index]!]);
    },
    [Symbol.asyncDispose]: async () => {
      await act(async () => root.unmount());
      vi.useRealTimers();
      vi.unstubAllGlobals();
    },
  };
}

it.each<{
  name: string;
  members: [Patch, Patch?];
  readOnly?: string;
  offers: Array<[string, ReadonlyArray<string>, string | null]>;
}>([
  { name: "nothing is snoozed", members: [{}, {}], offers: [[SNOOZE, ["a", "b"], snoozedUntil]] },
  {
    name: "every checkout is snoozed",
    members: [{ snoozedUntil }, { snoozedUntil }],
    offers: [[WAKE_ALL, ["a", "b"], null]],
  },
  {
    name: "a wake reached only the first checkout",
    members: [{}, { snoozedUntil }],
    offers: [
      [WAKE_ONE, ["b"], null],
      [SNOOZE, ["a", "b"], snoozedUntil],
    ],
  },
  {
    name: "one snooze ran out",
    members: [expired, { snoozedUntil }],
    offers: [
      [WAKE_ONE, ["b"], null],
      [SNOOZE, ["a", "b"], snoozedUntil],
    ],
  },
  {
    name: "a checkout is archived",
    members: [{}, { archivedAt }],
    offers: [[SNOOZE, ["a"], snoozedUntil]],
  },
  {
    name: "a snoozed checkout is archived",
    members: [{}, { archivedAt, snoozedUntil }],
    offers: [
      [WAKE_ONE, ["b"], null],
      [SNOOZE, ["a"], snoozedUntil],
    ],
  },
  {
    name: "the only checkout is archived and snoozed",
    members: [{ archivedAt, snoozedUntil }],
    offers: [[WAKE_ALL, ["a"], null]],
  },
  {
    name: "one snoozed checkout refuses changes",
    members: [{ snoozedUntil }, { snoozedUntil }],
    readOnly: "a",
    offers: [[WAKE_ALL, ["b"], null]],
  },
  { name: "an awake checkout refuses changes", members: [{}, {}], readOnly: "a", offers: [] },
])("offers what it can when $name", async ({ members, readOnly, offers }) => {
  await using row = mountRow(readOnly);
  await row.show(checkouts(members));
  expect(await row.pressAll()).toEqual(offers);
});

const at = (time: string) => `2026-01-02T${time}.000Z`;

it.each([
  { name: "a minute later", wakesAt: "10:02:00", reconnectsAt: "10:03:00" },
  { name: "in the same minute", wakesAt: "10:02:20", reconnectsAt: "10:02:30" },
])(
  "shows a checkout as awake when it reconnects $name after its snooze ran out",
  async ({ wakesAt, reconnectsAt }) => {
    vi.useFakeTimers({ now: Date.parse(at("10:00:00")) });
    await using row = mountRow();
    const [a, b] = checkouts([{ snoozedUntil }, { snoozedUntil: at(wakesAt) }]);
    await row.show([a!]);
    expect(row.labels()).toEqual([WAKE_ALL]);

    await act(async () =>
      vi.advanceTimersByTime(Date.parse(at(reconnectsAt)) - Date.parse(at("10:00:00"))),
    );
    await row.show([a!, b!]);
    expect(await row.pressAll()).toEqual([
      [WAKE_ONE, ["a"], null],
      [SNOOZE, ["a", "b"], snoozedUntil],
    ]);
  },
);

it("leaves out of a wake a checkout whose snooze ran out since the last render", async () => {
  vi.useFakeTimers({ now: Date.parse(at("10:00:00")) });
  await using row = mountRow();
  await row.show(checkouts([{ snoozedUntil }, { snoozedUntil: at("10:02:00") }]));
  // A suspended app: the clock moved on, its timers have not run yet.
  vi.setSystemTime(Date.parse(at("10:03:00")));
  expect((await row.pressAll()).map(([, members]) => members)).toEqual([["a"]]);
});

it.each(["single", "partial", "interrupt"] as const)(
  "SidebarProjectSnooze handles a %s failure",
  async (scenario) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
    const projects = checkouts(
      scenario === "partial" ? [{ snoozedUntil }, { snoozedUntil }] : [{}],
    ).map((member) => ({ ...member, title: "Repo " + member.id }));
    mocks.environments = new Set(projects.map((member) => member.environmentId));
    vi.mocked(Dialog.alert).mockClear();
    mocks.update.mockReset();
    if (scenario === "partial") mocks.update.mockResolvedValueOnce(AsyncResult.success(undefined));
    mocks.update.mockResolvedValueOnce(
      AsyncResult.failure(
        scenario === "interrupt" ? Cause.interrupt() : Cause.fail(new Error("Update refused")),
      ),
    );
    const scope = {
      key: "repo",
      title: "Repo",
      representative: projects[0]!,
      projects,
      projectRefs: projects.map(({ environmentId, id }) => ({ environmentId, projectId: id })),
      pinned: false,
      archived: false,
    };
    await act(async () => root.render(<SidebarProjectSnooze scope={scope} />));
    await act(async () => container.querySelector("button")!.click());
    expect(mocks.update).toHaveBeenCalledTimes(projects.length);
    if (scenario === "interrupt") expect(Dialog.alert).not.toHaveBeenCalled();
    else
      expect(Dialog.alert).toHaveBeenCalledWith(
        'Failed to update "' + projects.at(-1)!.title + '"',
        "Update refused",
      );
  },
);
