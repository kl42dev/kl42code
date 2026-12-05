import { type AuthEnvironmentScope, EnvironmentHttpApi } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SecretStoreAdmission from "../auth/SecretStoreAdmission.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import {
  clearPersistedServerRuntimeState,
  readLiveServerRuntimeState,
} from "../serverRuntimeState.ts";

export class RunningServerUnreachableError extends Schema.TaggedError<RunningServerUnreachableError>()(
  "RunningServerUnreachableError",
  { origin: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The T3 Code server at ${this.origin} is running but refused the connection, so nothing was changed. Retry, or restart the server and retry.`;
  }
}

export class RunningServerNoReplyError extends Schema.TaggedError<RunningServerNoReplyError>()(
  "RunningServerNoReplyError",
  { origin: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The T3 Code server at ${this.origin} did not reply, so the change may or may not have been made. Check the current state before you retry.`;
  }
}

export type ServerClient = HttpApiClient.ForApi<typeof EnvironmentHttpApi>;

// The scope revokes the session; the TTL bounds it if that never runs.
const SESSION_TTL = Duration.minutes(2);
const REQUEST_TIMEOUT = Duration.seconds(30);

/** A client of the server at `origin`, signed in as a short-lived session for the scope. */
export const serverClient = Effect.fn("RunningServer.serverClient")(function* (
  origin: string,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  subject = "cli",
) {
  const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* Effect.acquireRelease(
    environmentAuth.issueSession({ scopes, subject, label: "t3 cli", ttl: SESSION_TTL }),
    ({ sessionId }) => environmentAuth.revokeSession(sessionId).pipe(Effect.ignore({ log: true })),
  );
  return yield* HttpApiClient.make(EnvironmentHttpApi, {
    baseUrl: origin,
    transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(session.token)),
  }).pipe(Effect.provide(FetchHttpClient.layer));
});

// The request never reached a server, so it changed nothing there.
const NOT_CONNECTED_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
  "UND_ERR_CONNECT_TIMEOUT",
]);
const systemErrorCode = (error: unknown) =>
  [error, Predicate.hasProperty(error, "cause") ? error.cause : undefined]
    .map((candidate) => (Predicate.hasProperty(candidate, "code") ? candidate.code : undefined))
    .find(Predicate.isString);
const neverConnected = (cause: unknown) => {
  if (!HttpClientError.isHttpClientError(cause) || cause.reason._tag !== "TransportError") {
    return false;
  }
  const code = systemErrorCode(cause.reason.cause);
  return code !== undefined && NOT_CONNECTED_CODES.has(code);
};
const isUnanswered = (cause: unknown) =>
  Cause.isTimeoutError(cause) ||
  (HttpClientError.isHttpClientError(cause) && cause.response === undefined);

const provideDefaultProcessRunner = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.serviceOption(ProcessRunner.ProcessRunner).pipe(
    Effect.flatMap((existing) =>
      Option.isSome(existing)
        ? effect.pipe(Effect.provideService(ProcessRunner.ProcessRunner, existing.value))
        : effect.pipe(Effect.provide(ProcessRunner.layer)),
    ),
  );

const isCliDatabaseNotReadyError = Schema.is(SqlitePersistence.CliDatabaseNotReadyError);

/**
 * Makes a change through the running server, so the server applies it and its clients see it.
 * With no server, makes it locally while holding owner -> shared layout, so none starts midway.
 * Live admission closes completely (including CLI session revocation) before any local fallback.
 */
export const changeState = Effect.fn("RunningServer.changeState")(function* <A, E, R, E2, R2>({
  scopes,
  sessionSubject,
  viaServer,
  locally,
}: {
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly sessionSubject?: "t3-project-add" | undefined;
  readonly viaServer: (
    client: ServerClient,
    environmentAuth: EnvironmentAuth.EnvironmentAuth["Service"],
  ) => Effect.Effect<A, E, R>;
  readonly locally: Effect.Effect<A, E2, R2>;
}) {
  const config = yield* ServerConfig.ServerConfig;
  const { serverRuntimeStatePath } = config;
  const changeLocally = <E3>(
    ifServerRuns: (error: ServerOwnership.ServerAlreadyRunningError) => Effect.Effect<never, E3>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* ServerConfig.ensureMinimalStateDirectory(config.stateDir).pipe(
          Effect.mapError(
            (cause) =>
              new SecretStoreAdmission.SecretStoreAdmissionError({
                reason: "unsafe_layout",
                baseDir: config.baseDir,
                stateDir: config.stateDir,
                cause,
              }),
          ),
        );
        yield* ServerOwnership.acquireServerOwnership(serverRuntimeStatePath).pipe(
          provideDefaultProcessRunner,
          Effect.catchTags({ ServerAlreadyRunningError: ifServerRuns }),
        );
        const layoutLease = yield* SecretStoreAdmission.acquireLayoutAdmission({
          baseDir: config.baseDir,
          stateDir: config.stateDir,
          mode: "shared",
          busyTimeoutMs: 250,
          createIfMissing: true,
        });
        // Run caller's local mutation in a nested scope so DB/store close BEFORE layoutLease & owner.
        const result = yield* Effect.scoped(
          locally.pipe(
            Effect.provideService(SecretStoreAdmission.SecretStoreLayoutLease, layoutLease),
          ),
        );
        // The lock proves the recorded server is gone; drop its record once the change lands.
        yield* clearPersistedServerRuntimeState(serverRuntimeStatePath);
        return result;
      }),
    );

  const running = yield* readLiveServerRuntimeState(serverRuntimeStatePath);
  if (Option.isNone(running)) return yield* changeLocally(Effect.fail);
  const { origin } = running.value;
  return yield* Effect.gen(function* () {
    const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const client = yield* serverClient(origin, scopes, sessionSubject);
    return yield* viaServer(client, environmentAuth);
  }).pipe(
    Effect.timeout(REQUEST_TIMEOUT),
    Effect.scoped,
    Effect.provide(
      EnvironmentAuth.layerLiveRuntime.pipe(Layer.provide(ServerConfig.layer(config))),
    ),
    // A refused connection reached no server, so the lock decides whether one still runs.
    Effect.catchIf(neverConnected, (cause) =>
      changeLocally(() => Effect.fail(new RunningServerUnreachableError({ origin, cause }))),
    ),
    // Live storage rejected missing/pending/non-WAL without sending a request; let owner decide.
    Effect.catchIf(isCliDatabaseNotReadyError, () =>
      changeLocally(({ stateDir }) =>
        Effect.fail(new SqlitePersistence.ServerOwnsDatabaseError({ stateDir })),
      ),
    ),
    // Once connected, the server may have made the change; writing it again could repeat it.
    Effect.catchIf(isUnanswered, (cause) =>
      Effect.fail(new RunningServerNoReplyError({ origin, cause })),
    ),
  );
});
