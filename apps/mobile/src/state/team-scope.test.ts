import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

vi.mock("../connection/runtime", async () => {
  const { TeamHostConnections } = await import("@t3tools/client-runtime/connection");
  const Effect = await import("effect/Effect");
  const Layer = await import("effect/Layer");
  const Stream = await import("effect/Stream");
  const { Atom } = await import("effect/reactivity");
  return {
    connectionAtomRuntime: Atom.runtime(
      Layer.succeed(TeamHostConnections, {
        account: Stream.succeed({ status: "pending" as const }),
        directory: Stream.never,
        list: Effect.never,
        open: () => Effect.die("unused"),
      }),
    ),
  };
});
vi.mock("../connection/catalog", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentCatalog: {
      catalogValueAtom: Atom.make({ isReady: true, entries: new Map() }),
    },
  };
});
vi.mock("./preferences", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    mobilePreferencesAtom: Atom.make(AsyncResult.initial(true)).pipe(Atom.keepAlive),
    saveMobilePreferences: {},
  };
});
vi.mock("../features/threads/thread-route-state", () => ({}));
vi.mock("./atom-registry", () => ({}));
vi.mock("./thread-list-reveal", () => ({}));
vi.mock("./use-composer-drafts", () => ({}));

import { mobilePreferencesAtom } from "./preferences";
import { lookingUpTeamAtom } from "./team-scope";

it("stops waiting for the saved team when the relay does not answer", () => {
  vi.useFakeTimers();
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  using _mounted = { [Symbol.dispose]: registry.mount(lookingUpTeamAtom) };
  const preferences = mobilePreferencesAtom as unknown as Atom.Writable<
    AsyncResult.AsyncResult<{ readonly sidebarTeamId: string | null }>
  >;
  expect(registry.get(lookingUpTeamAtom)).toBe(true);

  registry.set(preferences, AsyncResult.success({ sidebarTeamId: "design" }));
  expect(registry.get(lookingUpTeamAtom)).toBe(true);
  vi.advanceTimersByTime(10_000);
  expect(registry.get(lookingUpTeamAtom)).toBe(false);
});
