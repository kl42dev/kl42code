import { and, eq } from "drizzle-orm";
import * as ByteSize from "effect/ByteSize";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import {
  CONNECT_REGISTRY_LIMITS,
  CONNECT_REGISTRY_SCHEMA_VERSION,
  CONNECT_REGISTRY_SPACE_HEADER,
  type ConnectRegistryCapabilities,
  type ConnectRegistryRevisionSummary,
  ConnectRegistryDisabledError,
  ConnectRegistryInvalidSpaceError,
  ConnectRegistryScope,
  ConnectRegistrySpaceForbiddenError,
} from "@t3tools/contracts/connectRegistry";
import { LIBRARY_PORTABLE_SCHEMA_VERSION } from "@t3tools/contracts/libraryPortable";
import {
  RelayApi,
  RelayAuthInvalidError,
  RelayClientPrincipal,
  RelayInternalError,
} from "@t3tools/contracts/relay";
import type { WsConnectTeamRole } from "@t3tools/contracts/wsConnectAuth";

import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import { wsConnectTeamMembers, wsConnectTeams } from "../persistence/wsConnectTeamSchema.ts";
import { LocalAuthSystemError, persisted } from "../selfHosted/AuthErrors.ts";
import { activeLegacyTeam, lockActiveMembership } from "../selfHosted/LegacyTeam.ts";
import * as LocalAuth from "../selfHosted/LocalAuth.ts";
import * as ConnectRegistry from "./ConnectRegistry.ts";
import { privateRegistryNamespace, teamRegistryNamespace } from "./RegistryStorage.ts";

const REGISTRY_PATH = /^\/v1\/registry(?:\/|$|\?)/;

const isRegistryRequest = (url: string) => {
  try {
    return REGISTRY_PATH.test(new URL(url, "http://relay.invalid").pathname);
  } catch {
    return false;
  }
};

/** Caps body reads on registry routes before schema decoding buffers a huge publish. */
export const layerRegistryBodyLimit = HttpRouter.middleware(
  Effect.fnUntraced(function* <E, R>(
    httpEffect: Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      E,
      HttpServerRequest.HttpServerRequest | R
    >,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (!isRegistryRequest(request.url)) return yield* httpEffect;
    const declared = Number(request.headers["content-length"]);
    if (Number.isFinite(declared) && declared > CONNECT_REGISTRY_LIMITS.requestBodyBytes) {
      return HttpServerResponse.empty({ status: 413 });
    }
    return yield* httpEffect.pipe(
      Effect.provideService(
        HttpIncomingMessage.MaxBodySize,
        ByteSize.bytes(BigInt(CONNECT_REGISTRY_LIMITS.requestBodyBytes)),
      ),
    );
  }),
  { global: true },
);

const currentTraceId = Effect.currentParentSpan.pipe(
  Effect.map((span) => span.traceId),
  Effect.orElseSucceed(() => "unavailable"),
);
const isPersistenceError = Schema.is(ConnectRegistry.ConnectRegistryPersistenceError);
const isAuthError = Schema.is(LocalAuth.LocalAuthError);
const isSystemError = Schema.is(LocalAuthSystemError);

// The shared legacy query codec trims strings. Rich cursors validate the original spelling.
function withRawSkillCursor<
  Query extends { readonly includeSkills?: "true"; readonly cursor?: string },
>(query: Query) {
  if (query.includeSkills !== "true" || query.cursor === undefined) return Effect.succeed(query);
  return Effect.map(HttpServerRequest.ParsedSearchParams, ({ cursor }) =>
    typeof cursor === "string" ? { ...query, cursor } : query,
  );
}

const capabilities: ConnectRegistryCapabilities = {
  schemaVersion: CONNECT_REGISTRY_SCHEMA_VERSION,
  portableSchemaVersion: LIBRARY_PORTABLE_SCHEMA_VERSION,
  limits: CONNECT_REGISTRY_LIMITS,
  skillSummaries: true,
};
const selfHostedCapabilities = {
  ...capabilities,
  teamScopes: true,
  publisherAttribution: true,
} satisfies ConnectRegistryCapabilities;

