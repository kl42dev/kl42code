import { EnvironmentId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

import {
  ConnectionRegistration,
  ConnectionCredential,
  ConnectionProfile,
} from "../connection/catalog.ts";
import {
  type ConnectionTarget,
  PersistedConnectionTarget,
  TeamHostConnectionTarget,
} from "../connection/model.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
import { StoredPullRequestRoutingPermission } from "../connection/pullRequestRoutingPermissions.ts";
import * as Persistence from "./persistence.ts";

export const StoredConnectionCredential = Schema.Struct({
  connectionId: Schema.String,
  credential: ConnectionCredential,
});
export type StoredConnectionCredential = typeof StoredConnectionCredential.Type;

export const ConnectionCatalogDocument = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  targets: Schema.Array(PersistedConnectionTarget),
  profiles: Schema.Array(ConnectionProfile),
  credentials: Schema.Array(StoredConnectionCredential),
  remoteDpopTokens: Schema.Array(TokenStore.RemoteDpopAccessToken),
  // Pull request routing grants. The field name predates the rename and stays, so older and
  // newer clients sharing this document keep reading and revoking the same grants.
  githubRoutingPermissions: Schema.optionalKey(Schema.Array(StoredPullRequestRoutingPermission)),
  disabledEnvironmentIds: Schema.Array(EnvironmentId).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  // Outside `targets`, whose strict union would make an older client reject the whole catalog. A
  // record this client cannot read drops the shared environments, never the user's own.
  teamHosts: Schema.optionalKey(
    Schema.Array(TeamHostConnectionTarget).pipe(Schema.catchDecoding(() => Effect.succeedNone)),
  ),
  // Outside `targets` and `credentials`, so no reader, an older client included, connects with one.
  unconfirmedRegistrations: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        stageId: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
        stagedAt: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
        registration: ConnectionRegistration,
        routes: Schema.Array(PersistedConnectionTarget),
      }),
    ),
  ),
});
export type ConnectionCatalogDocument = typeof ConnectionCatalogDocument.Type;

export const EMPTY_CONNECTION_CATALOG_DOCUMENT: ConnectionCatalogDocument = Object.freeze({
  schemaVersion: 1,
  targets: [],
  profiles: [],
  credentials: [],
  remoteDpopTokens: [],
  disabledEnvironmentIds: [],
});

export function replaceCatalogValue<A>(
  values: ReadonlyArray<A>,
  key: (value: A) => string,
  next: A,
): ReadonlyArray<A> {
  const nextKey = key(next);
  return [...values.filter((value) => key(value) !== nextKey), next];
}

export function removeCatalogValue<A>(
  values: ReadonlyArray<A>,
  key: (value: A) => string,
  removedKey: string,
): ReadonlyArray<A> {
  return values.filter((value) => key(value) !== removedKey);
}

function connectionIdOf(target: ConnectionTarget): string | null {
  switch (target._tag) {
    case "PrimaryConnectionTarget":
    case "RelayConnectionTarget":
    case "TeamHostConnectionTarget":
      return null;
    case "BearerConnectionTarget":
    case "SshConnectionTarget":
      return target.connectionId;
  }
}

function routeKey(target: ConnectionTarget): string {
  return connectionIdOf(target) ?? target._tag;
}

function removeRouteMetadata(
  document: ConnectionCatalogDocument,
  removed: ReadonlyArray<ConnectionTarget>,
): ConnectionCatalogDocument {
  const connectionIds = new Set(removed.flatMap((target) => connectionIdOf(target) ?? []));
  const relayRemoved = removed.some((target) => target._tag === "RelayConnectionTarget");
  const environmentIds = new Set(removed.map((target) => target.environmentId));
  return {
    ...document,
    profiles: document.profiles.filter((value) => !connectionIds.has(value.connectionId)),
    credentials: document.credentials.filter((value) => !connectionIds.has(value.connectionId)),
    remoteDpopTokens: relayRemoved
      ? document.remoteDpopTokens.filter((value) => !environmentIds.has(value.environmentId))
      : document.remoteDpopTokens,
  };
}

