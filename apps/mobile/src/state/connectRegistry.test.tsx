import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { expect, it } from "@effect/vitest";
import {
  ManagedRelay,
  managedRelaySessionAtom,
  wsConnectOriginAtom,
} from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import { AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vite-plus/test";

import { NativeWorkspaceTabActivityContext } from "../native/v5-workspace-context";
import { useConnectRegistryWorkflow } from "./connectRegistry";

const mocks = vi.hoisted(() => ({
  focused: true,
  foreground: true,
  run: vi.fn(),
}));

vi.mock("@react-navigation/native", () => ({ useIsFocused: () => mocks.focused }));
vi.mock("../features/cloud/wsConnect", () => ({
  useHasConnectRegistryPublicConfig: () => useAtomValue(wsConnectOriginAtom) !== null,
}));
vi.mock("../lib/appState", () => ({ useAppActive: () => mocks.foreground }));
vi.mock("../lib/runtime", () => ({ runtime: { runPromiseExit: mocks.run } }));
vi.mock("../lib/uuid", () => ({ uuidv4: () => "unused" }));
vi.mock("./library", () => ({ library: {} }));
vi.mock("./server", () => ({ serverEnvironment: {} }));

function Library() {
  const [, state] = useConnectRegistryWorkflow();
  return <p>{state.availability.status}</p>;
}

const setup = Effect.fnUntraced(function* () {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  const root = createRoot(container);
  const origin = "https://relay.test";
  registry.set(wsConnectOriginAtom, origin);
  const getCapabilities = vi.fn(() =>
    Effect.succeed({
      schemaVersion: 1,
      portableSchemaVersion: 1,
      limits: {
        revisionDecodedBytes: 1,
        revisionFiles: 1,
        requestBodyBytes: 1,
        accountStoredBytes: 1,
        accountRevisions: 1,
        accountProjects: 1,
        projectPlacements: 1,
        selectionEntries: 1,
        pageSize: 1,
      },
    }),
  );
  const listPackages = vi.fn(() => Effect.succeed({ packages: [], nextCursor: null }));
  const listProjects = vi.fn(() => Effect.succeed({ projects: [], nextCursor: null }));
  const relay = {
    relayUrl: origin,
    registry: { getCapabilities, listPackages, listProjects },
  } as unknown as ManagedRelay.ManagedRelayClient["Service"];
  const run = yield* FiberSet.makeRuntimePromise<ManagedRelay.ManagedRelayClient>().pipe(
    Effect.provideService(ManagedRelay.ManagedRelayClient, relay),
  );
  mocks.run
    .mockReset()
    .mockImplementation(<A, E>(effect: Effect.Effect<A, E, ManagedRelay.ManagedRelayClient>) =>
      run(Effect.exit(effect)),
    );

  return {
    getCapabilities,
    listPackages,
    listProjects,
    container,
    render({ focused = true, foreground = true, active = true } = {}) {
      mocks.focused = focused;
      mocks.foreground = foreground;
      return act(async () =>
        root.render(
          <RegistryContext.Provider value={registry}>
            <NativeWorkspaceTabActivityContext value={{ active, isActive: () => active }}>
              <Library />
            </NativeWorkspaceTabActivityContext>
          </RegistryContext.Provider>,
        ),
      );
    },
    signIn: () =>
      act(async () => {
        registry.set(managedRelaySessionAtom, {
          kind: "ws-connect",
          accountId: "fixture-account",
          registryOrigin: origin,
          readAccessToken: () => Effect.succeed("fixture"),
          onUnauthorized: () => {},
        });
      }),
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
    },
  };
});

it.effect.each([
  { name: "covered", focused: false },
  { name: "in an inactive tab", active: false },
  { name: "in the background", foreground: false },
])("waits until Library is shown again after sign-in while $name", (visibility) =>
  Effect.gen(function* () {
    using screen = yield* setup();
    yield* Effect.promise(async () => {
      await screen.render();
      expect(screen.container.textContent).toBe("signed-out");
      await screen.render(visibility);
      await screen.signIn();
      expect(screen.getCapabilities.mock.calls.length).toBe(0);

      await screen.render();
      expect(screen.getCapabilities).toHaveBeenCalledTimes(1);
      expect(screen.listPackages).toHaveBeenCalledTimes(1);
      expect(screen.listProjects).toHaveBeenCalledTimes(1);
      expect(screen.container.textContent).toBe("ready");
    });
  }),
);