export const RegistryLocalCredential = Context.Reference<Redacted.Redacted<string> | undefined>(
  "t3code-relay/registry/RegistryLocalCredential",
  { defaultValue: () => undefined },
);

interface SelfHostedRegistryScope {
  readonly membership: (
    userId: string,
    teamId?: string,
  ) => Effect.Effect<
    { readonly teamId: string; readonly role: WsConnectTeamRole } | undefined,
    LocalAuth.Failure
  >;
  readonly hasLegacyMembership: (userId: string) => Effect.Effect<boolean, LocalAuth.Failure>;
  readonly withAccountSession: LocalAuth.LocalAuth["Service"]["withAccountSession"];
}

const RegistryScopePolicy = Context.Reference<SelfHostedRegistryScope | undefined>(
  "t3code-relay/registry/RegistryScopePolicy",
  { defaultValue: () => undefined },
);

export const layerSelfHostedRegistryScope = Layer.effect(
  RegistryScopePolicy,
  Effect.gen(function* () {
    const db = yield* RelayDb.RelayDb;
    const auth = yield* LocalAuth.LocalAuth;
    return {
      membership: Effect.fn("relay.registry.authorize_space")(
        (userId: string, teamId?: string) => lockActiveMembership(db, userId, teamId),
        persisted("registrySpace"),
      ),
      // This is a capability hint. Taking a second team lock here could invert team lock order.
      hasLegacyMembership: Effect.fn("relay.registry.hasLegacyMembership")(
        (userId: string) =>
          db
            .select({ teamId: wsConnectTeamMembers.teamId })
            .from(wsConnectTeamMembers)
            .innerJoin(wsConnectTeams, eq(wsConnectTeams.id, wsConnectTeamMembers.teamId))
            .where(and(activeLegacyTeam, eq(wsConnectTeamMembers.userId, userId)))
            .limit(1)
            .pipe(Effect.map((rows) => rows.length > 0)),
        persisted("registryCapabilities"),
      ),
      withAccountSession: auth.withAccountSession,
    };
  }),
);

const isRegistryScope = Schema.is(ConnectRegistryScope);
const forbiddenSpace = () =>
  new ConnectRegistrySpaceForbiddenError({ code: "registry_space_forbidden" });
const preventRegistryCaching = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
);

const requestedSpace = Effect.fn("relay.registry.requestedSpace")(function* (selfHosted: boolean) {
  const { headers } = yield* HttpServerRequest.HttpServerRequest;
  const space = headers[CONNECT_REGISTRY_SPACE_HEADER] ?? "private";
  if (!isRegistryScope(space) || (!selfHosted && space !== "private" && space !== "team")) {
    return yield* new ConnectRegistryInvalidSpaceError({ code: "registry_invalid_space" });
  }
  return space;
});

const requireTeamMembership = Effect.fn("relay.registry.requireTeamMembership")(function* (
  scopePolicy: SelfHostedRegistryScope,
  userId: string,
  space: Exclude<ConnectRegistryScope, "private">,
  access: WsConnectTeamRole,
) {
  const teamId = space === "team" ? undefined : space.slice("team:".length).toLowerCase();
  const membership = yield* scopePolicy.membership(userId, teamId);
  if (!membership || (access === "admin" && membership.role !== "admin")) {
    return yield* forbiddenSpace();
  }
  return membership;
});

const bodyAccess = {
  publishRevision: "member",
  registerProject: "admin",
  updateProject: "admin",
  putPlacement: "admin",
} as const satisfies Record<string, WsConnectTeamRole>;