/** Every saved route. The user's own access to a machine wins over a team's share of it. */
export function catalogTargets(
  document: ConnectionCatalogDocument,
): ReadonlyArray<PersistedConnectionTarget | TeamHostConnectionTarget> {
  const own = new Set(document.targets.map((target) => target.environmentId));
  const shared = document.teamHosts?.filter((target) => !own.has(target.environmentId)) ?? [];
  return shared.length === 0 ? document.targets : [...document.targets, ...shared];
}

function setTeamHostInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  routes: ReadonlyArray<TeamHostConnectionTarget>,
): ConnectionCatalogDocument {
  const { teamHosts = [], ...rest } = document;
  const kept = teamHosts.filter((target) => target.environmentId !== environmentId);
  if (kept.length === teamHosts.length && routes.length === 0) return document;
  const next = [...kept, ...routes];
  return next.length === 0 ? rest : { ...rest, teamHosts: next };
}

export function registerTeamHostInCatalog(
  document: ConnectionCatalogDocument,
  routes: ReadonlyArray<TeamHostConnectionTarget>,
): ConnectionCatalogDocument {
  const environmentId = routes[0]?.environmentId;
  if (environmentId === undefined || catalogRoutes(document, environmentId).length > 0)
    return document;
  return setTeamHostInCatalog(document, environmentId, routes);
}

export function catalogRoutes(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
): ReadonlyArray<PersistedConnectionTarget> {
  return document.targets.filter((target) => target.environmentId === environmentId);
}

/**
 * Records owned by a dropped route go with it; the environment keeps its
 * position in the catalog. An empty list leaves the environment's other records
 * in place; use `removeConnectionFromCatalog` to forget the environment.
 */
export function setRoutesInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  routes: ReadonlyArray<PersistedConnectionTarget>,
): ConnectionCatalogDocument {
  const kept = new Set(routes.map(routeKey));
  const dropped = catalogRoutes(document, environmentId).filter(
    (target) => !kept.has(routeKey(target)),
  );
  const firstIndex = document.targets.findIndex((target) => target.environmentId === environmentId);
  const others = document.targets.filter((target) => target.environmentId !== environmentId);
  const insertAt =
    firstIndex === -1
      ? others.length
      : document.targets.slice(0, firstIndex).filter((t) => t.environmentId !== environmentId)
          .length;
  return {
    ...removeRouteMetadata(document, dropped),
    targets: [...others.slice(0, insertAt), ...routes, ...others.slice(insertAt)],
  };
}

export function registerConnectionInCatalog(
  document: ConnectionCatalogDocument,
  registration: ConnectionRegistration,
  routes: ReadonlyArray<PersistedConnectionTarget> = [registration.target],
): ConnectionCatalogDocument {
  const { environmentId } = registration.target;
  const next = setRoutesInCatalog(
    setTeamHostInCatalog(document, environmentId, []),
    environmentId,
    routes,
  );

  switch (registration._tag) {
    case "RelayConnectionRegistration":
      return next;
    case "BearerConnectionRegistration":
    case "SshConnectionRegistration":
      return {
        ...next,
        profiles: replaceCatalogValue(
          next.profiles,
          (value) => value.connectionId,
          registration.profile,
        ),
        credentials: replaceCatalogValue(next.credentials, (value) => value.connectionId, {
          connectionId: registration.target.connectionId,
          credential: registration.credential,
        }),
      };
  }
}

type StagedRegistration = NonNullable<
  ConnectionCatalogDocument["unconfirmedRegistrations"]
>[number];

/** Returns the same document when nothing matches, so that there is nothing to write. */
function discardStagedInCatalog(
  document: ConnectionCatalogDocument,
  isDiscarded: (staged: StagedRegistration) => boolean,
): ConnectionCatalogDocument {
  const { unconfirmedRegistrations: staged = [], ...rest } = document;
  const kept = staged.filter((entry) => !isDiscarded(entry));
  if (kept.length === staged.length) return document;
  return kept.length === 0 ? rest : { ...rest, unconfirmedRegistrations: kept };
}

export const discardRegistrationInCatalog = (
  document: ConnectionCatalogDocument,
  stageId: string,
) => discardStagedInCatalog(document, (staged) => staged.stageId === stageId);

/**
 * How long a registration can still belong to a running client. Its guard is asked right after it
 * is staged, so an older one was left by a client that ended or whose store failed.
 */
export const STAGED_REGISTRATION_LIFETIME_MS = 60_000;

