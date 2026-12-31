import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { DEFAULT_SNOOZE_PRESETS, INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ environments: new Set<string>() }));

vi.mock("react-native", () => ({
  Pressable: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => mocks.environments }));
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
  mocks.environments = new Set(["a", "b"].filter((id) => id !== readOnly));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const onChange = vi.fn();
  const projects = members.map((patch, index) => ({
    id: ProjectId.make("ab"[index]!),
    environmentId: EnvironmentId.make("ab"[index]!),
    archivedAt: null,
    snoozedUntil: null,
    ...patch,
  })) as unknown as ReadonlyArray<EnvironmentProject>;
  try {
    await act(() => root.render(<Harness members={projects} onChange={onChange} />));
    const buttons = [...container.querySelectorAll("button")];
    for (const button of buttons) await act(async () => button.click());
    expect(
      buttons.map((button, index) => [button.textContent, ...onChange.mock.calls[index]!]),
    ).toEqual(offers);
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
