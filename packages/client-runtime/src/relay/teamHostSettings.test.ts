import { EnvironmentId } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { AVAILABLE_CONNECTION_STATE, ConnectionTransientError } from "../connection/model.ts";
import {
  TeamHostConnections,
  type TeamHostConnection,
  type TeamHostConnectionState,
  type TeamHostTarget,
} from "../connection/teamHostConnections.ts";
import { managedRelaySessionAtom, type ManagedRelaySession } from "./managedRelayState.ts";
import { createTeamHostSettings } from "./teamHostSettings.ts";

const target: TeamHostTarget = {
  teamId: "example-team",
  environmentId: EnvironmentId.make("team-host"),
  enrollmentId: "example-enrollment",
  origins: ["https://team.example.test"],
  grantId: "example-grant",
  grantVersion: 1,
  profile: "trusted-operator",
  permissions: ["orchestration:read", "orchestration:operate"],
};
const viewerAccess = {
  profile: "viewer",
  permissions: ["orchestration:read"],
  expiresAtEpochMs: 20_000,
} as const;
const firstConnection: TeamHostConnectionState = {
  access: viewerAccess,
  closed: false,
  connection: { ...AVAILABLE_CONNECTION_STATE, phase: "connected", generation: 1 },
};

const setup = Effect.fn("TestTeamHostSettings.setup")(function* () {
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  const session = {
    kind: "ws-connect",
    accountId: "member",
    readAccessToken: () => Effect.succeed("account-bearer"),
    onUnauthorized: () => undefined,
  } satisfies ManagedRelaySession;
  registry.set(managedRelaySessionAtom, session);
  const connection = yield* SubscriptionRef.make(firstConnection);
  const directory = yield* SubscriptionRef.make<ReadonlyArray<TeamHostTarget>>([target]);
  const closed: TeamHostConnectionState = {
    connection: AVAILABLE_CONNECTION_STATE,
    closed: true,
    access: null,
  };
  const handle: TeamHostConnection = {
    state: SubscriptionRef.changes(connection),
    disconnect: SubscriptionRef.set(connection, closed),
    retry: Effect.void,
    run: () =>
      Effect.fail(
        new ConnectionTransientError({
          reason: "session-pending",
          detail: "No route is needed in this fixture.",
        }),
      ),
    follow: () => Stream.empty,
  };
  const connect = vi.fn<TeamHostConnections["Service"]["connect"]>(() => Effect.succeed(handle));
  const runtime = Atom.runtime(
    Layer.merge(
      SecureRandom.layerWebCrypto,
      Layer.succeed(TeamHostConnections, {
        directory: SubscriptionRef.changes(directory),
        list: SubscriptionRef.get(directory),
        connect,
      }),
    ),
  );
  const settings = createTeamHostSettings(runtime, "web");
  yield* AtomRegistry.mount(registry, settings.view);
  type View = NonNullable<Atom.Type<typeof settings.view>>;
  const when = (predicate: (view: View) => boolean) =>
    AtomRegistry.toStream(registry, settings.view).pipe(
      Stream.filter((view): view is View => view !== null && predicate(view)),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  const waitForDirectory = () => when((view) => view.status === "ready" && view.rows.length === 1);
  return {
    registry,
    session,
    handle,
    directory,
    connection,
    closed,
    connect,
    settings,
    when,
    waitForDirectory,
  };
});

describe("team host settings", () => {
  it.effect("uses the issued host grant, then discards the workspace when the handle closes", () =>
    Effect.gen(function* () {
      const { registry, handle, settings, connection, closed, when, waitForDirectory } =
        yield* setup();
      const listed = (yield* waitForDirectory()).rows[0]!;
      expect(listed.assignedProfile).toBe("trusted-operator");
      expect(settings.workspace(registry, listed)).toBeNull();
      yield* Effect.promise(() => settings.connect(registry, listed.target));
      const viewer = (yield* when((view) => view.rows[0]?.activeProfile === "viewer")).rows[0]!;
      const viewerWorkspace = settings.workspace(registry, viewer);
      expect(viewerWorkspace).not.toBeNull();
      expect(viewerWorkspace?.send).toBeNull();

      const operator: TeamHostConnectionState = {
        ...firstConnection,
        connection: { ...firstConnection.connection, generation: 2 },
        access: { ...viewerAccess, profile: "trusted-operator", permissions: target.permissions },
      };
      yield* SubscriptionRef.set(connection, operator);
      const upgraded = (yield* when((view) => view.rows[0]?.activeProfile === "trusted-operator"))
        .rows[0]!;
      const operatorWorkspace = settings.workspace(registry, upgraded);
      expect(operatorWorkspace).not.toBeNull();
      expect(operatorWorkspace?.send).toBeTypeOf("function");
      expect(operatorWorkspace?.shell).not.toBe(viewerWorkspace?.shell);

      yield* SubscriptionRef.set(connection, closed);
      const disconnected = (yield* when((view) => view.rows[0]?.state?.closed === true)).rows[0]!;
      expect(settings.workspace(registry, disconnected)).toBeNull();
      yield* Effect.promise(() => settings.disconnect(registry, handle));
      expect(registry.get(settings.view)?.rows[0]?.handle).toBeUndefined();
    }),
  );

  it.effect("drops the previous account generation's handle and rejects its old row action", () =>
    Effect.gen(function* () {
      const { registry, session, settings, directory, connect, when, waitForDirectory } =
        yield* setup();
      const initial = yield* waitForDirectory();
      yield* Effect.promise(() => settings.connect(registry, initial.rows[0]!.target));
      const replacement = { ...target };
      registry.set(managedRelaySessionAtom, { ...session });
      yield* SubscriptionRef.set(directory, [replacement]);
      const current = yield* when((view) => view.rows[0]?.target === replacement);
      expect(current.generation).not.toEqual(initial.generation);
      expect(current.rows[0]?.handle).toBeUndefined();
      yield* Effect.promise(() => settings.connect(registry, initial.rows[0]!.target));
      expect(connect).toHaveBeenCalledOnce();
    }),
  );
});
