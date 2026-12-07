import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts";
import { TEAM_HOST_PERMISSIONS } from "@t3tools/contracts/teamHostAccess";
import * as Clock from "effect/Clock";
import { withDurableTransaction } from "@t3tools/shared/nodeSqliteClient";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SessionStore from "./SessionStore.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import { base64UrlDecodeUtf8, base64UrlEncode } from "./utils.ts";
import * as PayloadSigner from "./PayloadSigner.ts";

const layerServerConfig = (overrides?: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return {
        ...config,
        ...overrides,
      } satisfies ServerConfig.ServerConfig["Service"];
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-session-test-" })));

const layerServerEnvironment = (environmentId: EnvironmentId) =>
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  });

const layerSessionStore = (
  overrides?: Partial<ServerConfig.ServerConfig["Service"]>,
  environmentId = EnvironmentId.make("test-environment"),
) =>
  SessionStore.layer.pipe(
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(layerServerEnvironment(environmentId)),
    Layer.provide(layerServerConfig(overrides)),
  );

const relaySessionInput = {
  subject: "managed-relay-bootstrap",
  method: "dpop-access-token",
  proofKeyThumbprint: "relay-proof-key",
  ttl: Duration.hours(1),
  client: { label: "Relay desktop", deviceType: "desktop" },
} as const;