export const discardStaleRegistrationsInCatalog = (
  document: ConnectionCatalogDocument,
  now: number,
) =>
  discardStagedInCatalog(
    document,
    ({ stagedAt }) => now - stagedAt >= STAGED_REGISTRATION_LIFETIME_MS,
  );

/** What to go on from when the stored document is lost: nothing that still needs confirming. */
export function withoutUnconfirmedRegistrations(
  document: ConnectionCatalogDocument,
): ConnectionCatalogDocument {
  return discardStagedInCatalog(document, () => true);
}

export function savedConnectionInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
): Persistence.SavedConnection {
  return catalogRoutes(document, environmentId).map((target) => {
    const connectionId = connectionIdOf(target);
    return {
      target,
      profile: document.profiles.find((value) => value.connectionId === connectionId),
      credential: document.credentials.find((value) => value.connectionId === connectionId)
        ?.credential,
    };
  });
}

export const isSavedConnection = (
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  expected: Persistence.SavedConnection,
) => Equal.equals(savedConnectionInCatalog(document, environmentId), expected);

/** Replaces what is staged for the same environment, whose `confirm` then fails. */
export function stageRegistrationInCatalog(
  document: ConnectionCatalogDocument,
  staged: StagedRegistration,
): ConnectionCatalogDocument {
  const { environmentId } = staged.registration.target;
  const next = discardStagedInCatalog(
    document,
    ({ registration }) => registration.target.environmentId === environmentId,
  );
  return {
    ...next,
    unconfirmedRegistrations: [...(next.unconfirmedRegistrations ?? []), staged],
  };
}

/** Null when that exact registration is no longer staged. */
export function confirmRegistrationInCatalog(
  document: ConnectionCatalogDocument,
  stageId: string,
): ConnectionCatalogDocument | null {
  const staged = document.unconfirmedRegistrations?.find((entry) => entry.stageId === stageId);
  if (staged === undefined) return null;
  return registerConnectionInCatalog(
    discardRegistrationInCatalog(document, stageId),
    staged.registration,
    staged.routes,
  );
}

export function removeConnectionFromCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
): ConnectionCatalogDocument {
  const next = setRoutesInCatalog(
    discardStagedInCatalog(
      setTeamHostInCatalog(document, environmentId, []),
      ({ registration }) => registration.target.environmentId === environmentId,
    ),
    environmentId,
    [],
  );
  return {
    ...next,
    remoteDpopTokens: removeCatalogValue(
      next.remoteDpopTokens,
      (value) => value.environmentId,
      environmentId,
    ),
    disabledEnvironmentIds: removeCatalogValue(
      next.disabledEnvironmentIds,
      (value) => value,
      environmentId,
    ),
    ...(next.githubRoutingPermissions === undefined
      ? {}
      : {
          githubRoutingPermissions: next.githubRoutingPermissions.filter(
            (permission) => permission.environmentId !== environmentId,
          ),
        }),
  };
}

export function setConnectionEnabledInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  enabled: boolean,
): ConnectionCatalogDocument {
  const registered = catalogTargets(document).some(
    (target) => target.environmentId === environmentId,
  );
  const without = removeCatalogValue(
    document.disabledEnvironmentIds,
    (value) => value,
    environmentId,
  );
  return {
    ...document,
    disabledEnvironmentIds: registered && !enabled ? [...without, environmentId] : without,
  };
}

export function putRemoteDpopTokenInCatalog(
  document: ConnectionCatalogDocument,
  token: TokenStore.RemoteDpopAccessToken,
): ConnectionCatalogDocument {
  const registered = document.targets.some(
    (target) =>
      target._tag === "RelayConnectionTarget" && target.environmentId === token.environmentId,
  );
  if (!registered) {
    return document;
  }
  return {
    ...document,
    remoteDpopTokens: replaceCatalogValue(
      document.remoteDpopTokens,
      (value) => value.environmentId,
      token,
    ),
  };
}

/**
 * The registration store over one catalog document, whatever the platform keeps it in. `update`
 * transforms the latest stored document, which another tab may have changed, and writes nothing
 * when it gets the same document back.
 */
