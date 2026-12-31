import {
  CONNECT_REGISTRY_LIMITS,
  WsConnectClosedLibraryConfirmRequest,
} from "@t3tools/contracts/connectRegistry";
import { RelayApi, type RelayHealthResponse } from "@t3tools/contracts/relay";
import {
  WS_CONNECT_AUTH_PATHS,
  WS_CONNECT_CAPABILITIES_PATH,
  WS_CONNECT_TEAM_PATHS,
  WsConnectAccountIdentityResponse,
  type WsConnectAuthResponse,
  type WsConnectCapabilities,
  WsConnectChangePasswordRequest,
  type WsConnectClosedAccountResponse,
  WsConnectCompleteActivationRequest,
  WsConnectCreateTeamRequest,
  WsConnectInvitationId,
  WsConnectIssueInvitationRequest,
  type WsConnectIssueInvitationResponse,
  type WsConnectListAdminTeamsResponse,
  type WsConnectListMyTeamsResponse,
  type WsConnectListSessionsResponse,
  type WsConnectListTeamAccountsResponse,
  type WsConnectListTeamMembersResponse,
  type WsConnectListUsersResponse,
  WsConnectLoginRequest,
  WsConnectPutTeamMemberRequest,
  type WsConnectRedeemInvitationResponse,
  WsConnectRenameTeamRequest,
  WsConnectSessionId,
  WsConnectSetDisplayNameRequest,
  WsConnectSetTeamArchiveRequest,
  WsConnectSetUserStatusRequest,
  WsConnectTeamId,
  type WsConnectTeamMemberResponse,
  type WsConnectTeamResponse,
  WsConnectUpdateUserRequest,
  WsConnectUserId,
  type WsConnectUserResponse,
} from "@t3tools/contracts/wsConnectAuth";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Etag from "effect/http/Etag";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as IpNetwork from "effect/net/IpNetwork";
import * as NetAddress from "effect/net/NetAddress";

import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import * as ClosedLibraryApi from "../registry/ClosedLibraryApi.ts";
import * as ConnectRegistry from "../registry/ConnectRegistry.ts";
import * as RegistryApi from "../registry/RegistryApi.ts";
import * as AuditApi from "./AuditApi.ts";
import {
  authErrorResponse,
  layerRegistryClientAuth,
  mapAuthErrors,
  readBearer,
} from "./httpAuth.ts";
import { body, jsonDecoder, SHORT_BODY_DEADLINE } from "./httpBody.ts";
import * as LocalAuth from "./LocalAuth.ts";
import * as Teams from "./Teams.ts";
import * as VaultApi from "./VaultApi.ts";

const LOGIN_BODY_READERS = 8;
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_ATTEMPTS_PER_SOURCE = 8;
const LOGIN_SOURCE_LIMIT = 4096;
const MAX_BODY_SIZE = ByteSize.bytes(CONNECT_REGISTRY_LIMITS.requestBodyBytes);
const NO_STORE = { "cache-control": "no-store" };
const routerApi = HttpApi.make("RelayApi").add(RelayApi.groups.registry);

const loginBody = body(jsonDecoder(WsConnectLoginRequest), SHORT_BODY_DEADLINE);
const changePasswordBody = body(jsonDecoder(WsConnectChangePasswordRequest));
const setDisplayNameBody = body(jsonDecoder(WsConnectSetDisplayNameRequest), SHORT_BODY_DEADLINE);
const setUserStatusBody = body(jsonDecoder(WsConnectSetUserStatusRequest));
const updateUserBody = body(jsonDecoder(WsConnectUpdateUserRequest), SHORT_BODY_DEADLINE);
const issueInvitationBody = body(jsonDecoder(WsConnectIssueInvitationRequest), SHORT_BODY_DEADLINE);
const completeActivationBody = body(
  jsonDecoder(WsConnectCompleteActivationRequest),
  SHORT_BODY_DEADLINE,
);

const routeUserId = HttpRouter.schemaParams(Schema.Struct({ userId: WsConnectUserId })).pipe(
  Effect.map(({ userId }) => userId),
  Effect.mapError(() => new LocalAuth.LocalAuthError({ code: "invalid_input" })),
);
const routeSessionId = HttpRouter.schemaParams(
  Schema.Struct({ sessionId: WsConnectSessionId }),
).pipe(
  Effect.map(({ sessionId }) => sessionId),
  Effect.mapError(() => new LocalAuth.LocalAuthError({ code: "invalid_input" })),
);
const routeInvitationId = HttpRouter.schemaParams(
  Schema.Struct({ invitationId: WsConnectInvitationId }),
).pipe(Effect.mapError(() => new LocalAuth.LocalAuthError({ code: "invalid_input" })));

