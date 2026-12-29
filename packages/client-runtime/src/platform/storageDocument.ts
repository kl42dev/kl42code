import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ConnectionRegistration,
  ConnectionCredential,
  ConnectionProfile,
} from "../connection/catalog.ts";
import { type ConnectionTarget, PersistedConnectionTarget } from "../connection/model.ts";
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
  // Outside `targets` and `credentials`, so no reader, an older client included, connects with one.
  unconfirmedRegistrations: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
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
  const next = setRoutesInCatalog(document, registration.target.environmentId, routes);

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

const isStagedFor =
  (environmentId: EnvironmentId) =>
  ({ registration }: { readonly registration: ConnectionRegistration }) =>
    registration.target.environmentId === environmentId;

function discardRegistrationInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
): ConnectionCatalogDocument {
  const { unconfirmedRegistrations: staged = [], ...rest } = document;
  const isStaged = isStagedFor(environmentId);
  const others = staged.filter((entry) => !isStaged(entry));
  return others.length === 0 ? rest : { ...rest, unconfirmedRegistrations: others };
}

export function stageRegistrationInCatalog(
  document: ConnectionCatalogDocument,
  registration: ConnectionRegistration,
  routes: ReadonlyArray<PersistedConnectionTarget>,
): ConnectionCatalogDocument {
  const next = discardRegistrationInCatalog(document, registration.target.environmentId);
  return {
    ...next,
    unconfirmedRegistrations: [...(next.unconfirmedRegistrations ?? []), { registration, routes }],
  };
}

export function confirmRegistrationInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
): ConnectionCatalogDocument {
  const staged = document.unconfirmedRegistrations?.find(isStagedFor(environmentId));
  if (staged === undefined) return document;
  return registerConnectionInCatalog(
    discardRegistrationInCatalog(document, environmentId),
    staged.registration,
    staged.routes,
  );
}

export function removeConnectionFromCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
): ConnectionCatalogDocument {
  const next = setRoutesInCatalog(
    discardRegistrationInCatalog(document, environmentId),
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
  const registered = document.targets.some((target) => target.environmentId === environmentId);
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

/** The registration store over one catalog document, whatever the platform keeps it in. */
export function makeConnectionRegistrationStore<E>(
  catalog: {
    readonly read: Effect.Effect<ConnectionCatalogDocument, E>;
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
  return Persistence.ConnectionRegistrationStore.of({
    register: Effect.fn("Persistence.ConnectionRegistrationStore.register")(
      (registration, routes) =>
        catalog
          .update((document) => registerConnectionInCatalog(document, registration, routes))
          .pipe(Effect.mapError((error) => failure("register-connection", error))),
    ),
    stage: Effect.fn("Persistence.ConnectionRegistrationStore.stage")((registration, routes) =>
      catalog
        .update((document) => stageRegistrationInCatalog(document, registration, routes))
        .pipe(Effect.mapError((error) => failure("register-connection", error))),
    ),
    confirm: Effect.fn("Persistence.ConnectionRegistrationStore.confirm")((environmentId) =>
      catalog
        .update((document) => confirmRegistrationInCatalog(document, environmentId))
        .pipe(Effect.mapError((error) => failure("register-connection", error))),
    ),
    discard: Effect.fn("Persistence.ConnectionRegistrationStore.discard")((environmentId) =>
      catalog
        .update((document) => discardRegistrationInCatalog(document, environmentId))
        .pipe(Effect.mapError((error) => failure("discard-connection", error))),
    ),
    discardAll: catalog.read.pipe(
      Effect.flatMap(({ unconfirmedRegistrations }) =>
        unconfirmedRegistrations === undefined
          ? Effect.void
          : catalog.update(({ unconfirmedRegistrations: _staged, ...document }) => document),
      ),
      Effect.mapError((error) => failure("discard-connection", error)),
      Effect.withSpan("Persistence.ConnectionRegistrationStore.discardAll"),
    ),
    setRoutes: Effect.fn("Persistence.ConnectionRegistrationStore.setRoutes")(
      (environmentId, routes) =>
        catalog
          .update((document) => setRoutesInCatalog(document, environmentId, routes))
          .pipe(Effect.mapError((error) => failure("set-connection-routes", error))),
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