export function makeConnectionRegistrationStore<E>(
  catalog: {
    readonly update: (
      transform: (document: ConnectionCatalogDocument) => ConnectionCatalogDocument,
    ) => Effect.Effect<void, E>;
  },
  failure: (
    operation:
      | "register-connection"
      | "set-connection-routes"
      | "remove-connection"
      | "discard-connection"
      | "set-connection-enabled",
    error: E,
  ) => Persistence.ConnectionPersistenceError,
) {
  /** Changes the catalog only while `environmentId` is still saved as `expected`. */
  const updateExpected = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    expected: Persistence.SavedConnection,
    transform: (document: ConnectionCatalogDocument) => ConnectionCatalogDocument,
  ) {
    let changed = false;
    yield* catalog
      .update((document) => {
        changed = !isSavedConnection(document, environmentId, expected);
        return changed ? document : transform(document);
      })
      .pipe(Effect.mapError((error) => failure("register-connection", error)));
    if (changed) {
      return yield* new Persistence.ConnectionPersistenceError({
        operation: "saved-connection-changed",
        message: "The saved connection was changed in the meantime.",
      });
    }
  });
  return Persistence.ConnectionRegistrationStore.of({
    saved: Effect.fn("Persistence.ConnectionRegistrationStore.saved")(function* (environmentId) {
      let saved: Persistence.SavedConnection = [];
      yield* catalog
        .update((document) => {
          saved = savedConnectionInCatalog(document, environmentId);
          return document;
        })
        .pipe(Effect.mapError((error) => failure("register-connection", error)));
      return saved;
    }),
    register: Effect.fn("Persistence.ConnectionRegistrationStore.register")(
      (registration, routes) =>
        catalog
          .update((document) => registerConnectionInCatalog(document, registration, routes))
          .pipe(Effect.mapError((error) => failure("register-connection", error))),
    ),
    stage: Effect.fn("Persistence.ConnectionRegistrationStore.stage")(
      function* (stageId, registration, routes, expected) {
        const stagedAt = yield* Clock.currentTimeMillis;
        yield* updateExpected(registration.target.environmentId, expected, (document) =>
          stageRegistrationInCatalog(document, { stageId, stagedAt, registration, routes }),
        );
      },
    ),
    confirm: Effect.fn("Persistence.ConnectionRegistrationStore.confirm")(
      function* (stageId, environmentId, expected) {
        let confirmed = false;
        yield* updateExpected(environmentId, expected, (document) => {
          const next = confirmRegistrationInCatalog(document, stageId);
          confirmed = next !== null;
          return next ?? document;
        });
        if (!confirmed) {
          return yield* new Persistence.ConnectionPersistenceError({
            operation: "register-connection",
            message: "The staged registration was replaced or removed before it was confirmed.",
          });
        }
      },
    ),
    discard: Effect.fn("Persistence.ConnectionRegistrationStore.discard")((stageId) =>
      catalog
        .update((document) => discardRegistrationInCatalog(document, stageId))
        .pipe(Effect.mapError((error) => failure("discard-connection", error))),
    ),
    discardStale: Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        catalog.update((document) => discardStaleRegistrationsInCatalog(document, now)),
      ),
      Effect.mapError((error) => failure("discard-connection", error)),
      Effect.withSpan("Persistence.ConnectionRegistrationStore.discardStale"),
    ),
    setRoutes: Effect.fn("Persistence.ConnectionRegistrationStore.setRoutes")(
      (environmentId, routes) =>
        catalog
          .update((document) => setRoutesInCatalog(document, environmentId, routes))
          .pipe(Effect.mapError((error) => failure("set-connection-routes", error))),
    ),
    registerTeamHost: Effect.fn("Persistence.ConnectionRegistrationStore.registerTeamHost")(
      (routes) =>
        catalog
          .update((document) => registerTeamHostInCatalog(document, routes))
          .pipe(Effect.mapError((error) => failure("register-connection", error))),
    ),
    remove: Effect.fn("Persistence.ConnectionRegistrationStore.remove")((environmentId) =>
      catalog
        .update((document) => removeConnectionFromCatalog(document, environmentId))
        .pipe(Effect.mapError((error) => failure("remove-connection", error))),
    ),
    setEnabled: Effect.fn("Persistence.ConnectionRegistrationStore.setEnabled")(
      (environmentId, enabled) =>
        catalog
          .update((document) => setConnectionEnabledInCatalog(document, environmentId, enabled))
          .pipe(Effect.mapError((error) => failure("set-connection-enabled", error))),
    ),
  });
}
