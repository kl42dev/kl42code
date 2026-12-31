import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import { TEAM_HOST_PERMISSIONS } from "@t3tools/contracts/teamHostAccess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  PrimaryConnectionTarget,
  type RuntimeConnectionTarget,
  type TeamHostConnectionTarget,
} from "../connection/model.ts";
import type {
  EnvironmentConnectionPhase,
  EnvironmentPresentation,
} from "../connection/presentation.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import {
  TeamHostConnections,
  type TeamHostDirectory,
  type TeamHostTarget,
} from "../connection/teamHostConnections.ts";
import { teamHostTarget } from "../connection/teamHostTestFixtures.ts";
import { managedRelaySessionAtom, type ManagedRelaySession } from "./managedRelayState.ts";
import { createTeamHostSettings } from "./teamHostSettings.ts";

const host = (environmentId: string, teamId = "team-a"): TeamHostTarget => ({
  teamId,
  teamName: teamId,
  multiTeam: true,
  environmentId: EnvironmentId.make(environmentId),
  enrollmentId: `enrollment-${environmentId}`,
  approvalId: null,
  origins: [`https://${environmentId}.example.test`],
  grantId: `grant-${environmentId}`,
  grantVersion: 1,
  profile: "viewer",
  permissions: TEAM_HOST_PERMISSIONS.viewer,
});
const share = ({ environmentId, enrollmentId, teamId }: TeamHostTarget) =>
  teamHostTarget({ environmentId, enrollmentId, teamId });
const present = (
  target: ConnectionCatalogEntry["target"],
  phase: EnvironmentConnectionPhase,
): readonly [EnvironmentId, EnvironmentPresentation] => [
  target.environmentId,
  {
    entry: { target, profile: Option.none(), enabled: true },
    connection: { phase, error: null, traceId: null },
    serverConfig: null,
    refusedRouteIds: [],
  },
];

describe("team host settings", () => {
  it.effect("connects what is missing and leaves the user's own and open environments alone", () =>
    Effect.gen(function* () {
      const fresh = host("fresh");
      const shared = host("shared");
      const failed = host("failed");
      const own = host("own");
      const elsewhere = host("shared", "team-b");
      const directory: TeamHostDirectory = {
        relayOrigin: "https://relay.example.test",
        accountId: "account-a",
        targets: [fresh, shared, failed, own, elsewhere, host("fresh", "team-b")],
      };
      const registered: Array<TeamHostConnectionTarget> = [];
      const retried: Array<EnvironmentId> = [];
      const removed: Array<EnvironmentId> = [];
      const entries = yield* SubscriptionRef.make<
        ReadonlyMap<EnvironmentId, ConnectionCatalogEntry<RuntimeConnectionTarget>>
      >(new Map());
      const runtime = Atom.runtime(
        Layer.merge(
          Layer.mock(TeamHostConnections)({
            list: Effect.succeed(directory.targets),
            directory: Stream.make(directory),
          }),
          Layer.succeed(EnvironmentRegistry, {
            entries,
            registerTeamHost: (routes: ReadonlyArray<TeamHostConnectionTarget>) =>
              Effect.sync(() => registered.push(...routes)).pipe(Effect.as(true)),
            retryNow: (id: EnvironmentId) => Effect.sync(() => retried.push(id)),
            remove: (id: EnvironmentId) => Effect.sync(() => removed.push(id)),
          } as unknown as EnvironmentRegistry["Service"]),
        ),
      );
      const presentations = Atom.make(
        new Map([
          present(share(shared), "connected"),
          present(share(failed), "error"),
          present(
            new PrimaryConnectionTarget({
              environmentId: own.environmentId,
              label: "Own",
              httpBaseUrl: "https://own.example.test",
              wsBaseUrl: "wss://own.example.test",
            }),
            "connected",
          ),
        ]),
      );
      const settings = createTeamHostSettings(runtime, presentations);
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      registry.set(managedRelaySessionAtom, {
        kind: "ws-connect",
        accountId: "account-a",
      } as ManagedRelaySession);
      registry.mount(settings.view);
      const view = yield* AtomRegistry.toStream(registry, settings.view).pipe(
        Stream.filter((value) => value !== null && value.rows.length > 0),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(view!.rows.map(({ access }) => access.kind)).toEqual([
        "none",
        "shared",
        "shared",
        "own",
        "other-team",
        "none",
      ]);

      yield* Effect.promise(() => settings.connectAll(registry));
      expect(registered.map(({ teamId, environmentId }) => [teamId, environmentId])).toEqual([
        ["team-a", "fresh"],
        ["team-a", "failed"],
      ]);
      expect(retried).toEqual(["fresh", "failed"]);

      // Leaving the list must not touch what the user owns or another team opened.
      for (const { key } of view!.rows)
        yield* Effect.promise(() => settings.disconnect(registry, key));
      expect(removed).toEqual(["shared", "failed"]);
    }),
  );
});