const sessionGrantResponse = (
  grant: Omit<WsConnectAuthResponse, "accessToken"> & {
    readonly accessToken: Redacted.Redacted<string>;
  },
) =>
  HttpServerResponse.jsonUnsafe({
    ...grant,
    accessToken: Redacted.value(grant.accessToken),
  } satisfies WsConnectAuthResponse);

const authenticatedRequest = Effect.fn("wsConnect.http.authenticatedBody")(function* (
  auth: LocalAuth.LocalAuth["Service"],
  admin = false,
) {
  const token = yield* readBearer;
  const { account } = yield* auth.session(token);
  if (admin && account.role !== "admin")
    return yield* new LocalAuth.LocalAuthError({ code: "admin_required" });
  return { token, account };
});

const parseIp = (value: string | undefined) => {
  if (value === undefined) return undefined;
  const parsed = NetAddress.ipFromString(value);
  return Result.isSuccess(parsed) ? NetAddress.toCanonical(parsed.success) : undefined;
};

const loginSource = (
  request: HttpServerRequest.HttpServerRequest,
  trustedProxy: NetAddress.IpAddress | undefined,
) => {
  const peer = parseIp(Option.getOrUndefined(request.peerAddress));
  const address =
    peer && Equal.equals(peer, trustedProxy)
      ? (parseIp(request.headers["x-real-ip"]) ?? peer)
      : peer;
  if (!address) return "unknown";
  return NetAddress.isIpv6Address(address)
    ? IpNetwork.format(IpNetwork.fromAddressUnsafe(address, 64))
    : NetAddress.formatIp(address);
};

const makeCredentialAdmission = Effect.fn("wsConnect.http.credentialAdmission")(function* (
  trustedProxy: NetAddress.IpAddress | undefined,
) {
  const readers = yield* Semaphore.make(LOGIN_BODY_READERS);
  const attempts = new Map<string, number>();
  let windowStart = 0;
  const admit = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const now = yield* Clock.currentTimeMillis;
    if (now < windowStart || now - windowStart >= LOGIN_WINDOW_MS) {
      windowStart = now;
      attempts.clear();
    }
    const source = loginSource(request, trustedProxy);
    const prior = attempts.get(source) ?? 0;
    if (prior >= LOGIN_ATTEMPTS_PER_SOURCE) {
      return yield* new LocalAuth.LocalAuthError({ code: "rate_limited" });
    }
    if (prior === 0 && attempts.size >= LOGIN_SOURCE_LIMIT) {
      // Eviction leaves new sources eligible even when the table fills.
      const oldest = attempts.keys().next();
      if (!oldest.done) attempts.delete(oldest.value);
    }
    attempts.set(source, prior + 1);
  });
  return <A, E, R>(operation: Effect.Effect<A, E, R>) =>
    readers
      .withPermitsIfAvailable(1)(admit.pipe(Effect.andThen(operation)))
      .pipe(
        Effect.flatMap((admitted) =>
          Effect.fromOption(admitted).pipe(
            Effect.mapError(
              () => new LocalAuth.LocalAuthError({ code: "rate_limited", retryAfterSeconds: 1 }),
            ),
          ),
        ),
      );
});

const closeRejectedCredentialRequest = (response: HttpServerResponse.HttpServerResponse) =>
  response.status >= 400 ? HttpServerResponse.setHeader(response, "connection", "close") : response;

