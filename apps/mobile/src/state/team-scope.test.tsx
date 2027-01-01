import { RegistryContext } from "@effect/atom-react";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import { createTeamScopesAtom, type TeamScopes } from "@t3tools/client-runtime/state/team-scope";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ threadShell: null as object | null }));

vi.mock("@t3tools/client-runtime/state/team-scope", async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  const scopes = Atom.make({ teams: [], shares: new Map(), status: "provisional" }).pipe(
    Atom.keepAlive,
  );
  return { ...(await importOriginal<object>()), createTeamScopesAtom: () => scopes };
});
vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("./preferences", async () => {
  const Effect = await import("effect/Effect");
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    mobilePreferencesAtom: Atom.make(AsyncResult.initial(true)).pipe(Atom.keepAlive),
    saveMobilePreferences: { label: "save", run: () => Effect.void },
  };
});
vi.mock("./entities", () => ({ useQuietThreadShell: () => mocks.threadShell }));
vi.mock("./thread-list-reveal", async () => {
  const { Atom } = await import("effect/reactivity");
  return { threadListRevealRequestAtom: Atom.make(null).pipe(Atom.keepAlive) };
});
vi.mock("./use-composer-drafts", () => ({ useComposerDraft: () => ({}) }));

import { unavailableThreadReplacement } from "../features/threads/thread-route-hydration";
import { makeRawThreadShell } from "../test-fixtures";
import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom } from "./preferences";
import { lookingUpTeamAtom, readTeamScope, useFollowOpenedThread } from "./team-scope";

const preferences = mobilePreferencesAtom as unknown as Atom.Writable<
  AsyncResult.AsyncResult<{ readonly sidebarTeamId: string | null }>
>;

it("stops waiting for the saved team when the relay does not answer", () => {
  vi.useFakeTimers();
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  using _mounted = { [Symbol.dispose]: registry.mount(lookingUpTeamAtom) };
  expect(registry.get(lookingUpTeamAtom)).toBe(true);

  registry.set(preferences, AsyncResult.success({ sidebarTeamId: "design" }));
  expect(registry.get(lookingUpTeamAtom)).toBe(true);
  vi.advanceTimersByTime(10_000);
  expect(registry.get(lookingUpTeamAtom)).toBe(false);
});

function OpenThread() {
  useFollowOpenedThread({ environmentId: "studio", threadId: "linked" });
  return null;
}

it("stays in the team for a link to a missing thread, and follows the thread once it is known", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  const scopes = createTeamScopesAtom(
    ...([] as unknown as Parameters<typeof createTeamScopesAtom>),
  ) as Atom.Writable<TeamScopes>;
  const design = {
    id: "design",
    label: "Design",
    environmentIds: new Set([EnvironmentId.make("design-host")]),
    onDevice: true,
  };
  appAtomRegistry.set(scopes, { teams: [design], shares: new Map(), status: "confirmed" });
  appAtomRegistry.set(preferences, AsyncResult.success({ sidebarTeamId: "design" }));
  const root = createRoot(document.createElement("div"));
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  const render = () =>
    act(() =>
      root.render(
        <RegistryContext value={appAtomRegistry}>
          <OpenThread />
        </RegistryContext>,
      ),
    );
  render();
  expect(readTeamScope().team?.id).toBe("design");
  // The route of the missing thread then asks for the project instead of starting on its machine.
  expect(
    unavailableThreadReplacement({
      mode: "code",
      environmentId: "studio",
      teamScope: readTeamScope(),
      projects: [{ environmentId: EnvironmentId.make("studio") }],
      isScratch: () => false,
    }),
  ).toEqual({ kind: "draft", project: undefined });

  mocks.threadShell = presentThreadShell(EnvironmentId.make("studio"), {
    ...makeRawThreadShell(),
    id: ThreadId.make("linked"),
  });
  render();
  expect(readTeamScope().team).toBeNull();
});