const makeDiskSessionStoreLayer = Effect.fn("makeDiskSessionStoreLayer")(function* (
  baseDir: string,
  token?: string,
) {
  const devUrl = new URL("http://127.0.0.1:5173");
  const paths = yield* ServerConfig.deriveServerPaths(baseDir, devUrl, {
    baseDirIsExplicit: true,
  });
  yield* ServerConfig.ensureServerDirectories(paths);
  const layerPersistence = SqlitePersistence.layerFromPath(paths.dbPath);
  return SessionStore.layer.pipe(
    Layer.provideMerge(layerPersistence),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(layerServerEnvironment(EnvironmentId.make(baseDir))),
    Layer.provide(
      layerServerConfig({
        ...paths,
        baseDir,
        mode: "web",
        devUrl,
        ...(token === undefined ? {} : { devAuthToken: Redacted.make(token) }),
      }),
    ),
  );
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("SessionStore.layer", (it) => {
  it.effect.each(["revoke", "revokeAllExcept", "replace"] as const)(
    "invalidates every connection for a session on %s and leaves other sessions active",
    (operation) =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const owner = yield* sessions.issue({ subject: "owner" });
        const client = yield* sessions.issue(relaySessionInput);
        const ownerInvalidated = yield* Deferred.make<void>();
        yield* sessions
          .awaitInvalidation(owner.sessionId)
          .pipe(
            Effect.andThen(Deferred.succeed(ownerInvalidated, undefined)),
            Effect.forkScoped({ startImmediately: true }),
          );
        const first = yield* sessions
          .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const second = yield* sessions
          .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
          .pipe(Effect.forkScoped({ startImmediately: true }));
        if (operation === "revoke") yield* sessions.revoke(client.sessionId);
        else if (operation === "revokeAllExcept") yield* sessions.revokeAllExcept(owner.sessionId);
        else yield* sessions.issue({ ...relaySessionInput, replaceSessionId: client.sessionId });
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        expect(yield* Deferred.isDone(ownerInvalidated)).toBe(false);
        yield* sessions.awaitInvalidation(client.sessionId);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("expires a connected session at its credential deadline", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const client = yield* sessions.issue(relaySessionInput);
      yield* sessions.markConnected(client.sessionId);
      const invalidated = yield* Deferred.make<void>();
      const watcher = yield* sessions
        .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(59));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* Fiber.join(watcher);
      yield* sessions.awaitInvalidation(client.sessionId);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect.each([
    { name: "a renewal for the same key", renewal: {}, closesAtMinute: 119 },
    {
      name: "a renewal for the same key, on a media ticket",
      renewal: {},
      closesAtMinute: 119,
      ticket: "media",
    },
    {
      name: "a renewal for another key",
      renewal: { proofKeyThumbprint: "other-proof-key" },
      closesAtMinute: 60,
    },
    {
      name: "a renewal with fewer scopes",
      renewal: { scopes: ["orchestration:read"] as const },
      closesAtMinute: 60,
    },
    {
      name: "a renewal, until the original is revoked",
      renewal: {},
      closesAtMinute: 90,
      revoke: "original",
    },
    {
      name: "a renewal, until the renewal is revoked",
      renewal: {},
      closesAtMinute: 90,
      revoke: "renewal",
    },
  ] as const)("closes a DPoP socket at minute $closesAtMinute after $name", (testCase) =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const client = yield* sessions.issue(relaySessionInput);
      const invalidated = yield* Deferred.make<void>();
      // Media tickets carry no proof key, so their routes wait without one.
      const watched =
        "ticket" in testCase
          ? yield* sessions.verifyWebSocketToken(
              (yield* sessions.issueWebSocketToken(client.sessionId, { audience: "media" })).token,
            )
          : {
              sessionId: client.sessionId,
              proofKeyThumbprint: relaySessionInput.proofKeyThumbprint,
            };
      const watcher = yield* sessions
        .awaitInvalidation(watched.sessionId, watched.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(59));
      const renewal = yield* sessions.issue({ ...relaySessionInput, ...testCase.renewal });
      yield* TestClock.adjust(Duration.millis((testCase.closesAtMinute - 59) * 60_000 - 1));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      if (testCase.closesAtMinute > 60) {
        const original = { ...client, subject: relaySessionInput.subject };
        const successor = { ...renewal, subject: relaySessionInput.subject };
        expect(yield* Effect.flip(sessions.proveLiveRpcSession(original))).toMatchObject({
          reason: "expired",
        });
        expect((yield* sessions.proveLiveRpcSession(successor)).sessionId).toBe(renewal.sessionId);
      }
      yield* TestClock.adjust(Duration.millis(1));
      if ("revoke" in testCase) {
        yield* sessions.revoke(
          testCase.revoke === "original" ? client.sessionId : renewal.sessionId,
        );
      }
      yield* Fiber.join(watcher);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("keeps a socket on a session renewed in place until its moved deadline", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const renewable = { ttl: Duration.hours(1), renewalWindow: Duration.hours(2) };
      const client = yield* sessions.issue({ ...relaySessionInput, ...renewable });
      const invalidated = yield* Deferred.make<void>();
      const watcher = yield* sessions
        .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(90));
      yield* sessions.renew(client.token, {
        proofKeyThumbprint: relaySessionInput.proofKeyThumbprint,
        consumeProof: Effect.void,
        ...renewable,
      });
      yield* TestClock.adjust(Duration.millis(120 * 60_000 - 1));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* TestClock.adjust(Duration.millis(1));
      yield* Fiber.join(watcher);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("closes a DPoP socket when an earlier renewal in its chain is revoked", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const client = yield* sessions.issue(relaySessionInput);
      const invalidated = yield* Deferred.make<void>();
      const watcher = yield* sessions
        .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(59));
      const first = yield* sessions.issue(relaySessionInput);
      yield* TestClock.adjust(Duration.minutes(59));
      yield* sessions.issue(relaySessionInput);
      // Past the first renewal's expiry, so the socket now follows the second.
      yield* TestClock.adjust(Duration.minutes(2));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* sessions.revoke(first.sessionId);
      yield* Fiber.join(watcher);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("keeps a renewed DPoP socket when another socket on its expired session closes", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const client = yield* sessions.issue(relaySessionInput);
      yield* sessions.markConnected(client.sessionId);
      const invalidated = yield* Deferred.make<void>();
      const watcher = yield* sessions
        .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(Duration.minutes(59));
      yield* sessions.issue(relaySessionInput);
      yield* TestClock.adjust(Duration.minutes(2));
      // An expired session that loses its last socket is reported as removed, not revoked.
      yield* sessions.markDisconnected(client.sessionId);
      yield* TestClock.adjust(Duration.millis(58 * 60_000 - 1));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* TestClock.adjust(Duration.millis(1));
      yield* Fiber.join(watcher);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("keys remote cookies by environment identity instead of state directory", () =>
    Effect.gen(function* () {
      const cookieName = (stateDir: string, environmentId: EnvironmentId) =>
        Effect.gen(function* () {
          const sessions = yield* SessionStore.SessionStore;
          return sessions.cookieName;
        }).pipe(
          Effect.provide(
            layerSessionStore({ mode: "web", host: "192.168.1.50", stateDir }, environmentId),
          ),
        );

      // The secret store admits only a state directory that exists, so both are real.
      const fs = yield* FileSystem.FileSystem;
      const stateDirOne = yield* fs.makeTempDirectoryScoped({ prefix: "t3-session-cookie-one-" });
      const stateDirMoved = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-session-cookie-moved-",
      });
      const original = yield* cookieName(stateDirOne, EnvironmentId.make("environment-one"));
      const moved = yield* cookieName(stateDirMoved, EnvironmentId.make("environment-one"));
      const other = yield* cookieName(stateDirOne, EnvironmentId.make("environment-two"));

      expect(moved).toBe(original);
      expect(other).not.toBe(original);
    }),
  );

  it.effect("keeps reusable dev auth local across disk-backed stores and restarts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const token = "reusable-dev-auth-token-that-is-long-enough";
      const baseA = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dev-auth-a-" });
      const baseB = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dev-auth-b-" });
      const layerA = yield* makeDiskSessionStoreLayer(baseA, token);
      const fromA = yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const dev = yield* sessions.verify(token);
        const local = yield* sessions.issue({ subject: "environment-a" });
        const ticket = yield* sessions.issueWebSocketToken(local.sessionId);
        yield* sessions.revoke(dev.sessionId);
        return { dev, local, ticket };
      }).pipe(Effect.provide(layerA), Effect.scoped);

      const layerB = yield* makeDiskSessionStoreLayer(baseB, token);
      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const dev = yield* sessions.verify(token);
        expect(dev.sessionId).toBe(fromA.dev.sessionId);
        expect((yield* Effect.flip(sessions.verify(fromA.local.token)))._tag).toBe(
          "InvalidSessionTokenSignatureError",
        );
        expect((yield* Effect.flip(sessions.verifyWebSocketToken(fromA.ticket.token)))._tag).toBe(
          "InvalidWebSocketTokenSignatureError",
        );
      }).pipe(Effect.provide(layerB), Effect.scoped);

      const layerReopenedB = yield* makeDiskSessionStoreLayer(baseB, token);
      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const dev = yield* sessions.verify(token);
        expect(dev.sessionId).toBe(fromA.dev.sessionId);
        const ticket = yield* sessions.issueWebSocketToken(dev.sessionId);
        expect((yield* sessions.verifyWebSocketToken(ticket.token)).sessionId).toBe(dev.sessionId);
        const { teamHost: _teamHost, ...handshake } = yield* sessions.verifyWebSocketToken(
          ticket.token,
        );
        const proof = yield* sessions.proveLiveRpcSession(handshake);
        expect(proof).toMatchObject({
          authority: "ordinary",
          subject: "reusable-dev-token",
          method: "browser-session-cookie",
          scopes: [...new Set(dev.scopes)].sort(),
        });
        expect(proof.proofKeyThumbprint).toBeUndefined();
        const sql = yield* SqlClient.SqlClient;
        expect(
          yield* withDurableTransaction(sql)(SessionStore.checkExactRpcSession(sql, proof)),
        ).toBe(true);
      }).pipe(Effect.provide(layerReopenedB), Effect.scoped);

      const layerReopenedA = yield* makeDiskSessionStoreLayer(baseA, token);
      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        expect((yield* Effect.flip(sessions.verify(token)))._tag).toBe("SessionTokenRevokedError");
      }).pipe(Effect.provide(layerReopenedA), Effect.scoped);
    }),
  );

  it.effect("invalidates old dev credentials and tickets after rotation or removal", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dev-auth-rotation-" });
      const oldToken = "old-reusable-dev-auth-token-that-is-long-enough";
      const newToken = "new-reusable-dev-auth-token-that-is-long-enough";
      const layerInitial = yield* makeDiskSessionStoreLayer(baseDir, oldToken);
      const old = yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const dev = yield* sessions.verify(oldToken);
        const ticket = yield* sessions.issueWebSocketToken(dev.sessionId);
        return { dev, ticket };
      }).pipe(Effect.provide(layerInitial), Effect.scoped);

      const layerRotated = yield* makeDiskSessionStoreLayer(baseDir, newToken);
      const rotated = yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        expect((yield* Effect.flip(sessions.verify(oldToken)))._tag).toBe(
          "MalformedSessionTokenError",
        );
        expect((yield* Effect.flip(sessions.verifyWebSocketToken(old.ticket.token)))._tag).toBe(
          "UnknownWebSocketSessionError",
        );
        expect(
          (yield* sessions.listActive()).some((row) => row.sessionId === old.dev.sessionId),
        ).toBe(true);
        const dev = yield* sessions.verify(newToken);
        const ticket = yield* sessions.issueWebSocketToken(dev.sessionId);
        return { dev, ticket };
      }).pipe(Effect.provide(layerRotated), Effect.scoped);

      const layerRemoved = yield* makeDiskSessionStoreLayer(baseDir);
      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        expect((yield* Effect.flip(sessions.verify(newToken)))._tag).toBe(
          "MalformedSessionTokenError",
        );
        expect((yield* Effect.flip(sessions.verifyWebSocketToken(rotated.ticket.token)))._tag).toBe(
          "UnknownWebSocketSessionError",
        );
        expect(
          (yield* sessions.listActive()).some((row) => row.sessionId === rotated.dev.sessionId),
        ).toBe(true);
      }).pipe(Effect.provide(layerRemoved), Effect.scoped);
    }),
  );

  it.effect("carries a runtime-mode ceiling only on sessions issued with one", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const capped = yield* sessions.issue({
        subject: "mcp-client",
        method: "bearer-access-token",
        runtimeModeCeiling: "auto",
      });
      const uncapped = yield* sessions.issue({ method: "bearer-access-token" });

      expect((yield* sessions.verify(capped.token)).runtimeModeCeiling).toBe("auto");
      expect((yield* sessions.verify(uncapped.token)).runtimeModeCeiling).toBeUndefined();
    }).pipe(Effect.provide(layerSessionStore())),
  );
  it.effect("takes scopes from the session record", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const legacyScopes = ["orchestration:read", "terminal:operate", "review:write"] as const;
      const issued = yield* sessions.issue({ subject: "one-time-token", scopes: legacyScopes });
      const [encodedPayload] = issued.token.split(".");
      const currentClaims = base64UrlDecodeUtf8(encodedPayload!);
      expect(currentClaims).toContain('"v":1');
      const signer = yield* PayloadSigner.fromSecret(
        yield* secrets.getOrCreateRandom("server-signing-key", 32),
      );
      const resign = (claims: string) => {
        const payload = base64UrlEncode(claims);
        return signer.sign(payload).pipe(Effect.map((signature) => `${payload}.${signature}`));
      };
      const legacyToken = yield* resign(currentClaims.replace('"v":1', '"v":2'));
      const editedToken = yield* resign(
        currentClaims.replace(/"scopes":\[[^\]]*\]/, '"scopes":["access:write"]'),
      );

      expect((yield* sessions.verify(issued.token)).scopes).toEqual(legacyScopes);
      expect((yield* sessions.verify(legacyToken)).scopes).toEqual(legacyScopes);
      expect((yield* sessions.verify(editedToken)).scopes).toEqual(legacyScopes);
    }).pipe(
      Effect.provide(
        SessionStore.layer.pipe(
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provide(SqlitePersistence.layerMemory),
          Layer.provide(layerServerEnvironment(EnvironmentId.make("test-environment"))),
          Layer.provide(layerServerConfig()),
        ),
      ),
    ),
  );

  it.effect("atomically replaces active sessions with the same subject and method", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const browser = yield* sessions.issue({
        subject: "desktop-bootstrap",
        method: "browser-session-cookie",
      });
      const [firstBearer, secondBearer] = yield* Effect.all(
        [
          sessions.issue({
            subject: "desktop-bootstrap",
            method: "bearer-access-token",
            replaceActiveForSubjectAndMethod: true,
          }),
          sessions.issue({
            subject: "desktop-bootstrap",
            method: "bearer-access-token",
            replaceActiveForSubjectAndMethod: true,
          }),
        ],
        { concurrency: "unbounded" },
      );

      const active = yield* sessions.listActive();
      const bearerVerification = yield* Effect.all([
        sessions.verify(firstBearer.token).pipe(Effect.option),
        sessions.verify(secondBearer.token).pipe(Effect.option),
      ]);

      expect(active).toHaveLength(2);
      expect(active.find((entry) => entry.sessionId === browser.sessionId)).toBeDefined();
      expect(
        active.filter(
          (entry) =>
            entry.subject === "desktop-bootstrap" && entry.method === "bearer-access-token",
        ),
      ).toHaveLength(1);
      expect(bearerVerification.filter(Option.isSome)).toHaveLength(1);
    }).pipe(Effect.provide(layerSessionStore())),
  );

  it.effect("keeps the previous desktop session valid when replacement fails", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const previous = yield* sessions.issue({
        subject: "desktop-bootstrap",
        method: "bearer-access-token",
      });
      yield* sql`
        CREATE TRIGGER reject_auth_session_insert BEFORE INSERT ON auth_sessions
        BEGIN
          SELECT RAISE(ABORT, 'simulated insert failure');
        END
      `;

      const error = yield* sessions
        .issue({
          subject: "desktop-bootstrap",
          method: "bearer-access-token",
          replaceActiveForSubjectAndMethod: true,
        })
        .pipe(Effect.flip);

      expect(error._tag).toBe("SessionCredentialIssueError");
      expect((yield* sessions.verify(previous.token)).sessionId).toBe(previous.sessionId);
      expect((yield* sessions.listActive()).map((session) => session.sessionId)).toEqual([
        previous.sessionId,
      ]);
    }).pipe(Effect.provide(Layer.mergeAll(layerSessionStore(), SqlitePersistence.layerMemory))),
  );

  it.effect.each(["insert", "revoke"] as const)(
    "keeps existing browser sessions valid when replacement cannot %s",
    (operation) =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const sql = yield* SqlClient.SqlClient;
        const previous = yield* sessions.issue({ subject: "one-time-token" });
        const unrelated = yield* sessions.issue({ subject: "one-time-token" });
        if (operation === "insert") {
          yield* sql`
            CREATE TRIGGER reject_auth_session_insert BEFORE INSERT ON auth_sessions
            BEGIN
              SELECT RAISE(ABORT, 'simulated insert failure');
            END
          `;
        } else {
          yield* sql`
            CREATE TRIGGER reject_auth_session_revocation BEFORE UPDATE OF revoked_at ON auth_sessions
            BEGIN
              SELECT RAISE(ABORT, 'simulated revocation failure');
            END
          `;
        }

        const error = yield* sessions
          .issue({
            subject: "replacement-pairing",
            scopes: ["orchestration:read"],
            replaceSessionId: previous.sessionId,
          })
          .pipe(Effect.flip);

        expect(error._tag).toBe("SessionCredentialIssueError");
        expect((yield* sessions.verify(previous.token)).sessionId).toBe(previous.sessionId);
        expect((yield* sessions.verify(unrelated.token)).sessionId).toBe(unrelated.sessionId);
        expect((yield* sessions.listActive()).map((session) => session.sessionId).sort()).toEqual(
          [previous.sessionId, unrelated.sessionId].sort(),
        );
      }).pipe(Effect.provide(Layer.mergeAll(layerSessionStore(), SqlitePersistence.layerMemory))),
  );

  it.effect("rejects websocket tokens once the parent session has expired", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const issued = yield* sessions.issue({
        method: "bearer-access-token",
        subject: "short-lived",
        ttl: Duration.seconds(1),
      });
      const websocket = yield* sessions.issueWebSocketToken(issued.sessionId);

      yield* TestClock.adjust(Duration.seconds(2));

      const error = yield* Effect.flip(sessions.verifyWebSocketToken(websocket.token));
      expect(error._tag).toBe("WebSocketSessionExpiredError");
      if (error._tag === "WebSocketSessionExpiredError") {
        expect(error.sessionId).toBe(issued.sessionId);
        expect(error.expiresAt.epochMilliseconds).toBe(issued.expiresAt.epochMilliseconds);
        expect(error.observedAt.epochMilliseconds).toBeGreaterThan(
          error.expiresAt.epochMilliseconds,
        );
      }
    }).pipe(Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("extends a session once per step and refuses one that has ended", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const step = Duration.days(1);
      const issued = yield* sessions.issue({ subject: "owner" });
      const idle = yield* sessions.issue({ subject: "owner" });
      const millis = (expiresAt: Option.Option<DateTime.Utc>) =>
        Option.getOrNull(Option.map(expiresAt, (value) => value.epochMilliseconds));
      const stored = sessions
        .listActive()
        .pipe(
          Effect.map(
            (active) =>
              active.find((entry) => entry.sessionId === issued.sessionId)?.expiresAt
                .epochMilliseconds,
          ),
        );

      // Less than a step short: the row keeps its expiry.
      const near = DateTime.toUtc(DateTime.add(issued.expiresAt, { hours: 12 }));
      expect(millis(yield* sessions.extend(issued.sessionId, near, step))).toBe(
        issued.expiresAt.epochMilliseconds,
      );
      expect(yield* stored).toBe(issued.expiresAt.epochMilliseconds);

      const renewed = DateTime.toUtc(DateTime.add(issued.expiresAt, { days: 20 }));
      expect(millis(yield* sessions.extend(issued.sessionId, renewed, step))).toBe(
        renewed.epochMilliseconds,
      );
      // A second use that read the old expiry finds the row renewed and takes its deadline.
      const overlapping = DateTime.add(renewed, { minutes: 1 });
      expect(millis(yield* sessions.extend(issued.sessionId, overlapping, step))).toBe(
        renewed.epochMilliseconds,
      );
      expect(yield* stored).toBe(renewed.epochMilliseconds);

      yield* sessions.revoke(issued.sessionId);
      expect(millis(yield* sessions.extend(issued.sessionId, overlapping, step))).toBeNull();

      yield* TestClock.setTime(idle.expiresAt.epochMilliseconds);
      const afterExpiry = DateTime.toUtc(DateTime.add(idle.expiresAt, { days: 30 }));
      expect(millis(yield* sessions.extend(idle.sessionId, afterExpiry, step))).toBeNull();
    }).pipe(Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("lists active sessions, tracks connectivity, and revokes other sessions", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const administrative = yield* sessions.issue({
        subject: "desktop-bootstrap",
        scopes: ["orchestration:read", "access:write"],
        client: {
          label: "Desktop app",
          deviceType: "desktop",
          os: "macOS",
          browser: "Electron",
        },
      });
      const client = yield* sessions.issue({
        subject: "one-time-token",
        scopes: ["orchestration:read"],
        client: {
          label: "Julius iPhone",
          deviceType: "mobile",
          os: "iOS",
          browser: "Safari",
          ipAddress: "192.168.1.88",
        },
      });
      const clientWebSocket = yield* sessions.issueWebSocketToken(client.sessionId);

      yield* sessions.markConnected(client.sessionId);
      const beforeRevoke = yield* sessions.listActive();
      const revokedCount = yield* sessions.revokeAllExcept(administrative.sessionId);
      const afterRevoke = yield* sessions.listActive();
      const revokedClient = yield* Effect.flip(sessions.verify(client.token));
      const revokedClientWebSocket = yield* Effect.flip(
        sessions.verifyWebSocketToken(clientWebSocket.token),
      );

      expect(beforeRevoke).toHaveLength(2);
      expect(beforeRevoke.find((entry) => entry.sessionId === client.sessionId)?.connected).toBe(
        true,
      );
      expect(beforeRevoke.find((entry) => entry.sessionId === client.sessionId)?.client.label).toBe(
        "Julius iPhone",
      );
      expect(
        beforeRevoke.find((entry) => entry.sessionId === administrative.sessionId)?.client
          .deviceType,
      ).toBe("desktop");
      expect(revokedCount).toBe(1);
      expect(afterRevoke).toHaveLength(1);
      expect(afterRevoke[0]?.sessionId).toBe(administrative.sessionId);
      expect(revokedClient._tag).toBe("SessionTokenRevokedError");
      if (revokedClient._tag === "SessionTokenRevokedError") {
        expect(revokedClient.sessionId).toBe(client.sessionId);
        expect(revokedClient.revokedAt.epochMilliseconds).toBeGreaterThanOrEqual(0);
      }
      expect(revokedClientWebSocket._tag).toBe("WebSocketSessionRevokedError");
      if (revokedClientWebSocket._tag === "WebSocketSessionRevokedError") {
        expect(revokedClientWebSocket.sessionId).toBe(client.sessionId);
        expect(revokedClientWebSocket.revokedAt.epochMilliseconds).toBeGreaterThanOrEqual(0);
      }
    }).pipe(Effect.provide(layerSessionStore())),
  );
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("live RPC session proof", (it) => {
  const fixtures = Layer.mergeAll(layerSessionStore(), SqlitePersistence.layerMemory);
  const scopes = ["filesystem:write", "orchestration:read", "filesystem:read"] as const;
  const rpcSession = Effect.fn("test.rpcSession")(function* (
    input: Pick<
      NonNullable<Parameters<SessionStore.SessionStore["Service"]["issue"]>[0]>,
      "subject" | "method" | "proofKeyThumbprint"
    >,
  ) {
    const sessions = yield* SessionStore.SessionStore;
    const issued = yield* sessions.issue({ ...input, scopes, ttl: Duration.hours(1) });
    const ticket = yield* sessions.issueWebSocketToken(issued.sessionId, {
      audience: "rpc",
      ...(input.proofKeyThumbprint === undefined
        ? {}
        : { proofKeyThumbprint: input.proofKeyThumbprint }),
    });
    const { teamHost: _teamHost, ...handshake } = yield* sessions.verifyWebSocketToken(
      ticket.token,
    );
    return handshake;
  });

  it.effect.each([
    { subject: "desktop-bootstrap", method: "bearer-access-token" },
    { subject: "desktop-bootstrap", method: "browser-session-cookie" },
    { subject: "one-time-token", method: "dpop-access-token", proofKeyThumbprint: "direct-key" },
    { subject: "cloud-connect", method: "dpop-access-token", proofKeyThumbprint: "connect-key" },
    relaySessionInput,
  ] as const)("proves the exact stored authority for $subject ($method)", (input) =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const handshake = yield* rpcSession(input);
      const reordered = [scopes[1], scopes[2], scopes[0], scopes[2]];
      yield* sql`UPDATE auth_sessions SET scopes = ${JSON.stringify(reordered)} WHERE session_id = ${handshake.sessionId}`;

      const proof = yield* sessions.proveLiveRpcSession(handshake);
      expect(proof).toMatchObject({
        sessionId: handshake.sessionId,
        subject: input.subject,
        method: input.method,
        scopes: [...scopes].sort(),
        authority: "ordinary",
      });
      expect(proof.proofKeyThumbprint).toBe(handshake.proofKeyThumbprint);
      expect(proof).not.toHaveProperty("token");
      expect(
        yield* withDurableTransaction(sql)(SessionStore.checkExactRpcSession(sql, proof)),
      ).toBe(true);
    }).pipe(Effect.provide(fixtures)),
  );

  it.effect("proves each live same-key sibling by its own row", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const first = yield* rpcSession(relaySessionInput);
      const sibling = yield* rpcSession(relaySessionInput);
      expect(first.sessionId).not.toBe(sibling.sessionId);
      for (const binding of [first, sibling]) {
        const proof = yield* sessions.proveLiveRpcSession(binding);
        expect(proof.sessionId).toBe(binding.sessionId);
        expect(
          yield* withDurableTransaction(sql)(SessionStore.checkExactRpcSession(sql, proof)),
        ).toBe(true);
      }
    }).pipe(Effect.provide(fixtures)),
  );

  it.effect("explicit replacement revokes the exact old RPC row before expiry", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const first = yield* rpcSession(relaySessionInput);
      const proof = yield* sessions.proveLiveRpcSession(first);
      const replacement = yield* sessions.issue({
        ...relaySessionInput,
        scopes,
        replaceSessionId: first.sessionId,
      });
      expect(yield* Effect.flip(sessions.proveLiveRpcSession(first))).toMatchObject({
        reason: "revoked",
      });
      expect(
        yield* withDurableTransaction(sql)(SessionStore.checkExactRpcSession(sql, proof)),
      ).toBe(false);
      expect(
        (yield* sessions.proveLiveRpcSession({
          ...replacement,
          subject: relaySessionInput.subject,
        })).sessionId,
      ).toBe(replacement.sessionId);
    }).pipe(Effect.provide(fixtures)),
  );

  it.effect("proves the same renewed RPC row beyond its former deadline", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const renewable = { ...relaySessionInput, renewalWindow: Duration.hours(2), scopes };
      const issued = yield* sessions.issue(renewable);
      const binding = { ...issued, subject: relaySessionInput.subject };
      const proof = yield* sessions.proveLiveRpcSession(binding);
      yield* TestClock.adjust(Duration.minutes(90));
      const renewed = yield* sessions.renew(issued.token, {
        ...renewable,
        consumeProof: Effect.void,
      });
      expect(renewed.sessionId).toBe(issued.sessionId);
      yield* TestClock.adjust(Duration.minutes(31));
      expect((yield* sessions.proveLiveRpcSession(binding)).sessionId).toBe(issued.sessionId);
      expect(
        yield* withDurableTransaction(sql)(SessionStore.checkExactRpcSession(sql, proof)),
      ).toBe(true);
    }).pipe(Effect.provide(fixtures)),
  );

  it.effect.each([
    ["revoked", "revoke"],
    ["revoked", "delete"],
    ["expired", "expire"],
    ["proof-key-changed", "replace-key"],
    ["route-changed", "replace-subject"],
    ["route-changed", "replace-method"],
    ["route-changed", "attach-team"],
    ["scopes-changed", "remove-scope"],
    ["scopes-changed", "add-scope"],
  ] as const)(
    "refuses %s after %s changes the row that authenticated the socket",
    ([reason, change]) =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const sql = yield* SqlClient.SqlClient;
        const handshake = yield* rpcSession(relaySessionInput);
        const { sessionId } = handshake;
        const proof = yield* sessions.proveLiveRpcSession(handshake);
        const check = withDurableTransaction(sql)(SessionStore.checkExactRpcSession(sql, proof));

        switch (change) {
          case "revoke":
            expect(yield* sessions.revoke(sessionId)).toBe(true);
            break;
          case "delete":
            yield* sql`DELETE FROM auth_sessions WHERE session_id = ${sessionId}`;
            break;
          case "expire":
            yield* TestClock.adjust(Duration.hours(1));
            yield* rpcSession(relaySessionInput);
            break;
          case "replace-key":
            yield* sql`UPDATE auth_sessions SET proof_key_thumbprint = 'replacement-key'
            WHERE session_id = ${sessionId}`;
            break;
          case "replace-subject":
            yield* sql`UPDATE auth_sessions SET subject = 'mcp-client' WHERE session_id = ${sessionId}`;
            break;
          case "replace-method":
            yield* sql`UPDATE auth_sessions SET method = 'bearer-access-token' WHERE session_id = ${sessionId}`;
            break;
          case "attach-team":
            yield* sql`UPDATE auth_sessions SET team_enrollment_id = 'team' WHERE session_id = ${sessionId}`;
            break;
          case "remove-scope":
          case "add-scope": {
            const amended =
              change === "remove-scope" ? scopes.slice(1) : [...scopes, "access:write"];
            yield* sql`UPDATE auth_sessions SET scopes = ${JSON.stringify(amended)} WHERE session_id = ${sessionId}`;
            break;
          }
        }
        const refusal = yield* Effect.flip(sessions.proveLiveRpcSession(handshake));
        expect(refusal).toMatchObject({ _tag: "LiveRpcSessionRefused", reason });
        expect(yield* check).toBe(false);
      }).pipe(Effect.provide(Layer.merge(fixtures, TestClock.layer()))),
  );
  it.effect.each(["viewer", "trusted-operator"] as const)(
    "rechecks the stored %s profile before trusting the writer",
    (profile) =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const sql = yield* SqlClient.SqlClient;
        const teamHost = { enrollmentId: "a".repeat(32), profile };
        const proofKeyThumbprint = "team-key";
        const issued = yield* sessions.issue({
          subject: "team-host",
          method: "dpop-access-token",
          proofKeyThumbprint,
          scopes: TEAM_HOST_PERMISSIONS[profile],
        });
        yield* sql`UPDATE auth_sessions SET team_enrollment_id = ${teamHost.enrollmentId}
        WHERE session_id = ${issued.sessionId}`;
        const ticket = yield* sessions.issueWebSocketToken(issued.sessionId, {
          audience: "rpc",
          proofKeyThumbprint,
          teamHost,
        });
        const handshake = {
          ...(yield* sessions.verifyWebSocketToken(ticket.token)),
          teamHost: {
            ...teamHost,
            deadlineNanos: (yield* Clock.monotonicTimeNanos) + 60_000_000_000n,
          },
        };
        const proof = yield* sessions.proveLiveRpcSession(handshake);
        expect(proof.authority).toBe(profile);
        const check = withDurableTransaction(sql)(SessionStore.checkExactRpcSession(sql, proof));
        expect(yield* check).toBe(true);
        const invalid = [...TEAM_HOST_PERMISSIONS[profile], "filesystem:write"];
        yield* sql`UPDATE auth_sessions SET scopes = ${JSON.stringify(invalid)}
        WHERE session_id = ${issued.sessionId}`;
        expect(yield* check).toBe(false);
        expect(yield* Effect.flip(sessions.proveLiveRpcSession(handshake))).toMatchObject({
          reason: "route-changed",
        });
      }).pipe(Effect.provide(fixtures)),
  );
});