const layerPublicCredentialRoutes = (trustedProxy: NetAddress.IpAddress | undefined) =>
  HttpRouter.use(
    Effect.fnUntraced(function* (router) {
      const auth = yield* LocalAuth.LocalAuth;
      const admitLogin = yield* makeCredentialAdmission(trustedProxy);
      const admitRedemption = yield* makeCredentialAdmission(trustedProxy);
      const admitCompletion = yield* makeCredentialAdmission(trustedProxy);
      const paths = WS_CONNECT_AUTH_PATHS;

      yield* router.add(
        "POST",
        paths.login,
        Effect.gen(function* () {
          const { password, ...input } = yield* admitLogin(loginBody);
          return sessionGrantResponse(
            yield* auth.login({ ...input, password: Redacted.make(password) }),
          );
        }).pipe(
          mapAuthErrors,
          // Early rejections must not leave a slow upload occupying a Node connection.
          Effect.map((response) =>
            [400, 413, 429].includes(response.status)
              ? HttpServerResponse.setHeader(response, "connection", "close")
              : response,
          ),
        ),
      );
      yield* router.add(
        "POST",
        paths.redeemInvitation,
        admitRedemption(
          Effect.gen(function* () {
            const code = yield* readBearer.pipe(
              Effect.mapError(() => new LocalAuth.LocalAuthError({ code: "invalid_invitation" })),
            );
            const grant = yield* auth.redeemInvitation(code);
            return HttpServerResponse.jsonUnsafe({
              ...grant,
              ticket: Redacted.value(grant.ticket),
            } satisfies WsConnectRedeemInvitationResponse);
          }),
        ).pipe(mapAuthErrors, Effect.map(closeRejectedCredentialRequest)),
      );
      yield* router.add(
        "POST",
        paths.completeActivation,
        Effect.gen(function* () {
          const { ticket, newPassword, deviceLabel } = yield* admitCompletion(
            Effect.gen(function* () {
              const ticket = yield* readBearer.pipe(
                Effect.mapError(
                  () => new LocalAuth.LocalAuthError({ code: "invalid_activation_ticket" }),
                ),
              );
              yield* auth.authorizeActivation(ticket);
              const { newPassword, deviceLabel } = yield* completeActivationBody;
              return { ticket, newPassword: Redacted.make(newPassword), deviceLabel };
            }),
          );
          return sessionGrantResponse(
            yield* auth.completeActivation(ticket, newPassword, deviceLabel),
          );
        }).pipe(mapAuthErrors, Effect.map(closeRejectedCredentialRequest)),
      );
    }),
  );