export const makeRegistryBodyAuthorization = Effect.gen(function* () {
  const scopePolicy = yield* RegistryScopePolicy;
  const accessByEndpoint: Readonly<Record<string, WsConnectTeamRole | undefined>> = bodyAccess;
  return Effect.fn("relay.registry.authorizeBody")(function* (
    endpoint: string,
    credential: Redacted.Redacted<string>,
  ) {
    const space = yield* requestedSpace(scopePolicy !== undefined);
    if (space === "private") return;
    if (!scopePolicy) return yield* forbiddenSpace();
    yield* scopePolicy.withAccountSession(credential, { lock: "share" }, ({ actor }) =>
      requireTeamMembership(
        scopePolicy,
        actor.userId,
        space,
        accessByEndpoint[endpoint] ?? "admin",
      ),
    );
  });
});

export const layerRegistryApi = HttpApiBuilder.group(
  RelayApi,
  "registry",
  Effect.fnUntraced(function* (handlers) {
    const config = yield* RelayConfiguration.RelayConfiguration;
    const registry = yield* ConnectRegistry.ConnectRegistry;
    const scopePolicy = yield* RegistryScopePolicy;
    const enabled = config.registryEnabled === true;
    // The handler's own span covers this helper.
    const forSpace = Effect.fnUntraced(function* <A, E, R>(
      access: WsConnectTeamRole,
      run: (
        storageKey: string,
        space: ConnectRegistryScope,
        publisher?: ConnectRegistryRevisionSummary["publisher"],
      ) => Effect.Effect<A, E, R>,
    ) {
      if (scopePolicy) yield* preventRegistryCaching;
      if (!enabled) {
        return yield* new ConnectRegistryDisabledError({ code: "registry_disabled" });
      }
      const { userId } = yield* RelayClientPrincipal;
      const space = yield* requestedSpace(scopePolicy !== undefined);
      const credential = yield* RegistryLocalCredential;
      if ((!scopePolicy && space !== "private") || (scopePolicy && !credential)) {
        return yield* forbiddenSpace();
      }
      // Recheck live authority after decoding and hold it through the storage operation.
      const scoped =
        scopePolicy && credential
          ? scopePolicy.withAccountSession(
              credential,
              { lock: "share" },
              Effect.fnUntraced(function* ({ actor }) {
                const publisher = LocalAuth.accountIdentityView(actor);
                if (space === "private")
                  return yield* run(privateRegistryNamespace(actor.userId), space, publisher);
                const { teamId } = yield* requireTeamMembership(
                  scopePolicy,
                  actor.userId,
                  space,
                  access,
                );
                const action = run(teamRegistryNamespace(teamId), space, publisher);
                return yield* access === "admin"
                  ? action.pipe(
                      Effect.provideService(ConnectRegistry.RegistryTeamAuditScope, {
                        teamId,
                        actor: { userId: actor.userId, username: actor.username },
                      }),
                    )
                  : action;
              }),
            )
          : run(userId, space);
      const traceId = yield* currentTraceId;
      return yield* scoped.pipe(
        Effect.tapError((error) =>
          isPersistenceError(error) || isSystemError(error)
            ? Effect.logError("Connect registry persistence failed", {
                operation: error.operation,
              })
            : Effect.void,
        ),
        Effect.mapError((error) => {
          if (isPersistenceError(error) || isSystemError(error)) {
            return new RelayInternalError({
              code: "internal_error",
              reason: "persistence_failed",
              traceId,
            });
          }
          if (isAuthError(error)) {
            if (error.code === "rate_limited") return { code: "rate_limited" } as const;
            return new RelayAuthInvalidError({
              code: "auth_invalid",
              reason: "invalid_bearer",
              traceId,
            });
          }
          return error as
            | Exclude<E, ConnectRegistry.ConnectRegistryPersistenceError | LocalAuth.Failure>
            | ConnectRegistrySpaceForbiddenError;
        }),
      );
    });

    return handlers
      .handle(
        "getCapabilities",
        Effect.fn("relay.api.registry.getCapabilities")(function* () {
          return yield* forSpace("member", (_storageKey, space, actor) =>
            Effect.gen(function* () {
              if (!scopePolicy || !actor) return capabilities;
              const teamLibrary =
                space === "team" || (yield* scopePolicy.hasLegacyMembership(actor.userId));
              return teamLibrary
                ? { ...selfHostedCapabilities, teamLibrary: true as const }
                : selfHostedCapabilities;
            }),
          );
        }),
      )
      .handle(
        "listPackages",
        Effect.fn("relay.api.registry.listPackages")(function* ({ query }) {
          const input = yield* withRawSkillCursor(query);
          return yield* forSpace("member", (userId) => registry.listPackages({ ...input, userId }));
        }),
      )
      .handle(
        "listRevisions",
        Effect.fn("relay.api.registry.listRevisions")(function* ({ params, query }) {
          const input = yield* withRawSkillCursor(query);
          return yield* forSpace("member", (userId) =>
            registry.listRevisions({ ...input, userId, packageId: params.packageId }),
          );
        }),
      )
      .handle(
        "publishRevision",
        Effect.fn("relay.api.registry.publishRevision")(function* ({ params, payload }) {
          return yield* forSpace(bodyAccess.publishRevision, (userId, _space, publisher) =>
            registry.publish({
              userId,
              packageId: params.packageId,
              request: payload,
              ...(publisher ? { publisher } : {}),
            }),
          );
        }),
      )
      .handle(
        "pullRevision",
        Effect.fn("relay.api.registry.pullRevision")(function* ({ params }) {
          return yield* forSpace("member", (userId) => registry.pull({ ...params, userId }));
        }),
      )
      .handle(
        "removeRevision",
        Effect.fn("relay.api.registry.removeRevision")(function* ({ params }) {
          return yield* forSpace("admin", (userId) =>
            registry.removeRevision({ ...params, userId }),
          );
        }),
      )
      .handle(
        "listProjects",
        Effect.fn("relay.api.registry.listProjects")(function* ({ query }) {
          return yield* forSpace("member", (userId) => registry.listProjects({ ...query, userId }));
        }),
      )
      .handle(
        "registerProject",
        Effect.fn("relay.api.registry.registerProject")(function* ({ payload }) {
          return yield* forSpace(bodyAccess.registerProject, (userId, space) =>
            registry.registerProject({
              userId,
              request: payload,
              requirePublishedSelection: space !== "private",
            }),
          );
        }),
      )
      .handle(
        "getProject",
        Effect.fn("relay.api.registry.getProject")(function* ({ params }) {
          return yield* forSpace("member", (userId) =>
            registry
              .getProject({ userId, projectId: params.projectId })
              .pipe(Effect.map((project) => ({ project }))),
          );
        }),
      )
      .handle(
        "updateProject",
        Effect.fn("relay.api.registry.updateProject")(function* ({ params, payload }) {
          return yield* forSpace(bodyAccess.updateProject, (userId, space) =>
            registry
              .updateProject({
                userId,
                projectId: params.projectId,
                request: payload,
                requirePublishedSelection: space !== "private",
              })
              .pipe(Effect.map((project) => ({ project }))),
          );
        }),
      )
      .handle(
        "removeProject",
        Effect.fn("relay.api.registry.removeProject")(function* ({ params, query }) {
          return yield* forSpace("admin", (userId) =>
            registry.removeProject({
              userId,
              projectId: params.projectId,
              expectedRevision: query.expectedRevision,
            }),
          );
        }),
      )
      .handle(
        "putPlacement",
        Effect.fn("relay.api.registry.putPlacement")(function* ({ params, payload }) {
          return yield* forSpace(bodyAccess.putPlacement, (userId, space) =>
            registry.putPlacement({
              ...params,
              userId,
              request: payload,
              requirePublishedSelection: space !== "private",
            }),
          );
        }),
      )
      .handle(
        "removePlacement",
        Effect.fn("relay.api.registry.removePlacement")(function* ({ params, query }) {
          return yield* forSpace("admin", (userId) =>
            registry.removePlacement({ ...params, ...query, userId }),
          );
        }),
      );
  }),
);
