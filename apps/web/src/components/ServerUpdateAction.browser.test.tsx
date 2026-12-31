import { RegistryContext } from "@effect/atom-react";
import { AuthSessionState, type EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render, type Screen } from "../../test/render";

type SessionResult = AsyncResult.AsyncResult<AuthSessionState, Error>;
const testState = vi.hoisted(() => ({
  updateServer: vi.fn(),
  sessionAtom: null as unknown,
}));

vi.mock(import("~/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSession: {
      ...actual.environmentSession,
      sessionStateAtom: (() => testState.sessionAtom) as never,
    },
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => testState.updateServer) as never,
}));

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { ServerUpdateAction } from "./ServerUpdateAction";
import {
  setMachineUpdatesOpen,
  setUpdateEverythingRun,
  updateEverythingRunAtom,
  useMachineUpdatesOpen,
} from "./sidebar/updateEverythingRun";

const decodeSessionState = Schema.decodeUnknownSync(AuthSessionState);

const legacyAuth = {
  policy: "remote-reachable",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["bearer-access-token"],
  sessionCookieName: "t3_session",
} as const;

const currentSession = {
  authenticated: true,
  scopes: ["environment:maintain"],
  auth: {
    ...legacyAuth,
    serverUpdateScope: "environment:maintain",
  },
} as const satisfies AuthSessionState;

let sessionAtom: Atom.Writable<SessionResult>;

function setSession(session: SessionResult) {
  appAtomRegistry.set(sessionAtom, session);
}

function setup() {
  testState.updateServer.mockReset();
  sessionAtom = Atom.make<SessionResult>(AsyncResult.success(currentSession));
  testState.sessionAtom = sessionAtom;
  setUpdateEverythingRun(() => null);
  setMachineUpdatesOpen(false);
}

const button = (screen: Screen) => screen.container.querySelector("button")!;
const click = (screen: Screen) => act(async () => button(screen).click());

function renderAction() {
  return render(
    <RegistryContext value={appAtomRegistry}>
      <ServerUpdateAction
        environmentId={"env-test" as EnvironmentId}
        serverLabel="Test server"
        selfUpdate="boot-service"
        targetVersion="0.0.31"
      />
      <ViewState />
    </RegistryContext>,
  );
}

const ViewState = () => <output>{useMachineUpdatesOpen() ? "view open" : "view closed"}</output>;

describe("ServerUpdateAction", () => {
  it.each([
    { serverUpdateScope: undefined, scopes: ["orchestration:operate"], allowed: true },
    { serverUpdateScope: undefined, scopes: ["orchestration:read"], allowed: false },
    {
      serverUpdateScope: "environment:maintain",
      scopes: ["orchestration:operate"],
      allowed: false,
    },
    {
      serverUpdateScope: "environment:maintain",
      scopes: ["environment:maintain"],
      allowed: true,
    },
  ] as const)(
    "only opens the update view, with scope $serverUpdateScope and grant $scopes",
    async ({ serverUpdateScope, scopes, allowed }) => {
      setup();
      setSession(
        AsyncResult.success(
          decodeSessionState({
            ...currentSession,
            scopes,
            auth: {
              ...legacyAuth,
              ...(serverUpdateScope === undefined ? {} : { serverUpdateScope }),
            },
          }),
        ),
      );

      await using screen = await renderAction();
      expect(button(screen).disabled).toBe(!allowed);
      await click(screen);

      expect(screen.container.textContent).toContain(allowed ? "view open" : "view closed");
      // The view checks the release first; one that is missing must not start from here.
      expect(appAtomRegistry.get(updateEverythingRunAtom)).toBeNull();
      expect(testState.updateServer).not.toHaveBeenCalled();
    },
  );

  it("disables the action once maintenance access is removed", async () => {
    setup();
    await using screen = await renderAction();
    await act(() => setSession(AsyncResult.success({ ...currentSession, scopes: [] })));
    expect(button(screen).disabled).toBe(true);
    await click(screen);
    expect(testState.updateServer).not.toHaveBeenCalled();
  });
});