const layerIdentityRoutes = HttpRouter.use(
  Effect.fnUntraced(function* (router) {
    const auth = yield* LocalAuth.LocalAuth;
    const authenticated = authenticatedRequest(auth);
    const authenticatedAdmin = authenticatedRequest(auth, true);
    yield* router.add(
      "GET",
      WS_CONNECT_AUTH_PATHS.session,
      Effect.gen(function* () {
        const token = yield* readBearer;
        return HttpServerResponse.jsonUnsafe(yield* auth.session(token));
      }).pipe(mapAuthErrors),
    );
    for (const admin of [false, true]) {
      yield* router.add(
        "GET",
        admin ? WS_CONNECT_AUTH_PATHS.userSessions : WS_CONNECT_AUTH_PATHS.sessions,
        Effect.gen(function* () {
          const token = admin ? (yield* authenticatedAdmin).token : yield* readBearer;
          const subjectId = admin ? yield* routeUserId : undefined;
          return HttpServerResponse.jsonUnsafe({
            sessions: yield* auth.listSessions(token, subjectId),
          } satisfies WsConnectListSessionsResponse);
        }).pipe(mapAuthErrors),
      );
      yield* router.add(
        "DELETE",
        admin ? WS_CONNECT_AUTH_PATHS.userSession : WS_CONNECT_AUTH_PATHS.revokeSession,
        Effect.gen(function* () {
          const token = admin ? (yield* authenticatedAdmin).token : yield* readBearer;
          const subjectId = admin ? yield* routeUserId : undefined;
          yield* auth.logout(token, yield* routeSessionId, subjectId);
          return HttpServerResponse.empty({ status: 204 });
        }).pipe(mapAuthErrors),
      );
    }
    yield* router.add(
      "DELETE",
      WS_CONNECT_AUTH_PATHS.userSessions,
      Effect.gen(function* () {
        const { token } = yield* authenticatedAdmin;
        yield* auth.logoutAll(token, yield* routeUserId);
        return HttpServerResponse.empty({ status: 204 });
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "PATCH",
      WS_CONNECT_AUTH_PATHS.displayName,
      Effect.gen(function* () {
        const { token } = yield* authenticated;
        const input = yield* setDisplayNameBody;
        const account = yield* auth.setDisplayName(token, input);
        return HttpServerResponse.jsonUnsafe({
          account,
        } satisfies typeof WsConnectAccountIdentityResponse.Type);
      }).pipe(mapAuthErrors, Effect.map(closeRejectedCredentialRequest)),
    );
    yield* router.add(
      "POST",
      WS_CONNECT_AUTH_PATHS.logout,
      Effect.gen(function* () {
        const token = yield* readBearer;
        yield* auth.logout(token);
        return HttpServerResponse.empty({ status: 204 });
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "POST",
      WS_CONNECT_AUTH_PATHS.logoutAll,
      Effect.gen(function* () {
        const token = yield* readBearer;
        yield* auth.logoutAll(token);
        return HttpServerResponse.empty({ status: 204 });
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "POST",
      WS_CONNECT_AUTH_PATHS.password,
      Effect.gen(function* () {
        const { token } = yield* authenticated;
        const { currentPassword, newPassword } = yield* changePasswordBody;
        return sessionGrantResponse(
          yield* auth.changePassword(token, {
            currentPassword: Redacted.make(currentPassword),
            newPassword: Redacted.make(newPassword),
          }),
        );
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "GET",
      WS_CONNECT_AUTH_PATHS.users,
      Effect.gen(function* () {
        const token = yield* readBearer;
        return HttpServerResponse.jsonUnsafe({
          users: yield* auth.listUsers(token),
        } satisfies WsConnectListUsersResponse);
      }).pipe(mapAuthErrors),
    );
    const invitationRequired = authenticatedAdmin.pipe(
      Effect.as(authErrorResponse("invitation_required")),
      mapAuthErrors,
      Effect.map(closeRejectedCredentialRequest),
    );
    yield* router.add("POST", WS_CONNECT_AUTH_PATHS.users, invitationRequired);
    yield* router.add("POST", WS_CONNECT_AUTH_PATHS.userPassword, invitationRequired);

    yield* router.add(
      "GET",
      WS_CONNECT_AUTH_PATHS.invitations,
      Effect.gen(function* () {
        const token = yield* readBearer;
        return HttpServerResponse.jsonUnsafe(yield* auth.listInvitations(token));
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "POST",
      WS_CONNECT_AUTH_PATHS.invitations,
      Effect.gen(function* () {
        const { token } = yield* authenticatedAdmin;
        const input = yield* issueInvitationBody;
        const grant = yield* auth.issueInvitation(token, input);
        return HttpServerResponse.jsonUnsafe(
          { ...grant, code: Redacted.value(grant.code) } satisfies WsConnectIssueInvitationResponse,
          { status: 201 },
        );
      }).pipe(mapAuthErrors, Effect.map(closeRejectedCredentialRequest)),
    );
    yield* router.add(
      "DELETE",
      WS_CONNECT_AUTH_PATHS.invitation,
      Effect.gen(function* () {
        const { token } = yield* authenticatedAdmin;
        const { invitationId } = yield* routeInvitationId;
        yield* auth.revokeInvitation(token, invitationId);
        return HttpServerResponse.empty({ status: 204 });
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "POST",
      WS_CONNECT_AUTH_PATHS.userStatus,
      Effect.gen(function* () {
        const { token } = yield* authenticatedAdmin;
        const id = yield* routeUserId;
        const { enabled } = yield* setUserStatusBody;
        const user = yield* auth.setUserStatus(token, id, enabled);
        return HttpServerResponse.jsonUnsafe({ user } satisfies WsConnectUserResponse);
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "PATCH",
      WS_CONNECT_AUTH_PATHS.user,
      Effect.gen(function* () {
        const { token } = yield* authenticatedAdmin;
        const id = yield* routeUserId;
        const input = yield* updateUserBody;
        const user = yield* auth.updateUser(token, id, input);
        return HttpServerResponse.jsonUnsafe({ user } satisfies WsConnectUserResponse);
      }).pipe(mapAuthErrors, Effect.map(closeRejectedCredentialRequest)),
    );
    yield* router.add(
      "PATCH",
      WS_CONNECT_AUTH_PATHS.userDisplayName,
      Effect.gen(function* () {
        const { token } = yield* authenticatedAdmin;
        const id = yield* routeUserId;
        const input = yield* setDisplayNameBody;
        const account = yield* auth.setDisplayName(token, input, id);
        return HttpServerResponse.jsonUnsafe({
          account,
        } satisfies typeof WsConnectAccountIdentityResponse.Type);
      }).pipe(mapAuthErrors, Effect.map(closeRejectedCredentialRequest)),
    );
    yield* router.add(
      "DELETE",
      WS_CONNECT_AUTH_PATHS.user,
      Effect.gen(function* () {
        const { token } = yield* authenticatedAdmin;
        const id = yield* routeUserId;
        const account = yield* auth.closeUser(token, id);
        return HttpServerResponse.jsonUnsafe({ account } satisfies WsConnectClosedAccountResponse);
      }).pipe(mapAuthErrors),
    );
  }),
);

const teamParams = HttpRouter.schemaParams(Schema.Struct({ teamId: WsConnectTeamId })).pipe(
  Effect.mapError(() => new LocalAuth.LocalAuthError({ code: "invalid_input" })),
);
const teamMemberParams = HttpRouter.schemaParams(
  Schema.Struct({ teamId: WsConnectTeamId, userId: WsConnectUserId }),
).pipe(Effect.mapError(() => new LocalAuth.LocalAuthError({ code: "invalid_input" })));

const createTeamBody = body(jsonDecoder(WsConnectCreateTeamRequest), SHORT_BODY_DEADLINE);
const renameTeamBody = body(jsonDecoder(WsConnectRenameTeamRequest), SHORT_BODY_DEADLINE);
const archiveTeamBody = body(jsonDecoder(WsConnectSetTeamArchiveRequest), SHORT_BODY_DEADLINE);
const putTeamMemberBody = body(jsonDecoder(WsConnectPutTeamMemberRequest), SHORT_BODY_DEADLINE);

const layerTeamRoutes = HttpRouter.use(
  Effect.fnUntraced(function* (router) {
    const teams = yield* Teams.Teams;
    const auth = yield* LocalAuth.LocalAuth;
    const authenticatedAdmin = authenticatedRequest(auth, true);
    const paths = WS_CONNECT_TEAM_PATHS;
    yield* router.add(
      "GET",
      paths.teams,
      Effect.gen(function* () {
        const token = yield* readBearer;
        return HttpServerResponse.jsonUnsafe({
          teams: yield* teams.listMyTeams(token),
        } satisfies WsConnectListMyTeamsResponse);
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "GET",
      paths.adminTeams,
      Effect.gen(function* () {
        const token = yield* readBearer;
        return HttpServerResponse.jsonUnsafe({
          teams: yield* teams.listAdminTeams(token),
        } satisfies WsConnectListAdminTeamsResponse);
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "POST",
      paths.adminTeams,
      Effect.gen(function* () {
        const { token } = yield* authenticatedAdmin;
        const input = yield* createTeamBody;
        const team = yield* teams.createTeam(token, input);
        return HttpServerResponse.jsonUnsafe({ team } satisfies WsConnectTeamResponse, {
          status: 201,
        });
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "PATCH",
      paths.adminTeam,
      Effect.gen(function* () {
        const { token } = yield* authenticatedAdmin;
        const { teamId } = yield* teamParams;
        const { archived } = yield* archiveTeamBody;
        const team = yield* teams.setArchived(token, teamId, archived);
        return HttpServerResponse.jsonUnsafe({ team } satisfies WsConnectTeamResponse);
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "PATCH",
      paths.team,
      Effect.gen(function* () {
        const token = yield* readBearer;
        const { teamId } = yield* teamParams.pipe(Effect.tapError(() => auth.session(token)));
        yield* teams.authorizeWrite(token, teamId, "rename");
        const { name } = yield* renameTeamBody;
        const team = yield* teams.rename(token, teamId, name);
        return HttpServerResponse.jsonUnsafe({ team } satisfies WsConnectTeamResponse);
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "GET",
      paths.members,
      Effect.gen(function* () {
        const token = yield* readBearer;
        const { teamId } = yield* teamParams;
        return HttpServerResponse.jsonUnsafe({
          members: yield* teams.listMembers(token, teamId),
        } satisfies WsConnectListTeamMembersResponse);
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "GET",
      paths.accounts,
      Effect.gen(function* () {
        const token = yield* readBearer;
        const { teamId } = yield* teamParams;
        return HttpServerResponse.jsonUnsafe({
          accounts: yield* teams.listAccounts(token, teamId),
        } satisfies WsConnectListTeamAccountsResponse);
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "PUT",
      paths.member,
      Effect.gen(function* () {
        const token = yield* readBearer;
        const { teamId, userId } = yield* teamMemberParams.pipe(
          Effect.tapError(() => auth.session(token)),
        );
        yield* teams.authorizeWrite(token, teamId, "roster");
        const input = yield* putTeamMemberBody;
        const member = yield* teams.putMember(token, teamId, userId, input);
        return HttpServerResponse.jsonUnsafe({ member } satisfies WsConnectTeamMemberResponse);
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "DELETE",
      paths.member,
      Effect.gen(function* () {
        const token = yield* readBearer;
        const { teamId, userId } = yield* teamMemberParams;
        yield* teams.removeMember(token, teamId, userId);
        return HttpServerResponse.empty({ status: 204 });
      }).pipe(mapAuthErrors),
    );
  }),
).pipe(Layer.provide(Teams.layer));

const layerHealthRoute = HttpRouter.use(
  Effect.fnUntraced(function* (router) {
    const db = yield* RelayDb.RelayDb;
    yield* router.add(
      "GET",
      "/health",
      db.$client`SELECT 1`.pipe(
        Effect.as(
          HttpServerResponse.jsonUnsafe({
            ok: true,
            service: "relay",
          } satisfies RelayHealthResponse),
        ),
        Effect.catch(() =>
          Effect.logError("WS Connect database unavailable").pipe(
            Effect.as(
              HttpServerResponse.jsonUnsafe({ ok: false, service: "relay" }, { status: 503 }),
            ),
          ),
        ),
      ),
    );
  }),
);

// The shared registry group only reads registryEnabled from the hosted configuration tag.
const unused = Redacted.make("");
const layerRegistryConfiguration = RelayConfiguration.layer({
  registryEnabled: true,
  relayIssuer: "",
  apns: null,
  clerkSecretKey: unused,
  clerkPublishableKey: "",
  clerkJwtAudience: "",
  apnsDeliveryJobSigningSecret: unused,
  cloudMintPrivateKey: unused,
  cloudMintPublicKey: "",
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
});

const layerRegistryRoutes = HttpApiBuilder.layer(routerApi).pipe(
  Layer.provide(RegistryApi.layerRegistryApi),
  Layer.provide(ConnectRegistry.layer),
  Layer.provide(RelayDb.RelayTransactions.layer),
  Layer.provide(layerRegistryConfiguration),
  Layer.provide(layerRegistryClientAuth),
  Layer.provide(RegistryApi.layerSelfHostedRegistryScope),
  Layer.provide(RegistryApi.layerRegistryBodyLimit),
);

const layerClosedLibraryRoutes = ClosedLibraryApi.layer(
  Effect.flatMap(LocalAuth.LocalAuth, (auth) =>
    authenticatedRequest(auth, true).pipe(Effect.map(({ token }) => token)),
  ),
  body(jsonDecoder(WsConnectClosedLibraryConfirmRequest), SHORT_BODY_DEADLINE),
);

const cors = HttpMiddleware.cors({
  allowedMethods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "authorization",
    "content-type",
    "b3",
    "traceparent",
    "dpop",
    "x-ws-connect-registry-scope",
  ],
  exposedHeaders: ["www-authenticate", "retry-after"],
  maxAge: 600,
});

const requestSlots = Semaphore.make(32);

const layerRequestLimit = HttpRouter.middleware(
  Effect.map(
    requestSlots,
    (requests) =>
      <E, R>(app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
        requests
          .withPermitsIfAvailable(1)(app)
          .pipe(Effect.map(Option.getOrElse(() => authErrorResponse("rate_limited")))),
  ),
).layer;

class VaultHttp extends Context.Service<
  VaultHttp,
  Effect.Success<ReturnType<typeof VaultApi.makeVaultApi>> | undefined
>()("t3code-relay/selfHosted/http/VaultHttp") {}

const layerVaultHttp = (
  vaultOptions: VaultApi.VaultApiOptions | undefined,
  trustedProxy: NetAddress.IpAddress | undefined,
) =>
  Layer.effect(
    VaultHttp,
    vaultOptions === undefined
      ? Effect.undefined
      : Effect.flatMap(requestSlots, (permits) =>
          VaultApi.makeVaultApi(vaultOptions, trustedProxy, permits),
        ),
  );

const layerHttpPolicy = HttpRouter.middleware(
  Effect.gen(function* () {
    const vault = yield* VaultHttp;
    return (app) => {
      const ordinary = cors(
        app.pipe(
          Effect.provideService(HttpIncomingMessage.MaxBodySize, MAX_BODY_SIZE),
          Effect.map(HttpServerResponse.setHeaders(NO_STORE)),
          Effect.tap((response) =>
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest;
              yield* Effect.logInfo("WS Connect HTTP response", {
                method: request.method,
                status: response.status,
              });
            }),
          ),
        ),
      );
      return Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
        VaultApi.isVaultRequest(request)
          ? (vault?.handle(request) ?? Effect.succeed(VaultApi.absentVault))
          : ordinary,
      );
    };
  }),
  { global: true },
);

const layerVaultTracingPolicy = Layer.succeed(HttpMiddleware.TracerDisabledWhen)(
  VaultApi.isVaultRequest,
);

const layerNotFoundRoute = HttpRouter.add("*", "/*", HttpServerResponse.empty({ status: 404 }));
const authForRequests = Layer.effect(LocalAuth.LocalAuth, LocalAuth.LocalAuth);

const layerCapabilities = (hostSigning: boolean) =>
  HttpRouter.use(
    Effect.fnUntraced(function* (router) {
      const vault = yield* VaultHttp;
      const response = (vaultAvailable: boolean) =>
        HttpServerResponse.jsonUnsafe({
          teamsV1: true,
          teamAccountsV1: true,
          teamMemberAddOnlyV1: true,
          accountAdminV2: true,
          accountDisplayNameV1: true,
          sessionManagementV1: true,
          auditV1: true,
          ...(hostSigning && { teamHostLinksV1: true, personalHostsV1: true }),
          ...(vaultAvailable && { vaultV1: true }),
        } satisfies WsConnectCapabilities);
      yield* router.add(
        "GET",
        WS_CONNECT_CAPABILITIES_PATH,
        vault === undefined
          ? Effect.succeed(response(false))
          : HttpServerRequest.HttpServerRequest.pipe(
              Effect.flatMap(vault.advertises),
              Effect.map(response),
            ),
      );
    }),
  );

export const makeSelfHostedRoutes = <A = never, E = never, R = never>(options?: {
  readonly additionalRoutes?: Layer.Layer<A, E, R>;
  readonly teamHostRoutes?: Layer.Layer<A, E, R> | undefined;
  readonly trustedProxy?: NetAddress.IpAddress | undefined;
  readonly vault?: VaultApi.VaultApiOptions;
}) =>
  Layer.mergeAll(
    Layer.mergeAll(
      layerRegistryRoutes,
      layerClosedLibraryRoutes,
      layerIdentityRoutes,
      layerTeamRoutes,
      AuditApi.layer,
      layerCapabilities(options?.teamHostRoutes !== undefined),
      layerHealthRoute,
      layerNotFoundRoute,
      options?.additionalRoutes ?? Layer.empty,
      options?.teamHostRoutes ?? Layer.empty,
    ).pipe(Layer.provide(layerRequestLimit)),
    layerPublicCredentialRoutes(options?.trustedProxy),
    layerHttpPolicy,
    layerVaultTracingPolicy,
  ).pipe(
    Layer.provide(layerVaultHttp(options?.vault, options?.trustedProxy)),
    HttpRouter.provideRequest(authForRequests),
  );

export const startSelfHostedServer = Effect.fn("wsConnect.http.startServer")(function* <
  A = never,
  E = never,
  R = never,
  SE = never,
  SR = never,
>(
  serverLayer: Layer.Layer<
    HttpServer.HttpServer | HttpPlatform.HttpPlatform | Etag.Generator,
    SE,
    SR
  >,
  options?: Parameters<typeof makeSelfHostedRoutes<A, E, R>>[0],
) {
  const auth = yield* LocalAuth.LocalAuth;
  const built = yield* Layer.build(
    HttpRouter.serve(makeSelfHostedRoutes(options), { disableLogger: true }).pipe(
      Layer.provideMerge(serverLayer),
    ),
  );
  yield* auth.startAuditCleanup;
  return built;
});
