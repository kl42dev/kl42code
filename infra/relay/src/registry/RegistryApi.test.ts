// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import { PGlite } from "@electric-sql/pglite";
import * as PgClient from "@effect/sql-pg/PgClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { sql, type SQL } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Reactivity from "effect/reactivity/Reactivity";
import {
  CONNECT_REGISTRY_LIMITS,
  CONNECT_REGISTRY_SPACE_HEADER,
  ConnectRegistryCapabilities,
  ConnectRegistryConflictError,
  ConnectRegistryInvalidRevisionError,
  ConnectRegistryLimitExceededError,
  ConnectRegistryListPackagesResponse,
  ConnectRegistryListProjectsResponse,
  ConnectRegistryListRevisionsResponse,
  ConnectRegistryNotFoundError,
  ConnectRegistryProjectResponse,
  ConnectRegistryPublishResponse,
  ConnectRegistryPullResponse,
  ConnectRegistryPutPlacementRequest,
  ConnectRegistryPutPlacementResponse,
  ConnectRegistryRegisterProjectRequest,
  ConnectRegistryRegisterProjectResponse,
  ConnectRegistryRemoveResponse,
  ConnectRegistrySkillQueryError,
  WsConnectClosedLibraryDeletePreview,
  WsConnectClosedLibraryListResponse,
  WsConnectClosedLibraryResponse,
  WsConnectClosedLibraryTransferPreview,
} from "@t3tools/contracts/connectRegistry";
import { libraryTreeDigestInput } from "@t3tools/contracts/libraryPortable";
import { RelayApi, RelayClientAuth, RelayClientPrincipal } from "@t3tools/contracts/relay";
import { WsConnectClosedAccountResponse } from "@t3tools/contracts/wsConnectAuth";
import skillsFixture from "../../../../packages/contracts/src/__fixtures__/skillsS1Relay.json" with { type: "json" };

import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import * as RelayHttpApi from "../http/Api.ts";
import * as Database from "../selfHosted/Database.ts";
import { makeSelfHostedRoutes } from "../selfHosted/http.ts";
import * as LocalAuth from "../selfHosted/LocalAuth.ts";
import {
  layerNativeTeamDatabase,
  layerTestDatabase,
  migrateBeforeTeams,
} from "../selfHosted/testDatabase.ts";
import { pgliteStream } from "../testUtils/pgliteStream.ts";
import * as ClosedLibraries from "./ClosedLibraries.ts";
import * as ConnectRegistry from "./ConnectRegistry.ts";
import * as RegistryApi from "./RegistryApi.ts";
import { verifyPortableRevision } from "./portableRevision.ts";

const layerPgliteRelayDb = Layer.effect(
  RelayDb.RelayDb,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const pg = yield* Effect.acquireRelease(
      Effect.promise(() => PGlite.create()),
      (client) => Effect.promise(() => client.close()),
    );
    const dir = yield* path.fromFileUrl(new URL("../../migrations/postgres/", import.meta.url));
    for (const name of (yield* fs.readDirectory(dir)).toSorted()) {
      const migration = yield* fs.readFileString(`${dir}${name}/migration.sql`);
      yield* Effect.promise(() => pg.exec(migration));
    }
    // PGlite asks for a cleartext password and accepts any.
    const client = yield* PgClient.makeClient({
      stream: pgliteStream(pg),
      prepare: false,
      password: Redacted.make("pglite"),
    });
    const db = yield* PgDrizzle.makeWithDefaults({}).pipe(
      Effect.provideService(PgClient.PgClient, client),
    );
    return Object.assign(db, { $client: client });
  }),
).pipe(Layer.provide(Reactivity.layer), Layer.provide(NodeServices.layer), Layer.orDie);

// Fixture principal: the bearer token is the account id.
const layerFixtureClientAuth = Layer.succeed(RelayClientAuth, {
  clientBearer: (effect, { credential }) =>
    Effect.provideService(effect, RelayClientPrincipal, {
      userId: Redacted.value(credential),
      token: Redacted.value(credential),
    }),
});

const alice = { userId: "00000000-0000-4000-a000-000000000001", role: "member" } as const;
const localAccounts = new Map<string, { userId: string; role: "member" | "admin" }>([
  ["user-a", alice],
  ["renewed-user-a", alice],
  ["user-b", { userId: "00000000-0000-4000-a000-000000000002", role: "member" }],
  ["admin", { userId: "00000000-0000-4000-a000-000000000003", role: "admin" }],
]);
const hasNativePostgres = Boolean(process.env.TEAM_HOST_TEST_POSTGRES_PORT);
const fixtureBearer = (account: string) =>
  NodeCrypto.createHash("sha256").update(`registry-fixture:${account}`).digest("base64url");

const seedLocalSessions = (db: RelayDb.RelayDb["Service"]) =>
  Effect.forEach(
    localAccounts,
    ([account, { userId }]) => db.$client`
      INSERT INTO ws_connect_sessions (token_digest, user_id, expires_at)
      VALUES (
        ${NodeCrypto.createHash("sha256").update(fixtureBearer(account)).digest("hex")},
        ${userId},
        statement_timestamp() + interval '1 hour'
      )
    `,
    { discard: true },
  );

const seedLocalAccounts = (db: RelayDb.RelayDb["Service"]) =>
  Effect.forEach(
    new Set(localAccounts.values()),
    ({ userId, role }) => db.$client`
      INSERT INTO ws_connect_users (user_id, username, role, password_hash)
      VALUES (${userId}, ${`fixture-${userId}`}, ${role}, 'inert-fixture')
    `,
    { discard: true },
  );

const relaySettings = (
  registryEnabled: boolean,
): RelayConfiguration.RelayConfiguration["Service"] => ({
  relayIssuer: "https://relay.example.test",
  apns: null,
  clerkSecretKey: Redacted.make("unused"),
  clerkPublishableKey: "pk_test_test",
  clerkJwtAudience: "t3-code-relay",
  apnsDeliveryJobSigningSecret: Redacted.make("unused"),
  cloudMintPrivateKey: Redacted.make("unused"),
  cloudMintPublicKey: "unused",
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
  registryEnabled,
});

type RelayKind = "enabled" | "disabled" | "pre-registry" | "self-hosted";

/** The self-hosted router with synthetic sessions, or the hosted Registry with fixture auth. */
const makeRelay = (
  kind: RelayKind,
  options?: { readonly upgradedDb?: RelayDb.RelayDb["Service"] },
) =>
  Effect.gen(function* () {
    const upgradedDb = options?.upgradedDb;
    const native = kind === "self-hosted" && !upgradedDb && hasNativePostgres;
    const db =
      kind === "pre-registry"
        ? null
        : (upgradedDb ??
          Context.get(
            yield* Layer.build(native ? layerNativeTeamDatabase : layerPgliteRelayDb),
            RelayDb.RelayDb,
          ));
    if (db && kind === "self-hosted") {
      if (!upgradedDb) {
        if (native) {
          yield* Database.migrate.pipe(
            Effect.provideService(RelayDb.RelayDb, db),
            Effect.provide(NodeServices.layer),
          );
        }
        yield* seedLocalAccounts(db);
        yield* db.$client`
          INSERT INTO ws_connect_team_members (team_id, user_id, role)
          SELECT teams.id, users.user_id, users.role FROM ws_connect_teams AS teams
          CROSS JOIN ws_connect_users AS users WHERE teams.legacy_default
        `;
      }
      yield* seedLocalSessions(db);
    }
    const routes =
      kind === "pre-registry" || db === null
        ? RelayHttpApi.layerNotFoundRoute
        : kind === "self-hosted"
          ? makeSelfHostedRoutes().pipe(
              Layer.provide(LocalAuth.layer),
              Layer.provide(Layer.succeed(RelayDb.RelayDb, db)),
            )
          : Layer.merge(
              HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.registry)).pipe(
                Layer.provide(RegistryApi.layerRegistryApi),
                Layer.provide(ConnectRegistry.layer),
                Layer.provide(RelayDb.RelayTransactions.layer),
                Layer.provide(Layer.succeed(RelayDb.RelayDb, db)),
                Layer.provide(RelayConfiguration.layer(relaySettings(kind !== "disabled"))),
                Layer.provide(layerFixtureClientAuth),
                Layer.provide(RegistryApi.layerRegistryBodyLimit),
              ),
              RelayHttpApi.layerNotFoundRoute,
            );
    const app = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(routes.pipe(Layer.provide(HttpServer.layerServices)), {
          disableLogger: true,
        }),
      ),
      (app) => Effect.promise(() => app.dispose()),
    );
    const call = (
      method: string,
      path: string,
      options: {
        readonly account?: string;
        readonly body?: unknown;
        readonly raw?: string;
        readonly headers?: HeadersInit;
      } = {},
    ) =>
      Effect.promise(async () => {
        const body =
          options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
        const headers = new Headers(options.headers);
        const account = options.account ?? "user-a";
        headers.set(
          "authorization",
          `Bearer ${kind === "self-hosted" ? fixtureBearer(account) : account}`,
        );
        if (body !== undefined) {
          headers.set("content-type", "application/json");
          headers.set("content-length", String(body.length));
        }
        const response = await app.handler(
          new Request(`https://relay.example.test${path}`, {
            method,
            headers,
            ...(body === undefined ? {} : { body }),
          }),
        );
        const text = await response.text();
        return {
          status: response.status,
          json: text === "" ? null : (JSON.parse(text) as unknown),
          cacheControl: response.headers.get("cache-control"),
        };
      });
    /** Writes rows straight into the account tables to reach a quota without hundreds of calls. */
    const seed = (query: SQL) =>
      db === null ? Effect.die("no database") : db.execute(query).pipe(Effect.orDie);
    return { call, handle: app.handler, seed, db };
  });

/** The registry service over `db`, for driving it below HTTP against the relay's database. */
const registryOver = (db: RelayDb.RelayDb["Service"]) =>
  Effect.service(ConnectRegistry.ConnectRegistry).pipe(
    Effect.provide(
      ConnectRegistry.layer.pipe(
        Layer.provide(RelayDb.RelayTransactions.layer),
        Layer.provide(Layer.succeed(RelayDb.RelayDb, db)),
      ),
    ),
  );

/**
 * Holds the first select statement's result until `release`, so another request can commit
 * between that statement and anything the caller reads next.
 */
const pauseAfterFirstSelect = (
  db: RelayDb.RelayDb["Service"],
  reached: Deferred.Deferred<void>,
  release: Deferred.Deferred<void>,
): RelayDb.RelayDb["Service"] => {
  let armed = true;
  const hold = Effect.suspend(() => {
    if (!armed) return Effect.void;
    armed = false;
    return Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)));
  });
  const wrap = (builder: object): unknown =>
    new Proxy(builder, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key);
        if (key === "pipe") {
          return (...operations: ReadonlyArray<(effect: unknown) => unknown>) =>
            operations.reduce<unknown>(
              (effect, operation) => operation(effect),
              (target as Effect.Effect<unknown>).pipe(Effect.tap(() => hold)),
            );
        }
        if (typeof value !== "function") return value;
        return (...args: ReadonlyArray<unknown>) => {
          const next: unknown = value.apply(target, args);
          return next !== null && typeof next === "object" && "pipe" in next ? wrap(next) : next;
        };
      },
    });
  return new Proxy(db, {
    get(target, key) {
      if (key === "select") {
        return (...args: Parameters<typeof target.select>) => wrap(target.select(...args));
      }
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
};

const expectOk = <S extends Schema.Top>(
  schema: S,
  response: { readonly status: number; readonly json: unknown },
) => {
  expect(response.status, JSON.stringify(response.json)).toBe(200);
  return Schema.decodeUnknownSync(schema as never)(response.json) as S["Type"];
};

const expectError = <S extends Schema.Top>(
  schema: S,
  status: number,
  response: { readonly status: number; readonly json: unknown },
) => {
  expect(response.status, JSON.stringify(response.json)).toBe(status);
  return Schema.decodeUnknownSync(schema as never)(response.json) as S["Type"];
};

const decodeRegistration = Schema.decodeEffect(ConnectRegistryRegisterProjectRequest);
const decodePlacement = Schema.decodeUnknownEffect(ConnectRegistryPutPlacementRequest);

const sha = (bytes: Uint8Array | string) =>
  `sha256:${NodeCrypto.createHash("sha256").update(bytes).digest("hex")}`;

interface FixtureFile {
  readonly path: string;
  readonly content: string | Uint8Array;
  readonly executable?: boolean;
}

const manifestFor = (packageId: string, version: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    schemaVersion: 1,
    packageId,
    version,
    components: [{ id: "hello", kind: "skill", path: "skills/hello" }],
    ...extra,
  });

const envelope = (packageId: string, files: ReadonlyArray<FixtureFile>) => {
  const entries = files.map((entry) => {
    const bytes =
      typeof entry.content === "string" ? Buffer.from(entry.content) : Buffer.from(entry.content);
    return {
      file: {
        path: entry.path,
        size: bytes.byteLength,
        executable: entry.executable ?? false,
        sha256: sha(bytes),
      },
      contentBase64: bytes.toString("base64"),
    };
  });
  return {
    schemaVersion: 1 as const,
    packageId,
    revisionId: sha(libraryTreeDigestInput(entries.map((entry) => entry.file))),
    files: entries,
  };
};

const demoFiles = (version = "1.0.0", skill = "# Hello\n"): ReadonlyArray<FixtureFile> => [
  { path: "t3-package.json", content: manifestFor("demo-pack", version) },
  { path: "skills/hello/SKILL.md", content: skill },
  { path: "skills/hello/run.sh", content: "echo hi\n", executable: true },
];

const publishPath = "/v1/registry/packages/demo-pack/revisions";
const projectPath = "/v1/registry/projects/demo";
const teamHeaders = { [CONNECT_REGISTRY_SPACE_HEADER]: "team" };
const teamAdmin = { account: "admin", headers: teamHeaders };
const otherTeamId = "00000000-0000-4000-a000-000000000004";
const forTeam = (teamId: string, account = "admin") => ({
  account,
  headers: { [CONNECT_REGISTRY_SPACE_HEADER]: `team:${teamId}` },
});

const project = (projectId: string, overrides: Record<string, unknown> = {}) => ({
  projectId,
  name: "Demo",
  gitReference: { remote: "https://github.com/example/demo.git", ref: "main" },
  desiredSelection: [],
  ...overrides,
});

const observation = (status: string) => ({
  status,
  appliedSelection: null,
  appliedProjectRevision: null,
  observedAt: "2026-11-20T10:00:00.000Z",
});

const withRelay = <A, E>(
  kind: RelayKind,
  body: (relay: Effect.Success<ReturnType<typeof makeRelay>>) => Effect.Effect<A, E>,
) => makeRelay(kind).pipe(Effect.flatMap(body), Effect.scoped);

describe("feature detection", () => {
  it.live("answers 404 on a relay without registry routes and on a disabled relay", () =>
    Effect.gen(function* () {
      yield* withRelay("pre-registry", ({ call }) =>
        Effect.gen(function* () {
          const response = yield* call("GET", "/v1/registry");
          expect(response).toMatchObject({ status: 404, json: null });
        }),
      );
      yield* withRelay("disabled", ({ call }) =>
        Effect.gen(function* () {
          for (const [method, path] of [
            ["GET", "/v1/registry"],
            ["GET", "/v1/registry/projects"],
            ["DELETE", "/v1/registry/packages/demo-pack/revisions/sha256:" + "0".repeat(64)],
          ] as const) {
            const response = yield* call(method, path);
            expect(response).toMatchObject({
              status: 404,
              json: { _tag: "ConnectRegistryDisabledError", code: "registry_disabled" },
            });
          }
        }),
      );
      yield* withRelay("enabled", ({ call }) =>
        Effect.gen(function* () {
          const capabilities = expectOk(
            ConnectRegistryCapabilities,
            yield* call("GET", "/v1/registry"),
          );
          expect(capabilities.limits).toEqual(CONNECT_REGISTRY_LIMITS);
          expect(capabilities.skillSummaries).toBe(skillsFixture.capabilitiesAfter.skillSummaries);
          expect(capabilities).not.toHaveProperty("teamLibrary");
          expect(capabilities).not.toHaveProperty("teamScopes");
          expect(capabilities).not.toHaveProperty("publisherAttribution");
          expect(yield* call("GET", "/v1/registry", { headers: teamHeaders })).toMatchObject({
            status: 403,
            json: { code: "registry_space_forbidden" },
          });
        }),
      );
    }),
  );
});

describe("package revisions", () => {
  it.live("pins the tree digest to the local library's golden revision ID", () =>
    Effect.sync(() => {
      // Golden value from apps/server/src/library/libraryRevision.ts#computeRevisionId.
      expect(envelope("demo-pack", demoFiles()).revisionId).toBe(
        "sha256:82730b72698cd4d8853df638af6f405b8402c5457f6048432011bfb8b382c35c",
      );
    }),
  );

  it.live("keeps same-version revisions side by side and republishing is a no-op", () =>
    withRelay("enabled", ({ call }) =>
      Effect.gen(function* () {
        const first = envelope("demo-pack", demoFiles("1.0.0"));
        const second = envelope("demo-pack", demoFiles("1.0.0", "# Hello again\n"));
        const created = expectOk(
          ConnectRegistryPublishResponse,
          yield* call("POST", publishPath, {
            body: { revision: first, sourceEnvironmentId: "env-studio" },
          }),
        );
        expect(created).toMatchObject({
          created: true,
          revision: {
            revisionId: first.revisionId,
            version: "1.0.0",
            fileCount: 3,
            sourceEnvironmentId: "env-studio",
          },
        });
        expect(created.revision).not.toHaveProperty("publisher");
        expectOk(
          ConnectRegistryPublishResponse,
          yield* call("POST", publishPath, { body: { revision: second } }),
        );
        const again = expectOk(
          ConnectRegistryPublishResponse,
          yield* call("POST", publishPath, { body: { revision: first } }),
        );
        expect(again).toEqual({ created: false, revision: created.revision });

        const listed = expectOk(
          ConnectRegistryListRevisionsResponse,
          yield* call("GET", publishPath),
        );
        expect(listed.revisions.map((revision) => revision.revisionId).toSorted()).toEqual(
          [first.revisionId, second.revisionId].toSorted(),
        );
        expect(new Set(listed.revisions.map((revision) => revision.version))).toEqual(
          new Set(["1.0.0"]),
        );
        const packages = expectOk(
          ConnectRegistryListPackagesResponse,
          yield* call("GET", "/v1/registry/packages"),
        );
        expect(packages.packages).toMatchObject([{ packageId: "demo-pack", revisionCount: 2 }]);
      }),
    ),
  );

  it.live("stores one revision when the same publish races", () =>
    withRelay("enabled", ({ call }) =>
      Effect.gen(function* () {
        const revision = envelope("demo-pack", demoFiles());
        const results = yield* Effect.all(
          Array.from({ length: 4 }, () => call("POST", publishPath, { body: { revision } })),
          { concurrency: "unbounded" },
        );
        const decoded = results.map((result) => expectOk(ConnectRegistryPublishResponse, result));
        expect(decoded.filter((result) => result.created)).toHaveLength(1);
        const listed = expectOk(
          ConnectRegistryListRevisionsResponse,
          yield* call("GET", publishPath),
        );
        expect(listed.revisions).toHaveLength(1);
      }),
    ),
  );

  it.live("pull serves stored bytes while the publishing environment is offline", () =>
    withRelay("enabled", ({ call }) =>
      Effect.gen(function* () {
        // No environment connector exists in this relay: pull can only read what publish stored.
        const revision = envelope("demo-pack", [
          ...demoFiles(),
          { path: "skills/hello/bin.dat", content: new Uint8Array([0, 255, 10, 13, 128]) },
        ]);
        expectOk(
          ConnectRegistryPublishResponse,
          yield* call("POST", publishPath, {
            body: { revision, sourceEnvironmentId: "env-offline" },
          }),
        );
        const pulled = expectOk(
          ConnectRegistryPullResponse,
          yield* call("GET", `${publishPath}/${revision.revisionId}`, { account: "user-a" }),
        );
        const sortedFiles = revision.files.toSorted((left, right) =>
          left.file.path < right.file.path ? -1 : 1,
        );
        expect(pulled.revision).toEqual({ ...revision, files: sortedFiles });
        expect(pulled.summary.sourceEnvironmentId).toBe("env-offline");
        expect(verifyPortableRevision(pulled.revision.packageId, pulled.revision)._tag).toBe(
          "Success",
        );
      }),
    ),
  );

  it.live("pull returns a whole revision or none when a removal commits mid-read", () =>
    withRelay("enabled", ({ call, db }) =>
      Effect.gen(function* () {
        const revision = envelope("demo-pack", demoFiles());
        expectOk(
          ConnectRegistryPublishResponse,
          yield* call("POST", publishPath, { body: { revision } }),
        );
        const reached = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const registry = yield* registryOver(pauseAfterFirstSelect(db!, reached, release));
        const pull = yield* Effect.forkChild(
          registry
            .pull({
              userId: "user-a",
              packageId: revision.packageId as never,
              revisionId: revision.revisionId as never,
            })
            .pipe(Effect.result),
        );
        yield* Deferred.await(reached);
        expect(
          expectOk(
            ConnectRegistryRemoveResponse,
            yield* call("DELETE", `${publishPath}/${revision.revisionId}`),
          ),
        ).toEqual({ removed: true });
        yield* Deferred.succeed(release, undefined);
        const result = yield* Fiber.join(pull);
        if (result._tag === "Success") {
          expect(result.success.revision.files).toHaveLength(revision.files.length);
          expect(result.success.summary.fileCount).toBe(revision.files.length);
        } else {
          expect(result.failure).toBeInstanceOf(ConnectRegistryNotFoundError);
        }
      }),
    ),
  );

  it.live("rejects every unverifiable revision before writing", () =>
    withRelay("enabled", ({ call }) =>
      Effect.gen(function* () {
        const valid = envelope("demo-pack", demoFiles());
        const withComponents = (
          components: ReadonlyArray<Record<string, unknown>>,
          file: FixtureFile = { path: "skills/hello/SKILL.md", content: "# Hello\n" },
        ) =>
          envelope("demo-pack", [
            { path: "t3-package.json", content: manifestFor("demo-pack", "1", { components }) },
            file,
          ]);
        const tamper = (index: number, change: Record<string, unknown>) => ({
          ...valid,
          files: valid.files.map((entry, at) =>
            at === index ? { ...entry, file: { ...entry.file, ...change } } : entry,
          ),
        });
        const cases: ReadonlyArray<{
          readonly reason: string;
          readonly revision: unknown;
          readonly path?: string;
        }> = [
          { reason: "identity_mismatch", revision: envelope("other-pack", demoFiles()) },
          {
            reason: "duplicate_path",
            revision: { ...valid, files: [...valid.files, valid.files[1]] },
            path: "skills/hello/SKILL.md",
          },
          {
            reason: "path_collision",
            revision: envelope("demo-pack", [
              ...demoFiles(),
              { path: "skills/hello/skill.md", content: "x" },
            ]),
            path: "skills/hello/skill.md",
          },
          {
            reason: "path_collision",
            revision: envelope("demo-pack", [
              ...demoFiles(),
              { path: "skills/hello/run.sh/x", content: "x" },
            ]),
            path: "skills/hello/run.sh/x",
          },
          {
            reason: "size_mismatch",
            revision: tamper(1, { size: 99 }),
            path: "skills/hello/SKILL.md",
          },
          {
            reason: "digest_mismatch",
            revision: tamper(1, { sha256: sha("other") }),
            path: "skills/hello/SKILL.md",
          },
          { reason: "revision_id_mismatch", revision: { ...valid, revisionId: sha("nope") } },
          { reason: "manifest_missing", revision: envelope("demo-pack", demoFiles().slice(1)) },
          {
            reason: "manifest_invalid",
            revision: envelope("demo-pack", [
              { path: "t3-package.json", content: "{" },
              ...demoFiles().slice(1),
            ]),
            path: "t3-package.json",
          },
          {
            reason: "manifest_invalid",
            revision: envelope("demo-pack", [
              { path: "t3-package.json", content: manifestFor("demo-pack", "1", { secret: "x" }) },
              ...demoFiles().slice(1),
            ]),
            path: "t3-package.json",
          },
          {
            reason: "manifest_package_mismatch",
            revision: envelope("demo-pack", [
              { path: "t3-package.json", content: manifestFor("other-pack", "1") },
              ...demoFiles().slice(1),
            ]),
          },
          {
            reason: "manifest_component_missing",
            revision: envelope("demo-pack", [demoFiles()[0]!, { path: "README.md", content: "x" }]),
            path: "skills/hello",
          },
          // Directory spellings and depth the local library refuses to load.
          {
            reason: "path_collision",
            revision: envelope("demo-pack", [
              ...demoFiles(),
              { path: "Docs/a.md", content: "a" },
              { path: "docs/b.md", content: "b" },
            ]),
            path: "docs/b.md",
          },
          {
            reason: "path_too_deep",
            revision: envelope("demo-pack", [
              ...demoFiles(),
              { path: `${"a/".repeat(33)}x.md`, content: "x" },
            ]),
            path: `${"a/".repeat(33)}x.md`,
          },
          // Credential-like names no transport carries, whatever the local scan kept.
          ...[".env", "skills/hello/.ssh/config", "skills/hello/Credentials.json", ".git/HEAD"].map(
            (path) => ({
              reason: "credential_name",
              revision: envelope("demo-pack", [...demoFiles(), { path, content: "x" }]),
              path,
            }),
          ),
          // Manifest semantics the local library checks before it stores a revision.
          {
            reason: "manifest_skill_file_missing",
            revision: withComponents([{ id: "hello", kind: "skill", path: "skills/hello" }], {
              path: "skills/hello/README.md",
              content: "x",
            }),
            path: "skills/hello",
          },
          {
            reason: "manifest_unknown_dependency",
            revision: withComponents([
              { id: "hello", kind: "skill", path: "skills/hello", dependsOn: ["absent"] },
            ]),
            path: "skills/hello",
          },
          {
            reason: "manifest_duplicate_component",
            revision: withComponents([
              { id: "hello", kind: "skill", path: "skills/hello" },
              { id: "hello", kind: "support", path: "skills/hello" },
            ]),
            path: "skills/hello",
          },
        ];
        for (const entry of cases) {
          const error = expectError(
            ConnectRegistryInvalidRevisionError,
            422,
            yield* call("POST", publishPath, { body: { revision: entry.revision } }),
          );
          expect({ reason: error.reason, path: error.path }).toEqual({
            reason: entry.reason,
            path: entry.path,
          });
        }
        // Path namespace and encoding are schema-level: traversal, absolute paths, loose base64.
        for (const revision of [
          tamper(1, { path: "../escape.md" }),
          tamper(1, { path: "/etc/passwd" }),
          {
            ...valid,
            files: valid.files.map((entry, at) =>
              at === 1
                ? { ...entry, contentBase64: entry.contentBase64.replace(/=+$/, "") }
                : entry,
            ),
          },
        ]) {
          expect((yield* call("POST", publishPath, { body: { revision } })).status).toBe(400);
        }
        const listed = expectOk(
          ConnectRegistryListPackagesResponse,
          yield* call("GET", "/v1/registry/packages"),
        );
        expect(listed.packages).toEqual([]);
      }),
    ),
  );

  it.live("bounds revision size, request bodies, account storage and revision count", () =>
    withRelay("enabled", ({ call }) =>
      Effect.gen(function* () {
        const valid = envelope("demo-pack", demoFiles());
        const oversized = {
          ...valid,
          files: [
            ...valid.files,
            {
              file: {
                path: "big.bin",
                size: CONNECT_REGISTRY_LIMITS.revisionDecodedBytes,
                executable: false,
                sha256: sha(""),
              },
              contentBase64: "",
            },
          ],
        };
        expect(
          expectError(
            ConnectRegistryLimitExceededError,
            413,
            yield* call("POST", publishPath, { body: { revision: oversized } }),
          ),
        ).toMatchObject({
          limit: "revision_bytes",
          max: CONNECT_REGISTRY_LIMITS.revisionDecodedBytes,
        });

        const huge = "x".repeat(CONNECT_REGISTRY_LIMITS.requestBodyBytes + 1);
        expect(yield* call("POST", publishPath, { raw: huge })).toMatchObject({
          status: 413,
          json: null,
        });
        expect((yield* call("GET", "/v1/registry/projects?limit=101")).status).toBe(400);
      }),
    ),
  );
});

describe("rich Registry skill pages", () => {
  it.live("keeps explicit statuses in a mixed page and searches a cold 5 MiB manifest", () =>
    withRelay("enabled", ({ call, seed }) =>
      Effect.gen(function* () {
        const packageId = skillsFixture.firstBasePackages.packages[0]!.packageId;
        const manifest = JSON.stringify({
          schemaVersion: 1,
          packageId,
          components: [{ id: "review", kind: "skill", path: "skills/review", name: "Review" }],
        });
        const large = envelope(packageId, [
          {
            path: "t3-package.json",
            content: manifest + " ".repeat(5_242_880 - Buffer.byteLength(manifest)),
          },
          { path: "skills/review/SKILL.md", content: "Review a change." },
        ]);
        const oversized = skillsFixture.oversizedHead.revisionId;
        const publishedAt = skillsFixture.oversizedHead.publishedAt;
        yield* seed(sql`
        INSERT INTO relay_registry_revisions (user_id, package_id, revision_id, file_count, total_bytes, published_at)
        VALUES ('user-a', 'aaa-oversize', ${oversized}, 1, 8388609, ${publishedAt}),
               ('user-a', 'aab-missing', ${oversized}, 1, 1, ${publishedAt})
      `);
        yield* seed(sql`
        INSERT INTO relay_registry_revision_files (user_id, package_id, revision_id, path, size, executable, sha256, content)
        VALUES ('user-a', 'aaa-oversize', ${oversized}, 't3-package.json', 8388609, false, ${sha("x")}, decode('00', 'hex'))
      `);
        const corrupt = envelope("aac-corrupt", [
          { path: "t3-package.json", content: manifestFor("aac-corrupt", "1.0.0") },
          { path: "skills/hello/SKILL.md", content: "Review." },
        ]);
        expectOk(
          ConnectRegistryPublishResponse,
          yield* call("POST", "/v1/registry/packages/aac-corrupt/revisions", {
            body: { revision: corrupt },
          }),
        );
        yield* seed(sql`
        UPDATE relay_registry_revision_files SET content = content || decode('ff', 'hex')
        WHERE user_id = 'user-a' AND package_id = 'aac-corrupt' AND path = 't3-package.json'
      `);
        expectOk(
          ConnectRegistryPublishResponse,
          yield* call("POST", `/v1/registry/packages/${packageId}/revisions`, {
            body: { revision: large },
          }),
        );
        const path = "/v1/registry/packages?includeSkills=true";
        const initial = expectOk(ConnectRegistryListPackagesResponse, yield* call("GET", path));
        expect(initial.packages).toMatchObject([
          {
            packageId: "aaa-oversize",
            head: { revisionId: oversized, summaryStatus: "too-large" },
          },
          {
            packageId: "aab-missing",
            head: { revisionId: oversized, summaryStatus: "manifest-missing" },
          },
          {
            packageId: "aac-corrupt",
            head: { revisionId: corrupt.revisionId, summaryStatus: "manifest-invalid" },
          },
        ]);
        for (const { head } of initial.packages) {
          expect(head).toMatchObject({
            publisher: null,
            skills: [],
            skillsComplete: false,
            skillsNextCursor: null,
          });
        }
        expect(initial.nextCursor).not.toBeNull();
        const final = expectOk(
          ConnectRegistryListPackagesResponse,
          yield* call("GET", `${path}&cursor=${initial.nextCursor}`),
        );
        expect(final).toMatchObject({
          packages: [
            {
              packageId,
              head: {
                revisionId: large.revisionId,
                publisher: null,
                summaryStatus: "ok",
                skills: [{ componentId: "review", name: "Review" }],
                skillsComplete: true,
                skillsNextCursor: null,
              },
            },
          ],
          nextCursor: null,
        });
      }),
    ),
  );

  it.live("reports too-large when a cold manifest and its paths exceed 8 MiB together", () =>
    withRelay("enabled", ({ call }) =>
      Effect.gen(function* () {
        const text = manifestFor("demo-pack", "v");
        const revision = envelope("demo-pack", [
          {
            path: "t3-package.json",
            content: text + " ".repeat(8 * 1024 * 1024 - Buffer.byteLength(text) - 1),
          },
          { path: "skills/hello/SKILL.md", content: "x" },
        ]);
        expectOk(
          ConnectRegistryPublishResponse,
          yield* call("POST", publishPath, { body: { revision } }),
        );
        const response = expectOk(
          ConnectRegistryListPackagesResponse,
          yield* call("GET", "/v1/registry/packages?includeSkills=true"),
        );
        expect(response).toMatchObject({
          packages: [{ head: { summaryStatus: "too-large", skills: [], skillsNextCursor: null } }],
          nextCursor: null,
        });
      }),
    ),
  );

  it.live("charges UTF-8 paths to the SQL budget and rejects a path table over its row limit", () =>
    withRelay("enabled", ({ call, seed }) =>
      Effect.gen(function* () {
        const earlier = "aaa";
        const later = "bbb";
        for (const packageId of [earlier, later]) {
          const text = manifestFor(packageId, "v");
          const revision = envelope(packageId, [
            {
              path: "t3-package.json",
              content: text + " ".repeat(2 * 1024 * 1024 - Buffer.byteLength(text) - 1),
            },
            { path: "skills/hello/SKILL.md", content: "Review." },
          ]);
          expectOk(
            ConnectRegistryPublishResponse,
            yield* call("POST", `/v1/registry/packages/${packageId}/revisions`, {
              body: { revision },
            }),
          );
        }
        const path = "/v1/registry/packages?includeSkills=true";
        const first = expectOk(ConnectRegistryListPackagesResponse, yield* call("GET", path));
        expect(first.packages).toMatchObject([
          { packageId: earlier, head: { summaryStatus: "ok" } },
        ]);
        expect(first.nextCursor).not.toBeNull();
        const next = `${path}&cursor=${first.nextCursor}`;
        expect(
          expectOk(ConnectRegistryListPackagesResponse, yield* call("GET", next)),
        ).toMatchObject({
          packages: [{ packageId: later, head: { summaryStatus: "ok" } }],
          nextCursor: null,
        });
        const text = manifestFor(earlier, "second");
        const second = envelope(earlier, [
          {
            path: "t3-package.json",
            content: text + " ".repeat(2 * 1024 * 1024 - Buffer.byteLength(text) - 1),
          },
          { path: "skills/hello/SKILL.md", content: "Review." },
        ]);
        const historyPath = `/v1/registry/packages/${earlier}/revisions`;
        expectOk(
          ConnectRegistryPublishResponse,
          yield* call("POST", historyPath, { body: { revision: second } }),
        );
        const historyUrl = `${historyPath}?includeSkills=true`;
        const history = expectOk(
          ConnectRegistryListRevisionsResponse,
          yield* call("GET", historyUrl),
        );
        expect(history.revisions).toHaveLength(1);
        expect(history.nextCursor).not.toBeNull();
        expect(
          expectOk(
            ConnectRegistryListRevisionsResponse,
            yield* call("GET", `${historyUrl}&cursor=${history.nextCursor}`),
          ),
        ).toMatchObject({ revisions: [{ summaryStatus: "ok" }], nextCursor: null });

        const widePath = "字".repeat(342);
        yield* seed(sql`
          UPDATE relay_registry_revision_files SET path = ${widePath}
          WHERE user_id = 'user-a' AND package_id = ${later} AND path = 'skills/hello/SKILL.md'
        `);
        expect(
          expectOk(ConnectRegistryListPackagesResponse, yield* call("GET", next)),
        ).toMatchObject({ packages: [{ head: { summaryStatus: "manifest-invalid" } }] });
        yield* seed(sql`
          UPDATE relay_registry_revision_files SET path = 'skills/hello/SKILL.md'
          WHERE user_id = 'user-a' AND package_id = ${later} AND path = ${widePath}
        `);
        yield* seed(sql`
        INSERT INTO relay_registry_revision_files (user_id, package_id, revision_id, path, size, executable, sha256, content)
        SELECT revisions.user_id, revisions.package_id, revisions.revision_id, 'extra-' || n::text, 0, false,
               ${sha("")}, decode('', 'hex')
        FROM relay_registry_revisions AS revisions CROSS JOIN generate_series(1, 2048) AS n
        WHERE revisions.user_id = 'user-a' AND revisions.package_id = ${later}
      `);
        expect(
          expectOk(ConnectRegistryListPackagesResponse, yield* call("GET", next)),
        ).toMatchObject({
          packages: [{ packageId: later, head: { summaryStatus: "manifest-invalid", skills: [] } }],
          nextCursor: null,
        });
      }),
    ),
  );

  it.live(
    "loads the final exact head skill within the response budget and continues history separately",
    () =>
      withRelay("enabled", ({ call, seed }) =>
        Effect.gen(function* () {
          const escaped = "\u0001".repeat(252) + '語"\\語';
          const packageId = "demo-pack";
          const components = Array.from({ length: 1024 }, (_, index) => {
            const id = `s${String(index).padStart(4, "0")}`;
            return {
              id,
              kind: "skill",
              path: `skills/${id}`,
              name: index === 1023 ? "Find this final skill" : escaped,
              description: escaped,
            };
          });
          const latest = envelope(packageId, [
            {
              path: "t3-package.json",
              content: manifestFor(packageId, escaped, { name: escaped, components }),
            },
            ...components.map(({ path }) => ({ path: `${path}/SKILL.md`, content: "Review." })),
          ]);
          const older = envelope(packageId, demoFiles());
          for (const revision of [older, latest]) {
            expectOk(
              ConnectRegistryPublishResponse,
              yield* call("POST", publishPath, { body: { revision } }),
            );
          }
          const publishedAt = skillsFixture.richPackagesPersonal.packages[0]!.head.publishedAt;
          yield* seed(sql`
        UPDATE relay_registry_revisions SET published_at = CASE WHEN revision_id = ${latest.revisionId}
          THEN ${publishedAt} ELSE '2026-11-29T12:00:00.000Z' END
        WHERE user_id = 'user-a' AND package_id = ${packageId}
      `);
          expect((yield* call("GET", "/v1/registry/packages")).json).toEqual({
            packages: [{ packageId, revisionCount: 2, latestPublishedAt: publishedAt }],
            nextCursor: null,
          });
          const legacy = expectOk(
            ConnectRegistryListRevisionsResponse,
            yield* call("GET", `${publishPath}?limit=1`),
          );
          expect(legacy.nextCursor).toBe(`${publishedAt}|${latest.revisionId}`);
          expect(legacy.revisions[0]).not.toHaveProperty("summaryStatus");
          expect(legacy.revisions[0]).not.toHaveProperty("skills");

          const response = yield* call("GET", "/v1/registry/packages?includeSkills=true");
          expect(Buffer.byteLength(JSON.stringify(response.json))).toBeLessThanOrEqual(512 * 1024);
          const { packages } = expectOk(ConnectRegistryListPackagesResponse, response);
          const head = packages[0]?.head;
          if (!head) return yield* Effect.die("Expected exact head metadata");
          expect(head).toMatchObject({
            revisionId: latest.revisionId,
            publishedAt,
            summaryStatus: "ok",
            publisher: null,
            skillsComplete: false,
          });
          const exact = `${publishPath}?includeSkills=true&revisionId=${latest.revisionId}`;
          const history = `${publishPath}?includeSkills=true&limit=1`;
          const firstHistory = expectOk(
            ConnectRegistryListRevisionsResponse,
            yield* call("GET", history),
          );
          expect(firstHistory.nextCursor).not.toBeNull();
          for (const token of [
            legacy.nextCursor!,
            firstHistory.nextCursor!,
            "bad+cursor",
            ` ${head.skillsNextCursor} `,
          ]) {
            const invalid = yield* call("GET", `${exact}&cursor=${encodeURIComponent(token)}`);
            expect(invalid.status).toBe(400);
            expectError(ConnectRegistrySkillQueryError, 400, invalid);
          }
          expect(
            expectError(
              ConnectRegistrySkillQueryError,
              400,
              yield* call("GET", `${publishPath}?revisionId=${latest.revisionId}`),
            ),
          ).toMatchObject(skillsFixture.filterNeedsFlag);

          let cursor = head.skillsNextCursor;
          expect(cursor).not.toBeNull();
          const seen = head.skills.map(({ componentId }) => componentId);
          for (let step = 0; step < 20 && cursor !== null; step++) {
            const response = yield* call("GET", `${exact}&cursor=${cursor}`);
            expect(Buffer.byteLength(JSON.stringify(response.json))).toBeLessThanOrEqual(
              512 * 1024,
            );
            const page = expectOk(ConnectRegistryListRevisionsResponse, response);
            expect(page.revisions).toHaveLength(1);
            const chunk = page.revisions[0]!;
            expect(chunk).toMatchObject({ revisionId: latest.revisionId, summaryStatus: "ok" });
            expect(chunk).not.toHaveProperty("publisher");
            expect(chunk.skills?.length).toBeGreaterThan(0);
            seen.push(...(chunk.skills ?? []).map(({ componentId }) => componentId));
            cursor = page.nextCursor;
            expect(chunk.skillsComplete).toBe(cursor === null);
            if (cursor === null) expect(chunk.skills?.at(-1)?.name).toBe("Find this final skill");
          }
          expect(cursor).toBeNull();
          expect(seen).toEqual(components.map(({ id }) => id));

          const laterPackage = "z";
          const laterPath = `/v1/registry/packages/${laterPackage}/revisions`;
          const later = envelope(laterPackage, [
            {
              path: "t3-package.json",
              content: manifestFor(laterPackage, "v", {
                components: [
                  {
                    id: "first",
                    path: "skills/first",
                    kind: "skill",
                    name: escaped,
                    description: escaped,
                  },
                ],
              }),
            },
            { path: "skills/first/SKILL.md", content: "Review." },
          ]);
          expectOk(
            ConnectRegistryPublishResponse,
            yield* call("POST", laterPath, { body: { revision: later } }),
          );
          const mixed = expectOk(
            ConnectRegistryListPackagesResponse,
            yield* call("GET", "/v1/registry/packages?includeSkills=true"),
          );
          const header = mixed.packages.find(({ packageId }) => packageId === laterPackage)?.head;
          expect(header).toMatchObject({
            revisionId: later.revisionId,
            summaryStatus: "ok",
            skills: [],
            skillsComplete: false,
          });
          expect(header?.skillsNextCursor).toEqual(expect.any(String));
          expect(
            expectOk(
              ConnectRegistryListRevisionsResponse,
              yield* call(
                "GET",
                `${laterPath}?includeSkills=true&revisionId=${later.revisionId}&cursor=${header?.skillsNextCursor}`,
              ),
            ),
          ).toMatchObject({
            revisions: [{ skills: [{ componentId: "first" }], skillsComplete: true }],
            nextCursor: null,
          });
          expectError(
            ConnectRegistrySkillQueryError,
            400,
            yield* call(
              "GET",
              `${laterPath}?includeSkills=true&revisionId=${later.revisionId}&cursor=${head.skillsNextCursor}`,
            ),
          );
          expect((yield* call("DELETE", `${publishPath}/${latest.revisionId}`)).status).toBe(200);
          expect(
            expectError(
              ConnectRegistryNotFoundError,
              404,
              yield* call("GET", `${exact}&cursor=${head.skillsNextCursor}`),
            ),
          ).toMatchObject(skillsFixture.exactGone);
          expect(
            expectOk(
              ConnectRegistryListRevisionsResponse,
              yield* call("GET", `${history}&cursor=${firstHistory.nextCursor}`),
            ),
          ).toMatchObject({
            revisions: [{ revisionId: older.revisionId, skillsComplete: true }],
            nextCursor: null,
          });
        }),
      ),
  );
});

describe("account quotas", () => {
  const seedRevisions = (userId: string, count: number, bytesEach: number) => sql`
    insert into relay_registry_revisions
      (user_id, package_id, revision_id, file_count, total_bytes, published_at)
    select ${userId}, 'seed-pack', 'sha256:' || lpad(g::text, 64, '0'), 1, ${bytesEach}, '2026-01-01T00:00:00.000Z'
    from generate_series(1, ${count}) as g`;

  it.live("refuses a revision past the account's revision count, per account", () =>
    withRelay("enabled", ({ call, seed }) =>
      Effect.gen(function* () {
        yield* seed(seedRevisions("user-a", CONNECT_REGISTRY_LIMITS.accountRevisions, 1));
        const revision = envelope("demo-pack", demoFiles());
        expect(
          expectError(
            ConnectRegistryLimitExceededError,
            413,
            yield* call("POST", publishPath, { body: { revision } }),
          ),
        ).toMatchObject({ limit: "account_revisions" });
        expectOk(
          ConnectRegistryPublishResponse,
          yield* call("POST", publishPath, { account: "user-b", body: { revision } }),
        );
      }),
    ),
  );

  it.live("refuses a revision past the account's stored bytes", () =>
    withRelay("enabled", ({ call, seed }) =>
      Effect.gen(function* () {
        yield* seed(seedRevisions("user-a", 1, CONNECT_REGISTRY_LIMITS.accountStoredBytes - 10));
        const revision = envelope("demo-pack", demoFiles());
        expect(
          expectError(
            ConnectRegistryLimitExceededError,
            413,
            yield* call("POST", publishPath, { body: { revision } }),
          ),
        ).toMatchObject({
          limit: "account_bytes",
          max: CONNECT_REGISTRY_LIMITS.accountStoredBytes,
        });
      }),
    ),
  );

  it.live("refuses projects and placements past their limits", () =>
    withRelay("enabled", ({ call, seed }) =>
      Effect.gen(function* () {
        expectOk(
          ConnectRegistryRegisterProjectResponse,
          yield* call("POST", "/v1/registry/projects", { body: project("demo") }),
        );
        yield* seed(sql`
          insert into relay_registry_placements
            (user_id, project_id, environment_id, local_project_id, kind, revision, linked_at, updated_at)
          select 'user-a', 'demo', 'env-' || g, 'local', 'checkout', 1, 't', 't'
          from generate_series(1, ${CONNECT_REGISTRY_LIMITS.projectPlacements}) as g`);
        expect(
          expectError(
            ConnectRegistryLimitExceededError,
            413,
            yield* call("POST", "/v1/registry/projects/demo/placements/env-new/local", {
              body: { expectedRevision: 0, kind: "checkout", observation: null },
            }),
          ),
        ).toMatchObject({ limit: "project_placements" });

        yield* seed(sql`
          insert into relay_registry_projects
            (user_id, project_id, name, desired_selection, revision, created_at, updated_at)
          select 'user-a', 'seed-' || g, 'Seed', '[]'::jsonb, 1, 't', 't'
          from generate_series(1, ${CONNECT_REGISTRY_LIMITS.accountProjects - 1}) as g`);
        expect(
          expectError(
            ConnectRegistryLimitExceededError,
            413,
            yield* call("POST", "/v1/registry/projects", { body: project("one-too-many") }),
          ),
        ).toMatchObject({ limit: "account_projects" });
      }),
    ),
  );
});

describe("account isolation", () => {
  it.live.each(["enabled", "self-hosted"] as const)(
    "never shows or changes another account's records on a %s relay",
    (kind) =>
      withRelay(kind, ({ call }) =>
        Effect.gen(function* () {
          const revision = envelope("demo-pack", demoFiles());
          expectOk(
            ConnectRegistryPublishResponse,
            yield* call("POST", publishPath, { body: { revision } }),
          );
          expectOk(
            ConnectRegistryRegisterProjectResponse,
            yield* call("POST", "/v1/registry/projects", { body: project("demo") }),
          );

          const owner = kind === "enabled" ? "user-a" : alice.userId;
          const b = { account: "user-b", headers: { "x-owner-id": owner } };
          expect(
            expectOk(
              ConnectRegistryListPackagesResponse,
              yield* call("GET", "/v1/registry/packages", b),
            ).packages,
          ).toEqual([]);
          expect(
            expectOk(
              ConnectRegistryListProjectsResponse,
              yield* call("GET", "/v1/registry/projects", b),
            ).projects,
          ).toEqual([]);
          expect((yield* call("GET", `${publishPath}/${revision.revisionId}`, b)).status).toBe(404);
          expect((yield* call("GET", `${projectPath}?userId=${owner}`, b)).status).toBe(404);
          expect(
            (yield* call("POST", "/v1/registry/projects/demo", {
              ...b,
              body: { expectedRevision: 1, name: "Taken" },
            })).status,
          ).toBe(404);
          expect(
            expectOk(
              ConnectRegistryRemoveResponse,
              yield* call("DELETE", `${publishPath}/${revision.revisionId}`, b),
            ),
          ).toEqual({ removed: false });
          expect(
            expectOk(
              ConnectRegistryRemoveResponse,
              yield* call("DELETE", "/v1/registry/projects/demo?expectedRevision=1", b),
            ),
          ).toEqual({ removed: false });

          // The same IDs are independent records in another account.
          expect(
            expectOk(
              ConnectRegistryPublishResponse,
              yield* call("POST", publishPath, { ...b, body: { revision } }),
            ).created,
          ).toBe(true);
          expect(
            expectOk(
              ConnectRegistryRegisterProjectResponse,
              yield* call("POST", "/v1/registry/projects", {
                ...b,
                body: project("demo", { name: "B" }),
              }),
            ).created,
          ).toBe(true);
          expect(
            expectOk(
              ConnectRegistryProjectResponse,
              yield* call("GET", "/v1/registry/projects/demo"),
            ).project.name,
          ).toBe("Demo");
          const ownerBearer = { account: kind === "enabled" ? "user-a" : "renewed-user-a" };
          expect(
            (yield* call("GET", `${publishPath}/${revision.revisionId}`, ownerBearer)).status,
          ).toBe(200);
        }),
      ),
  );
});

describe("Library spaces", () => {
  it.live(
    "isolates explicit team namespaces across IDs, selections, cursors and a revoked retry",
    () =>
      withRelay("self-hosted", ({ call, handle, db }) =>
        Effect.gen(function* () {
          if (!db) return yield* Effect.die("Expected a self-hosted registry database");
          const bobId = localAccounts.get("user-b")!.userId;
          const [first] = yield* db.$client<{ id: string }>`
          SELECT id FROM ws_connect_teams WHERE legacy_default
        `;
          yield* db.$client`
          INSERT INTO ws_connect_teams (id, name) VALUES (${otherTeamId}, 'Other team')
        `;
          yield* db.$client`
          INSERT INTO ws_connect_team_members (team_id, user_id, role)
          VALUES (${otherTeamId}, ${bobId}, 'member'),
                 (${otherTeamId}, ${localAccounts.get("admin")!.userId}, 'admin')
        `;
          yield* db.$client`
          DELETE FROM ws_connect_team_members WHERE team_id = ${first!.id} AND user_id = ${bobId}
        `;
          const legacy = forTeam(first!.id);
          const other = forTeam(otherTeamId);
          const bob = forTeam(otherTeamId.toUpperCase(), "user-b");
          const revision = envelope("demo-pack", demoFiles());
          const selection = [{ packageId: revision.packageId, revisionId: revision.revisionId }];
          const revisionPath = `${publishPath}/${revision.revisionId}`;
          const placementPath = `${projectPath}/placements/env/local`;
          expect((yield* call("POST", publishPath, { ...legacy, body: { revision } })).status).toBe(
            200,
          );
          expect((yield* call("GET", revisionPath, teamAdmin)).status).toBe(200);
          const otherRevision = envelope("demo-pack", demoFiles("1.0.1"));
          expect(
            (yield* call("POST", publishPath, {
              ...legacy,
              body: { revision: otherRevision },
            })).status,
          ).toBe(200);
          const { nextCursor } = expectOk(
            ConnectRegistryListRevisionsResponse,
            yield* call("GET", `${publishPath}?limit=1`, legacy),
          );
          expect(nextCursor).not.toBeNull();
          const stalePage = `${publishPath}?cursor=${encodeURIComponent(nextCursor!)}`;
          expect(
            expectOk(ConnectRegistryListRevisionsResponse, yield* call("GET", stalePage, other)),
          ).toEqual({ revisions: [], nextCursor: null });
          const richHistory = `${publishPath}?includeSkills=true&limit=1`;
          const legacyRich = expectOk(
            ConnectRegistryListRevisionsResponse,
            yield* call("GET", richHistory, legacy),
          );
          expect(legacyRich.nextCursor).not.toBeNull();
          expect(
            expectError(
              ConnectRegistrySkillQueryError,
              400,
              yield* call("GET", `${richHistory}&cursor=${legacyRich.nextCursor}`, other),
            ),
          ).toMatchObject(skillsFixture.cursorError);

          const registration = project("demo", { desiredSelection: selection });
          const placement = { expectedRevision: 0, kind: "checkout", observation: null };
          expect(
            (yield* call("POST", "/v1/registry/projects", { ...legacy, body: registration }))
              .status,
          ).toBe(200);
          expect((yield* call("POST", placementPath, { ...legacy, body: placement })).status).toBe(
            200,
          );
          expect((yield* call("GET", revisionPath, other)).status).toBe(404);
          expect((yield* call("GET", projectPath, other)).status).toBe(404);
          expect(
            (yield* call("POST", projectPath, { ...other, body: { expectedRevision: 1 } })).status,
          ).toBe(404);
          expect((yield* call("POST", placementPath, { ...other, body: placement })).status).toBe(
            404,
          );
          for (const path of [revisionPath, placementPath, `${projectPath}?expectedRevision=1`]) {
            expect(yield* call("DELETE", path, other)).toMatchObject({
              status: 200,
              json: { removed: false },
            });
          }
          expect(
            (yield* call("POST", "/v1/registry/projects", { ...other, body: registration })).status,
          ).toBe(404);
          expect((yield* call("GET", projectPath, legacy)).json).toMatchObject({
            project: { placements: [{ environmentId: "env" }] },
          });

          const flags = expectOk(
            ConnectRegistryCapabilities,
            yield* call("GET", "/v1/registry", bob),
          );
          expect(flags).toHaveProperty("teamScopes", true);
          expect(flags).not.toHaveProperty("teamLibrary");
          expect(
            (yield* call("GET", "/v1/registry", { account: "user-b", headers: teamHeaders }))
              .status,
          ).toBe(403);
          for (const scope of [first!.id, alice.userId]) {
            expect(yield* call("GET", revisionPath, forTeam(scope, "user-b"))).toMatchObject({
              status: 403,
              json: { code: "registry_space_forbidden" },
            });
          }
          const body = { revision, sourceEnvironmentId: "other-environment" };
          const request = { ...bob, body };
          expect((yield* call("POST", publishPath, request)).status).toBe(200);
          expect(
            (yield* call("POST", publishPath, { ...bob, body: { revision: otherRevision } }))
              .status,
          ).toBe(200);
          expect((yield* call("POST", publishPath, { body: { revision } })).status).toBe(200);
          for (const [scope, publisher] of [
            [{}, alice.userId],
            [legacy, localAccounts.get("admin")!.userId],
            [bob, bobId],
          ] as const) {
            const page = yield* call("GET", "/v1/registry/packages?includeSkills=true", scope);
            expect(page.cacheControl).toBe("no-store");
            expect(
              expectOk(ConnectRegistryListPackagesResponse, page).packages[0]?.head,
            ).toMatchObject({ publisher: { userId: publisher }, summaryStatus: "ok" });
          }
          const bobPage = expectOk(
            ConnectRegistryListRevisionsResponse,
            yield* call("GET", richHistory, bob),
          );
          expect(bobPage.nextCursor).not.toBeNull();
          expect((yield* call("GET", revisionPath, other)).json).toMatchObject({
            summary: { sourceEnvironmentId: "other-environment" },
          });
          expect((yield* call("GET", revisionPath, legacy)).json).toMatchObject({
            summary: { sourceEnvironmentId: null },
          });

          let pulled = false;
          const denied = yield* Effect.promise(() =>
            handle(
              new Request(`https://relay.example.test${placementPath}`, {
                method: "POST",
                headers: {
                  ...bob.headers,
                  authorization: `Bearer ${fixtureBearer(bob.account)}`,
                  "content-type": "application/json",
                },
                body: new ReadableStream<Uint8Array>(
                  {
                    pull(controller) {
                      pulled = true;
                      controller.close();
                    },
                  },
                  { highWaterMark: 0 },
                ),
                duplex: "half",
              } as RequestInit),
            ),
          );
          expect([denied.status, pulled]).toEqual([403, false]);
          expect(
            (yield* call("DELETE", `/v1/ws-connect/teams/${otherTeamId}/members/${bobId}`, other))
              .status,
          ).toBe(204);
          expect((yield* call("POST", publishPath, request)).status).toBe(403);
          expect(yield* call("GET", `${richHistory}&cursor=bad%2Bcursor`, bob)).toMatchObject({
            status: 403,
            json: skillsFixture.scopedForbidden,
          });
          expect((yield* call("GET", stalePage, bob)).status).toBe(403);
          expect(
            yield* call("GET", `${richHistory}&cursor=${bobPage.nextCursor}`, bob),
          ).toMatchObject({ status: 403, json: skillsFixture.scopedForbidden });
          expect((yield* call("GET", "/v1/registry", { account: "user-b" })).status).toBe(200);
        }),
      ),
  );

  it.effect("records a team administrator's project write once through the legacy route", () =>
    Effect.gen(function* () {
      const { call, db } = yield* makeRelay("self-hosted");
      if (!db) return yield* Effect.die("Expected a self-hosted registry database");
      const body = project("audit-demo", { name: "Audit demo" });
      const register = call("POST", "/v1/registry/projects", { ...teamAdmin, body });
      expect(expectOk(ConnectRegistryRegisterProjectResponse, yield* register).created).toBe(true);
      expect(expectOk(ConnectRegistryRegisterProjectResponse, yield* register).created).toBe(false);
      expect(
        yield* db.$client`
          SELECT event.actor_name, event.target_id, event.details
          FROM ws_connect_audit_events event
          JOIN ws_connect_teams team ON team.id = event.team_id
          WHERE team.legacy_default AND event.action = 'library.project_create'
        `,
      ).toEqual([
        {
          actor_name: `fixture-${localAccounts.get("admin")?.userId}`,
          target_id: "audit-demo",
          details: { before: null, after: { name: "Audit demo", revision: 1 } },
        },
      ]);
    }),
  );

  it.effect(
    "serves migrated Team Library records and continues the old revision clock through v1",
    () =>
      Effect.gen(function* () {
        const db = yield* RelayDb.RelayDb;
        yield* migrateBeforeTeams;
        yield* seedLocalAccounts(db);
        const registry = yield* registryOver(db);
        const revision = envelope("demo-pack", demoFiles());
        const legacy = { userId: "ws-connect:team" };
        const { packageId, revisionId } = revision;
        const historical = {
          packageId,
          revisionId,
          version: "1.0.0",
          name: null,
          fileCount: revision.files.length,
          totalBytes: revision.files.reduce((sum, entry) => sum + entry.file.size, 0),
          sourceEnvironmentId: null,
          publishedAt: "2026-11-20T10:00:00.000Z",
        };
        yield* db.$client`
          INSERT INTO relay_registry_revisions
            (user_id, package_id, revision_id, version, file_count, total_bytes, published_at)
          VALUES (${legacy.userId}, ${packageId}, ${revisionId}, ${historical.version},
                  ${historical.fileCount}, ${historical.totalBytes}, ${historical.publishedAt})
        `;
        yield* Effect.forEach(
          revision.files,
          ({ file, contentBase64 }) =>
            db.$client`
            INSERT INTO relay_registry_revision_files
              (user_id, package_id, revision_id, path, size, executable, sha256, content)
            VALUES (${legacy.userId}, ${packageId}, ${revisionId}, ${file.path}, ${file.size},
                    ${file.executable}, ${file.sha256}, ${Buffer.from(contentBase64, "base64")})
          `,
          { discard: true },
        );
        const pin = [{ packageId, revisionId }];
        const registration = yield* decodeRegistration(project("demo", { desiredSelection: pin }));
        const placement = yield* decodePlacement({
          expectedRevision: 0,
          kind: "checkout",
          observation: { ...observation("applied"), appliedSelection: pin },
        });
        const projectKey = { ...legacy, projectId: registration.projectId };
        yield* registry.registerProject({
          ...legacy,
          request: registration,
          requirePublishedSelection: true,
        });
        const linked = yield* registry.putPlacement({
          ...projectKey,
          environmentId: "env",
          localProjectId: "local",
          request: placement,
          requirePublishedSelection: true,
        });
        const revisionPath = `${publishPath}/${revisionId}`;
        const before = [
          ["/v1/registry/packages", yield* registry.listPackages(legacy)],
          [publishPath, { revisions: [historical], nextCursor: null }],
          [
            revisionPath,
            {
              summary: historical,
              revision: {
                ...revision,
                files: expect.arrayContaining(revision.files),
              },
            },
          ],
          ["/v1/registry/projects", yield* registry.listProjects(legacy)],
          [projectPath, { project: yield* registry.getProject(projectKey) }],
        ] as const;

        yield* Database.migrate;

        const { call } = yield* makeRelay("self-hosted", { upgradedDb: db });
        for (const [path, json] of before) {
          expect(yield* call("GET", path, { headers: teamHeaders }), path).toEqual({
            status: 200,
            json,
            cacheControl: "no-store",
          });
        }
        expect(yield* call("GET", revisionPath)).toMatchObject({ status: 404 });
        expect(
          expectOk(
            ConnectRegistryPublishResponse,
            yield* call("POST", publishPath, {
              headers: teamHeaders,
              body: { revision },
            }),
          ),
        ).toEqual({ revision: historical, created: false });
        expect(
          expectOk(
            ConnectRegistryRegisterProjectResponse,
            yield* call("POST", "/v1/registry/projects", {
              ...teamAdmin,
              body: registration,
            }),
          ),
        ).toEqual({ project: before[4][1].project, created: false });
        expect(yield* call("DELETE", revisionPath, teamAdmin)).toMatchObject({
          status: 409,
          json: { code: "registry_conflict", reason: "revision_referenced" },
        });
        const updated = expectOk(
          ConnectRegistryProjectResponse,
          yield* call("POST", projectPath, {
            ...teamAdmin,
            body: { expectedRevision: 1, name: "Renamed" },
          }),
        ).project;
        expect(updated.revision).toBe(linked.placement.revision + 1);
        const placementPath = `${projectPath}/placements/env/local`;
        const relinked = expectOk(
          ConnectRegistryPutPlacementResponse,
          yield* call("POST", placementPath, {
            ...teamAdmin,
            body: { ...placement, expectedRevision: linked.placement.revision },
          }),
        );
        expect(relinked.placement.revision).toBe(updated.revision + 1);
        for (const path of [
          placementPath,
          `${projectPath}?expectedRevision=${updated.revision}`,
          revisionPath,
        ]) {
          expect(yield* call("DELETE", path, teamAdmin)).toMatchObject({
            status: 200,
            json: { removed: true },
          });
        }

        yield* db.$client`DELETE FROM ws_connect_team_members WHERE user_id = ${alice.userId}`;
        expect(yield* call("GET", "/v1/registry", { headers: teamHeaders })).toMatchObject({
          status: 403,
          json: { code: "registry_space_forbidden" },
        });
        const privateCapabilities = expectOk(
          ConnectRegistryCapabilities,
          yield* call("GET", "/v1/registry"),
        );
        expect(privateCapabilities.teamLibrary).toBeUndefined();
      }).pipe(Effect.provide(hasNativePostgres ? layerNativeTeamDatabase : layerTestDatabase)),
  );

  it.live("shares team publications and keeps colliding package and revision IDs separate", () =>
    withRelay("self-hosted", ({ call, handle, db }) =>
      Effect.gen(function* () {
        if (!db) return yield* Effect.die("Expected a self-hosted registry database");
        const revision = envelope("demo-pack", demoFiles());
        const revisionPath = `${publishPath}/${revision.revisionId}`;
        const bob = { account: "user-b", headers: teamHeaders };
        const publisher = {
          userId: alice.userId,
          username: `fixture-${alice.userId}`,
          displayName: "Publisher Name",
        };
        yield* db.$client`UPDATE ws_connect_users SET display_name = ${publisher.displayName} WHERE user_id = ${alice.userId}`;
        expectOk(
          ConnectRegistryPublishResponse,
          yield* call("POST", publishPath, {
            body: { revision, sourceEnvironmentId: "private-env" },
          }),
        );
        expect((yield* call("GET", revisionPath, bob)).status).toBe(404);
        const published = expectOk(
          ConnectRegistryPublishResponse,
          yield* call("POST", publishPath, {
            headers: teamHeaders,
            body: {
              revision,
              sourceEnvironmentId: "team-env",
              publisher: { userId: localAccounts.get("admin")!.userId, username: "spoofed" },
            },
          }),
        );
        expect(published.created).toBe(true);
        expect(published.revision).toHaveProperty("publisher", publisher);
        const currentPublisher = { ...publisher, displayName: "Updated Publisher" };
        yield* db.$client`
          UPDATE ws_connect_users SET username = 'renamed-alice', display_name = ${currentPublisher.displayName}
          WHERE user_id = ${alice.userId}
        `;
        expect(
          expectOk(
            ConnectRegistryPublishResponse,
            yield* call("POST", publishPath, { ...bob, body: { revision } }),
          ),
        ).toEqual({
          revision: { ...published.revision, publisher: currentPublisher },
          created: false,
        });
        expect(
          (yield* call("GET", `${revisionPath}?space=team`, { account: "user-b" })).status,
        ).toBe(404);

        expect(
          expectOk(
            ConnectRegistryListPackagesResponse,
            yield* call("GET", "/v1/registry/packages", bob),
          ).packages,
        ).toMatchObject([{ packageId: "demo-pack", revisionCount: 1 }]);
        expect(
          expectOk(ConnectRegistryListRevisionsResponse, yield* call("GET", publishPath, bob))
            .revisions,
        ).toMatchObject([
          {
            revisionId: revision.revisionId,
            sourceEnvironmentId: "team-env",
            publisher: currentPublisher,
          },
        ]);
        const client = yield* HttpApiClient.make(RelayApi, {
          baseUrl: "https://relay.example.test",
        }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request, url) =>
              Effect.promise(async () =>
                HttpClientResponse.fromWeb(
                  request,
                  await handle(
                    new Request(url, { method: request.method, headers: request.headers }),
                  ),
                ),
              ),
            ),
          ),
        );
        const [pulled, response] = yield* client.registry.pullRevision({
          params: published.revision,
          headers: { authorization: `Bearer ${fixtureBearer("user-b")}`, ...teamHeaders },
          responseMode: "decoded-and-response",
        });
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(pulled.summary.sourceEnvironmentId).toBe("team-env");
        expect(pulled.summary).toHaveProperty("publisher", currentPublisher);
        expect(pulled.revision).toMatchObject({
          ...revision,
          files: expect.arrayContaining(revision.files),
        });
        expect(pulled.revision.files).toHaveLength(revision.files.length);
        expect(
          expectOk(
            ConnectRegistryPullResponse,
            yield* call("GET", revisionPath, {
              headers: { [CONNECT_REGISTRY_SPACE_HEADER]: "private" },
            }),
          ).summary.sourceEnvironmentId,
        ).toBe("private-env");

        expect(
          expectOk(
            ConnectRegistryRemoveResponse,
            yield* call("DELETE", revisionPath, { account: "admin" }),
          ).removed,
        ).toBe(false);
        expect(
          expectOk(ConnectRegistryRemoveResponse, yield* call("DELETE", revisionPath, teamAdmin))
            .removed,
        ).toBe(true);
        expect((yield* call("GET", revisionPath, bob)).status).toBe(404);
        expect(
          expectOk(ConnectRegistryRemoveResponse, yield* call("DELETE", revisionPath)).removed,
        ).toBe(true);
      }),
    ),
  );

  it.live("rejects malformed selectors and unauthenticated team reads", () =>
    withRelay("self-hosted", ({ call }) =>
      Effect.gen(function* () {
        const revision = envelope("demo-pack", demoFiles());
        const revisionPath = `${publishPath}/${revision.revisionId}`;
        yield* call("POST", publishPath, { body: { revision } });
        for (const headers of [
          { [CONNECT_REGISTRY_SPACE_HEADER]: "" },
          { [CONNECT_REGISTRY_SPACE_HEADER]: "Team" },
          { [CONNECT_REGISTRY_SPACE_HEADER]: "team:not-a-uuid" },
          { [CONNECT_REGISTRY_SPACE_HEADER]: `private:${alice.userId}` },
          new Headers([
            [CONNECT_REGISTRY_SPACE_HEADER, "private"],
            [CONNECT_REGISTRY_SPACE_HEADER, "team"],
          ]),
        ]) {
          expect(yield* call("DELETE", revisionPath, { headers })).toMatchObject({
            status: 400,
            json: { _tag: "ConnectRegistryInvalidSpaceError", code: "registry_invalid_space" },
          });
        }
        expect(
          yield* call("GET", revisionPath, { account: "unknown", headers: teamHeaders }),
        ).toMatchObject({ status: 401, json: { code: "auth_invalid" } });
        expect((yield* call("GET", revisionPath)).status).toBe(200);

        const marker = yield* call("GET", "/v1/registry");
        expect(marker).toMatchObject({
          status: 200,
          json: { teamLibrary: true, publisherAttribution: true },
          cacheControl: "no-store",
        });
      }),
    ),
  );

  it.live("rejects unauthorized revision publications before pulling their bodies", () =>
    withRelay("self-hosted", ({ handle, db }) =>
      Effect.gen(function* () {
        if (!db) return yield* Effect.die("Expected a self-hosted registry database");
        const teamId = yield* firstTeamId(db);
        const archivedTeamId = "00000000-0000-4000-a000-000000000005";
        yield* db.$client`
          INSERT INTO ws_connect_teams (id, name, archived_at)
          VALUES (${otherTeamId}, 'Other team', NULL),
                 (${archivedTeamId}, 'Archived team', statement_timestamp())
        `;
        yield* db.$client`
          INSERT INTO ws_connect_team_members (team_id, user_id, role)
          VALUES (${archivedTeamId}, ${alice.userId}, 'member')
        `;

        const cases = [
          ["missing session", { headers: forTeam(teamId).headers }, 401],
          ["non-member", forTeam(otherTeamId, "user-a"), 403],
          ["archived team", forTeam(archivedTeamId, "user-a"), 403],
          ["unknown team", forTeam(alice.userId, "user-a"), 403],
          [
            "malformed scope",
            { account: "user-a", headers: { [CONNECT_REGISTRY_SPACE_HEADER]: "team:invalid" } },
            400,
          ],
        ] as const;
        for (const [scenario, caller, status] of cases) {
          let pulled = false;
          const response = yield* streamedWrite(handle, "POST", publishPath, caller, (body) => {
            pulled = true;
            body.enqueue(new Uint8Array([123]));
            body.close();
          });
          expect([response.status, pulled], scenario).toEqual([status, false]);
        }
      }),
    ),
  );

  it.live.each([
    ["publishing", "membership removal"],
    ["publishing", "demotion"],
    ["publishing", "team archival"],
    ["registering a project", "membership removal"],
    ["registering a project", "demotion"],
    ["registering a project", "team archival"],
  ] as const)("rechecks %s if %s happens during the upload", ([write, change]) =>
    Effect.gen(function* () {
      const { call, handle, db } = yield* makeRelay("self-hosted");
      if (!db) return yield* Effect.die("Expected a self-hosted registry database");
      const teamId = yield* firstTeamId(db);
      const admin = forTeam(teamId);
      const actor = forTeam(teamId, "user-a");
      const memberPath = `/v1/ws-connect/teams/${teamId}/members/${alice.userId}`;
      expect((yield* call("PUT", memberPath, { ...admin, body: { role: "admin" } })).status).toBe(
        200,
      );

      const changes = {
        "membership removal": { call: call("DELETE", memberPath, admin), status: 204 },
        demotion: {
          call: call("PUT", memberPath, { ...admin, body: { role: "member" } }),
          status: 200,
        },
        "team archival": {
          call: call("PATCH", `/v1/ws-connect/admin/teams/${teamId}`, {
            ...admin,
            body: { archived: true },
          }),
          status: 200,
        },
      };
      const publish = write === "publishing";
      const revision = envelope("demo-pack", demoFiles());
      const response = yield* changeDuringUpload(
        handle,
        publish ? publishPath : "/v1/registry/projects",
        actor,
        publish ? { revision } : project("demo"),
        changes[change].call.pipe(
          Effect.tap(({ status }) =>
            Effect.sync(() => expect(status).toBe(changes[change].status)),
          ),
        ),
      );
      const { $client: dbSql } = db;
      // Publishing needs membership only, which a demoted administrator still holds.
      if (publish && change === "demotion") {
        expect(response.status).toBe(200);
        expect(yield* dbSql`SELECT 1 FROM relay_registry_revisions`).toHaveLength(1);
        return;
      }
      expect(response.status).toBe(403);
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        code: "registry_space_forbidden",
      });
      for (const table of [
        "relay_registry_revisions",
        "relay_registry_revision_files",
        "relay_registry_projects",
        "relay_registry_accounts",
      ]) {
        expect(yield* dbSql`SELECT 1 FROM ${dbSql(table)}`, table).toEqual([]);
      }
      expect(
        yield* dbSql`SELECT 1 FROM ws_connect_audit_events WHERE action LIKE 'library.%'`,
      ).toEqual([]);
    }),
  );

  it.live("requires team admin for deleting revisions and editing projects or placements", () =>
    withRelay("self-hosted", ({ call }) =>
      Effect.gen(function* () {
        const revision = envelope("demo-pack", demoFiles());
        const revisionPath = `${publishPath}/${revision.revisionId}`;
        const placementPath = `${projectPath}/placements/env/local`;
        const placementBody = { expectedRevision: 0, kind: "checkout", observation: null };
        yield* call("POST", publishPath, { headers: teamHeaders, body: { revision } });
        const registered = expectOk(
          ConnectRegistryRegisterProjectResponse,
          yield* call("POST", "/v1/registry/projects", { ...teamAdmin, body: project("demo") }),
        ).project;
        const placement = expectOk(
          ConnectRegistryPutPlacementResponse,
          yield* call("POST", placementPath, { ...teamAdmin, body: placementBody }),
        ).placement;

        const memberHeaders = { ...teamHeaders, "x-role": "admin" };
        for (const [method, path, body] of [
          ["DELETE", revisionPath],
          ["POST", "/v1/registry/projects", project("member-project")],
          ["POST", projectPath, { expectedRevision: registered.revision, name: "Member edit" }],
          ["DELETE", `${projectPath}?expectedRevision=${registered.revision}`],
          ["POST", placementPath, { ...placementBody, expectedRevision: placement.revision }],
          ["DELETE", placementPath],
        ] as const) {
          expect(yield* call(method, path, { headers: memberHeaders, body }), path).toMatchObject({
            status: 403,
            json: { code: "registry_space_forbidden" },
          });
        }
        expect(
          expectOk(
            ConnectRegistryListProjectsResponse,
            yield* call("GET", "/v1/registry/projects", { headers: teamHeaders }),
          ).projects,
        ).toMatchObject([{ projectId: "demo" }]);
        expect(
          expectOk(
            ConnectRegistryProjectResponse,
            yield* call("GET", projectPath, { headers: teamHeaders }),
          ).project,
        ).toMatchObject({ name: "Demo", placements: [placement] });

        const privateProject = expectOk(
          ConnectRegistryRegisterProjectResponse,
          yield* call("POST", "/v1/registry/projects", {
            body: project("demo", { name: "Private" }),
          }),
        ).project;
        expect(
          expectOk(
            ConnectRegistryRemoveResponse,
            yield* call("DELETE", `${projectPath}?expectedRevision=${privateProject.revision}`),
          ).removed,
        ).toBe(true);
        expect(
          expectOk(ConnectRegistryRemoveResponse, yield* call("DELETE", placementPath, teamAdmin))
            .removed,
        ).toBe(true);
        expect(
          expectOk(
            ConnectRegistryRemoveResponse,
            yield* call(
              "DELETE",
              `${projectPath}?expectedRevision=${registered.revision}`,
              teamAdmin,
            ),
          ).removed,
        ).toBe(true);
      }),
    ),
  );

  it.live("requires the team's own published revisions in team project selections", () =>
    withRelay("self-hosted", ({ call }) =>
      Effect.gen(function* () {
        const first = envelope("demo-pack", demoFiles());
        const second = envelope("demo-pack", demoFiles("2.0.0"));
        const entriesFor = (revision: typeof first) => [
          { packageId: revision.packageId, revisionId: revision.revisionId },
        ];
        for (const revision of [first, second]) {
          yield* call("POST", publishPath, { account: "admin", body: { revision } });
        }
        const registerOptions = {
          ...teamAdmin,
          body: project("demo", { desiredSelection: entriesFor(first) }),
        };
        const missingRevision = { code: "registry_not_found", resource: "revision" };
        expect(
          expectError(
            ConnectRegistryNotFoundError,
            404,
            yield* call("POST", "/v1/registry/projects", registerOptions),
          ),
        ).toMatchObject(missingRevision);

        yield* call("POST", publishPath, { headers: teamHeaders, body: { revision: first } });
        const registered = expectOk(
          ConnectRegistryRegisterProjectResponse,
          yield* call("POST", "/v1/registry/projects", registerOptions),
        ).project;
        const placementPath = `${projectPath}/placements/env/local`;
        const placementOptions = {
          ...teamAdmin,
          body: {
            expectedRevision: 0,
            kind: "checkout",
            observation: { ...observation("applied"), appliedSelection: entriesFor(second) },
          },
        };
        const updateOptions = {
          ...teamAdmin,
          body: { expectedRevision: registered.revision, desiredSelection: entriesFor(second) },
        };
        expect(
          expectError(
            ConnectRegistryNotFoundError,
            404,
            yield* call("POST", projectPath, updateOptions),
          ),
        ).toMatchObject(missingRevision);
        expect(
          expectError(
            ConnectRegistryNotFoundError,
            404,
            yield* call("POST", placementPath, placementOptions),
          ),
        ).toMatchObject(missingRevision);

        yield* call("POST", publishPath, { headers: teamHeaders, body: { revision: second } });
        const placement = expectOk(
          ConnectRegistryPutPlacementResponse,
          yield* call("POST", placementPath, placementOptions),
        );
        expect(placement.created).toBe(true);
        expect(
          expectError(
            ConnectRegistryNotFoundError,
            404,
            yield* call("POST", placementPath, {
              ...placementOptions,
              body: {
                ...placementOptions.body,
                expectedRevision: placement.placement.revision,
                observation: {
                  ...placementOptions.body.observation,
                  appliedSelection: [{ packageId: "other-package", revisionId: second.revisionId }],
                },
              },
            }),
          ),
        ).toMatchObject(missingRevision);
        expect(
          expectOk(ConnectRegistryProjectResponse, yield* call("POST", projectPath, updateOptions))
            .project.desiredSelection,
        ).toEqual(entriesFor(second));
        const revisionPath = `${publishPath}/${second.revisionId}`;
        expect(
          expectOk(
            ConnectRegistryRemoveResponse,
            yield* call("DELETE", revisionPath, { account: "admin" }),
          ).removed,
        ).toBe(true);
        expect(
          expectError(
            ConnectRegistryConflictError,
            409,
            yield* call("DELETE", revisionPath, teamAdmin),
          ),
        ).toMatchObject({ reason: "revision_referenced", referencedBy: ["demo"] });
      }),
    ),
  );
});

const closedLibrariesPath = "/v1/ws-connect/admin/closed-libraries";
const closedOwnerPath = `${closedLibrariesPath}/${alice.userId}`;
const ownerNamespace = `ws-connect:private:${alice.userId}`;
const administrator = { account: "admin" };

type RegistryFixture = Effect.Success<ReturnType<typeof makeRelay>>;

const closeFixtureOwner = Effect.fn("registryFixture.closeOwner")(function* (
  call: RegistryFixture["call"],
  userId: string = alice.userId,
) {
  const { account } = expectOk(
    WsConnectClosedAccountResponse,
    yield* call("DELETE", `/v1/ws-connect/admin/users/${userId}`, administrator),
  );
  expect(account.libraryDisposition).toBe("kept");
  return account;
});

const withClosedRelay = <A, E>(
  run: (
    relay: RegistryFixture & { db: RelayDb.RelayDb["Service"] },
  ) => Effect.Effect<A, E, Scope.Scope>,
) =>
  makeRelay("self-hosted").pipe(
    Effect.flatMap((relay) => {
      if (!relay.db) return Effect.die("Expected a self-hosted registry database");
      return run({ ...relay, db: relay.db });
    }),
    Effect.scoped,
  );

const firstTeamId = Effect.fn("registryFixture.firstTeamId")(function* (
  db: RelayDb.RelayDb["Service"],
) {
  const [team] = yield* db.$client<{
    id: string;
  }>`SELECT id FROM ws_connect_teams WHERE legacy_default`;
  if (!team) return yield* Effect.die("Expected a first team");
  return team.id;
});

const streamedWrite = (
  handle: RegistryFixture["handle"],
  method: "POST" | "DELETE",
  path: string,
  caller: { readonly account?: string; readonly headers?: HeadersInit },
  pull: NonNullable<UnderlyingSource<Uint8Array>["pull"]>,
) =>
  Effect.promise((signal) => {
    const headers = new Headers(caller.headers);
    headers.set("content-type", "application/json");
    if (caller.account !== undefined) {
      headers.set("authorization", `Bearer ${fixtureBearer(caller.account)}`);
    }
    return handle(
      new Request(`https://relay.example.test${path}`, {
        method,
        signal,
        headers,
        body: new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 }),
        duplex: "half",
      } as RequestInit),
    );
  });

const changeDuringUpload = Effect.fn("registryFixture.changeDuringUpload")(function* <A, E, R>(
  handle: RegistryFixture["handle"],
  path: string,
  caller: { readonly account: string; readonly headers?: HeadersInit },
  body: object,
  change: Effect.Effect<A, E, R>,
) {
  const pending = yield* Deferred.make<void>();
  let release!: () => void;
  const resume = new Promise<void>((resolve) => {
    release = resolve;
  });
  const request = yield* streamedWrite(handle, "POST", path, caller, async (controller) => {
    Deferred.doneUnsafe(pending, Effect.void);
    await resume;
    controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
    controller.close();
  }).pipe(Effect.forkScoped);
  yield* Effect.gen(function* () {
    const reading = yield* Effect.raceFirst(
      Deferred.await(pending).pipe(Effect.as(true)),
      Fiber.join(request).pipe(Effect.as(false)),
    );
    expect(reading).toBe(true);
    yield* change;
  }).pipe(Effect.ensuring(Effect.sync(release)));
  return yield* Fiber.join(request);
});

describe("Closed Library custody", () => {
  it.live(
    "checks both authorities before reading custody bodies and binds review to the current audience",
    () =>
      withClosedRelay(({ call, handle, db }) =>
        Effect.gen(function* () {
          const teamId = yield* firstTeamId(db);
          const transferPath = `${closedOwnerPath}/transfer/${teamId}`;
          yield* closeFixtureOwner(call);
          for (const [method, path, account, status] of [
            ["POST", transferPath, "unknown", 401],
            ["DELETE", closedOwnerPath, "user-b", 403],
            ["POST", `${closedOwnerPath}/transfer/${otherTeamId}`, "admin", 403],
          ] as const) {
            let pulled = false;
            const response = yield* streamedWrite(
              handle,
              method,
              path,
              { account },
              (controller) => {
                pulled = true;
                controller.close();
              },
            );
            expect([response.status, pulled]).toEqual([status, false]);
          }
          expect(
            (yield* call("POST", transferPath, { ...administrator, raw: "x".repeat(4097) })).status,
          ).toBe(413);
          const preview = call("GET", `${transferPath}/preview`, administrator);
          const { confirmation } = expectOk(WsConnectClosedLibraryTransferPreview, yield* preview);
          const bob = localAccounts.get("user-b")!.userId;
          const memberPath = `/v1/ws-connect/teams/${teamId}/members/${bob}`;
          expect(
            yield* call("PUT", memberPath, { ...administrator, body: { role: "admin" } }),
          ).toMatchObject({ status: 200, json: { member: { role: "admin" } } });
          const stale = yield* call("POST", transferPath, {
            ...administrator,
            body: { confirmation },
          });
          expect(stale.status).toBe(409);
          expect(stale.json).toEqual({ code: "closed_library_preview_stale" });

          const { confirmation: currentConfirmation } = expectOk(
            WsConnectClosedLibraryTransferPreview,
            yield* preview,
          );
          const rejected = yield* changeDuringUpload(
            handle,
            transferPath,
            administrator,
            { confirmation: currentConfirmation },
            call("DELETE", memberPath, administrator).pipe(
              Effect.tap(({ status }) => Effect.sync(() => expect(status).toBe(204))),
            ),
          );
          expect(rejected.status).toBe(409);
          expect(yield* Effect.promise(() => rejected.json())).toEqual({
            code: "closed_library_preview_stale",
          });
          expect((yield* call("GET", closedOwnerPath, administrator)).json).toMatchObject({
            library: { disposition: "kept" },
          });
        }),
      ),
  );

  it.live("rejects a Private write whose owner closes during body admission", () =>
    withClosedRelay(({ handle, call }) =>
      Effect.gen(function* () {
        const response = yield* changeDuringUpload(
          handle,
          "/v1/registry/projects",
          { account: "user-a" },
          project("demo"),
          closeFixtureOwner(call),
        );
        expect(response.status).toBe(401);
        expect((yield* call("GET", `${closedOwnerPath}/projects`, administrator)).json).toEqual({
          projects: [],
          nextCursor: null,
        });
      }),
    ),
  );

  it.live.each([
    ["project", 409, { code: "closed_library_project_collision" }],
    ["revision", 409, { code: "closed_library_revision_collision" }],
    ["pin", 409, { code: "closed_library_unpublished_selection" }],
    ["bytes", 413, { code: "registry_limit_exceeded", limit: "account_bytes" }],
  ] as const)("keeps both namespaces when transfer hits a %s conflict", ([failure, status, json]) =>
    withClosedRelay(({ db, call }) =>
      Effect.gen(function* () {
        const sql = db.$client;
        const teamId = yield* firstTeamId(db);
        const destination = `ws-connect:team:${teamId}`;
        const transferPath = `${closedOwnerPath}/transfer/${teamId}`;
        const revision = envelope("demo-pack", demoFiles());
        expect((yield* call("POST", publishPath, { body: { revision } })).status).toBe(200);
        const selection = [
          {
            packageId: revision.packageId,
            revisionId: failure === "pin" ? sha("unpublished") : revision.revisionId,
          },
        ];
        expect(
          (yield* call("POST", "/v1/registry/projects", {
            body: project("demo", { desiredSelection: selection }),
          })).status,
        ).toBe(200);
        const { closedAt } = yield* closeFixtureOwner(call);
        const initial = yield* call("GET", `${transferPath}/preview`, administrator);
        expect(initial.status).toBe(failure === "pin" ? 409 : 200);
        const confirmation =
          initial.status === 200
            ? expectOk(WsConnectClosedLibraryTransferPreview, initial).confirmation
            : "A".repeat(43);
        if (failure === "project") {
          expect(
            (yield* call("POST", "/v1/registry/projects", { ...teamAdmin, body: project("demo") }))
              .status,
          ).toBe(200);
        } else if (failure === "revision") {
          expect(
            (yield* call("POST", publishPath, { ...teamAdmin, body: { revision } })).status,
          ).toBe(200);
          yield* sql`UPDATE relay_registry_revision_files SET content = decode('00', 'hex')
            WHERE user_id = ${destination} AND path = 'skills/hello/SKILL.md'`;
        } else if (failure === "bytes") {
          yield* sql`INSERT INTO relay_registry_revisions
            (user_id, package_id, revision_id, total_bytes, file_count, published_at)
            VALUES (${destination}, 'full', ${sha("full")}, ${CONNECT_REGISTRY_LIMITS.accountStoredBytes}, 1, ${closedAt})`;
        }
        const result = yield* call("POST", transferPath, {
          ...administrator,
          body: { confirmation },
        });
        expect(result).toMatchObject({ status, json });
        expect(
          yield* sql`SELECT library_disposition FROM ws_connect_users WHERE user_id = ${alice.userId}`,
        ).toEqual([{ library_disposition: "kept" }]);
        expect(
          yield* sql`SELECT count(*)::int AS count FROM relay_registry_revisions WHERE user_id = ${ownerNamespace}`,
        ).toEqual([{ count: 1 }]);
        expect(
          yield* sql`
            SELECT action, details FROM ws_connect_audit_events WHERE target_type = 'closed_library'
          `,
        ).toEqual(
          initial.status === 200
            ? [{ action: "library.inspect", details: { collection: "transfer_preview" } }]
            : [],
        );
      }),
    ),
  );
  it.live("moves a frozen Library atomically while preserving attribution, bytes and pins", () =>
    withClosedRelay(({ call, db }) =>
      Effect.gen(function* () {
        const teamId = yield* firstTeamId(db);
        const transferPath = `${closedOwnerPath}/transfer/${teamId}`;
        const unique = envelope("demo-pack", demoFiles("2.0.0"));
        const duplicate = envelope("demo-pack", demoFiles());
        const uniquePath = `${publishPath}/${unique.revisionId}`;
        const duplicatePath = `${publishPath}/${duplicate.revisionId}`;
        const pin = [{ packageId: unique.packageId, revisionId: unique.revisionId }];
        expect((yield* call("POST", publishPath, { body: { revision: unique } })).status).toBe(200);
        expect((yield* call("POST", publishPath, { body: { revision: duplicate } })).status).toBe(
          200,
        );
        expect(
          (yield* call("POST", publishPath, { ...teamAdmin, body: { revision: duplicate } }))
            .status,
        ).toBe(200);
        const beforeMove = expectOk(ConnectRegistryPullResponse, yield* call("GET", uniquePath));
        const retained = expectOk(
          ConnectRegistryPullResponse,
          yield* call("GET", duplicatePath, teamAdmin),
        );
        expect(
          (yield* call("POST", "/v1/registry/projects", {
            body: project("demo", { desiredSelection: pin }),
          })).status,
        ).toBe(200);
        expect(
          (yield* call("POST", `${projectPath}/placements/env/local`, {
            body: { kind: "checkout", expectedRevision: 0, observation: null },
          })).status,
        ).toBe(200);

        const { closedAt } = yield* closeFixtureOwner(call);
        const owner = {
          userId: alice.userId,
          username: `fixture-${alice.userId}`,
          closedAt,
          disposition: "kept",
        };
        expect(
          expectOk(
            WsConnectClosedLibraryListResponse,
            yield* call("GET", closedLibrariesPath, administrator),
          ),
        ).toEqual({ libraries: [owner], nextCursor: null });
        expect(
          expectOk(
            WsConnectClosedLibraryResponse,
            yield* call("GET", closedOwnerPath, administrator),
          ),
        ).toEqual({ library: owner });
        expect((yield* call("GET", closedOwnerPath, { account: "user-b" })).status).toBe(403);
        expect((yield* call("GET", uniquePath)).status).toBe(401);
        expect(
          expectOk(
            ConnectRegistryListPackagesResponse,
            yield* call("GET", `${closedOwnerPath}/packages`, administrator),
          ).packages,
        ).toMatchObject([{ packageId: unique.packageId, revisionCount: 2 }]);
        const closedRevisionsPath = `${closedOwnerPath}/packages/${unique.packageId}/revisions`;
        expect(
          expectOk(
            ConnectRegistryListRevisionsResponse,
            yield* call("GET", closedRevisionsPath, administrator),
          )
            .revisions.map(({ revisionId }) => revisionId)
            .sort(),
        ).toEqual([unique.revisionId, duplicate.revisionId].sort());
        expect(
          (yield* call("GET", `${closedRevisionsPath}/${sha("missing")}`, administrator)).status,
        ).toBe(404);
        expect(
          yield* call("GET", uniquePath.replace("/v1/registry", closedOwnerPath), administrator),
        ).toMatchObject({ status: 200, json: beforeMove, cacheControl: "no-store" });

        const preview = expectOk(
          WsConnectClosedLibraryTransferPreview,
          yield* call("GET", `${transferPath}/preview`, administrator),
        );
        expect(preview).toMatchObject({
          library: owner,
          visibility: { teamId, audience: "active_team_members", memberCount: 2 },
          revisions: expect.arrayContaining([
            expect.objectContaining({ revisionId: unique.revisionId, action: "move" }),
            expect.objectContaining({ revisionId: duplicate.revisionId, action: "deduplicate" }),
          ]),
          projects: [{ projectId: "demo", name: "Demo" }],
          placementsToUnlink: [
            {
              projectId: "demo",
              environmentId: "env",
              localProjectId: "local",
              kind: "checkout",
            },
          ],
        });
        const { confirmation } = preview;
        const confirm = { ...administrator, body: { confirmation } };
        yield* db.$client`
          ALTER TABLE ws_connect_audit_events
          ADD CONSTRAINT fail_custody_audit CHECK (action <> 'library.transfer') NOT VALID
        `;
        expect((yield* call("POST", transferPath, confirm)).status).toBe(500);
        expect((yield* call("GET", uniquePath, teamAdmin)).status).toBe(404);
        expect((yield* call("GET", projectPath, teamAdmin)).status).toBe(404);
        expect((yield* call("GET", closedOwnerPath, administrator)).json).toMatchObject({
          library: owner,
        });
        expect(
          (yield* call("GET", `${closedOwnerPath}/projects`, administrator)).json,
        ).toMatchObject({
          projects: [{ projectId: "demo", placements: [{ localProjectId: "local" }] }],
        });
        yield* db.$client`ALTER TABLE ws_connect_audit_events DROP CONSTRAINT fail_custody_audit`;

        expect(yield* call("POST", transferPath, confirm)).toMatchObject({
          status: 200,
          json: { library: { ...owner, disposition: "transferred" } },
        });
        expect((yield* call("POST", transferPath, confirm)).status).toBe(409);
        expect(
          expectOk(ConnectRegistryPullResponse, yield* call("GET", uniquePath, teamAdmin)),
        ).toEqual(beforeMove);
        expect(
          expectOk(ConnectRegistryPullResponse, yield* call("GET", duplicatePath, teamAdmin)),
        ).toEqual(retained);
        expect((yield* call("GET", projectPath, teamAdmin)).json).toMatchObject({
          project: { revision: 3, desiredSelection: pin, placements: [] },
        });
        expect((yield* call("DELETE", uniquePath, teamAdmin)).status).toBe(409);
        const transferred = expectOk(
          ConnectRegistryListRevisionsResponse,
          yield* call(
            "GET",
            `${publishPath}?includeSkills=true&revisionId=${unique.revisionId}`,
            teamAdmin,
          ),
        );
        expect(transferred.revisions[0]?.publisher).toEqual({
          userId: owner.userId,
          username: owner.username,
        });
        expect((yield* call("GET", `${closedOwnerPath}/packages`, administrator)).json).toEqual({
          packages: [],
          nextCursor: null,
        });
        const adminId = localAccounts.get("admin")!.userId;
        const record = (action: string, details: object, team_id: string | null = null) => ({
          actor_id: adminId,
          actor_name: `fixture-${adminId}`,
          target_id: alice.userId,
          action,
          team_id,
          details,
        });
        expect(
          yield* db.$client`
          SELECT actor_id, actor_name, action, team_id, target_id, details
          FROM ws_connect_audit_events
          WHERE target_type = 'closed_library'
          ORDER BY action, details->>'collection'
        `,
        ).toEqual([
          record("library.inspect", { collection: "packages" }),
          record("library.inspect", { collection: "projects" }),
          record("library.inspect", { collection: "revisions", packageId: unique.packageId }),
          record("library.inspect", { collection: "transfer_preview" }),
          record("library.pull", { packageId: unique.packageId, revisionId: unique.revisionId }),
          record(
            "library.transfer",
            {
              before: { libraryDisposition: "kept" },
              after: { libraryDisposition: "transferred" },
              revisions: 2,
              deduplicatedRevisions: 1,
              projects: 1,
              placementsUnlinked: 1,
            },
            teamId,
          ),
        ]);
      }),
    ),
  );

  it.live("withholds closed Library content when its read audit cannot be written", () =>
    withClosedRelay(({ call, db }) =>
      Effect.gen(function* () {
        const revision = envelope("demo-pack", demoFiles());
        expect((yield* call("POST", publishPath, { body: { revision } })).status).toBe(200);
        expect(
          (yield* call("POST", "/v1/registry/projects", { body: project("demo") })).status,
        ).toBe(200);
        yield* closeFixtureOwner(call);
        yield* db.$client`
          ALTER TABLE ws_connect_audit_events ADD CONSTRAINT fail_closed_library_reads
          CHECK (action NOT IN ('library.inspect', 'library.pull')) NOT VALID
        `;

        const revisions = `/packages/${revision.packageId}/revisions`;
        const teamId = yield* firstTeamId(db);
        for (const path of [
          "/packages",
          revisions,
          `${revisions}/${revision.revisionId}`,
          "/projects",
          `/transfer/${teamId}/preview`,
        ]) {
          const response = yield* call("GET", `${closedOwnerPath}${path}`, administrator);
          expect(response.status, path).toBe(500);
          expect(response.json).toEqual({ code: "internal_error" });
        }
        expect((yield* call("GET", closedOwnerPath, administrator)).status).toBe(200);
        expect(
          yield* db.$client`SELECT 1 FROM ws_connect_audit_events WHERE target_type = 'closed_library'`,
        ).toEqual([]);
      }),
    ),
  );

  it.live("purges only a confirmed closed namespace and keeps the account tombstone", () =>
    withClosedRelay(({ call, db }) =>
      Effect.gen(function* () {
        const revision = envelope("demo-pack", demoFiles());
        expect((yield* call("POST", publishPath, { body: { revision } })).status).toBe(200);
        expect(
          (yield* call("POST", publishPath, { ...teamAdmin, body: { revision } })).status,
        ).toBe(200);
        expect(
          (yield* call("POST", "/v1/registry/projects", { body: project("demo") })).status,
        ).toBe(200);
        expect(
          (yield* call("POST", `${projectPath}/placements/env/local`, {
            body: { kind: "worktree", expectedRevision: 0, observation: null },
          })).status,
        ).toBe(200);
        expect((yield* call("GET", closedOwnerPath, administrator)).status).toBe(404);
        yield* closeFixtureOwner(call);
        const preview = expectOk(
          WsConnectClosedLibraryDeletePreview,
          yield* call("GET", `${closedOwnerPath}/delete-preview`, administrator),
        );
        expect(preview).toMatchObject({
          revisions: 1,
          projects: 1,
          placementsToUnlink: 1,
        });
        expect(JSON.stringify(preview)).not.toContain("demo");
        expect(JSON.stringify(preview)).not.toContain("local");
        expect(
          yield* db.$client`
            SELECT 1 FROM ws_connect_audit_events
            WHERE action = 'library.inspect' AND target_id = ${alice.userId}
          `,
        ).toEqual([]);
        expect(
          yield* call("DELETE", closedOwnerPath, {
            ...administrator,
            body: { confirmation: "A".repeat(43) },
          }),
        ).toMatchObject({ status: 409, json: { code: "closed_library_preview_stale" } });
        const { confirmation } = preview;
        yield* db.$client`UPDATE ws_connect_users SET display_name = 'Closed Account' WHERE user_id = ${alice.userId}`;
        expect(
          (yield* call("DELETE", closedOwnerPath, { account: "user-b", body: { confirmation } }))
            .status,
        ).toBe(403);
        expect(
          yield* call("DELETE", closedOwnerPath, { ...administrator, body: { confirmation } }),
        ).toMatchObject({
          status: 200,
          json: {
            library: {
              userId: alice.userId,
              displayName: "Closed Account",
              disposition: "deleted",
            },
          },
        });
        for (const table of [
          "relay_registry_revision_files",
          "relay_registry_revisions",
          "relay_registry_projects",
          "relay_registry_placements",
          "relay_registry_accounts",
        ]) {
          expect(
            yield* db.$client`SELECT 1 FROM ${db.$client(table)} WHERE user_id = ${ownerNamespace}`,
          ).toEqual([]);
        }
        expect(
          (yield* call("GET", `${publishPath}/${revision.revisionId}`, teamAdmin)).status,
        ).toBe(200);
        expect(
          yield* db.$client`SELECT state, username, library_disposition FROM ws_connect_users
          WHERE user_id = ${alice.userId}`,
        ).toEqual([
          {
            state: "closed",
            username: `fixture-${alice.userId}`,
            library_disposition: "deleted",
          },
        ]);
        for (const [list, field] of [
          ["/packages", "packages"],
          [`/packages/${revision.packageId}/revisions`, "revisions"],
          ["/projects", "projects"],
        ] as const) {
          expect(yield* call("GET", `${closedOwnerPath}${list}`, administrator)).toMatchObject({
            status: 200,
            json: { [field]: [], nextCursor: null },
          });
        }
        expect(
          yield* db.$client`
          SELECT action, team_id FROM ws_connect_audit_events
          WHERE target_type = 'closed_library' AND target_id = ${alice.userId}
        `,
        ).toEqual([{ action: "library.delete", team_id: null }]);

        const bob = localAccounts.get("user-b")!.userId;
        yield* closeFixtureOwner(call, bob);
        expect(
          (yield* call("GET", `${closedLibrariesPath}?limit=1`, administrator)).json,
        ).toMatchObject({
          libraries: [{ userId: alice.userId, disposition: "deleted" }],
          nextCursor: alice.userId,
        });
        expect(
          (yield* call(
            "GET",
            `${closedLibrariesPath}?limit=1&cursor=${alice.userId}`,
            administrator,
          )).json,
        ).toMatchObject({ libraries: [{ userId: bob, disposition: "kept" }], nextCursor: null });
      }),
    ),
  );
});

if (hasNativePostgres) {
  it.live("holds both PostgreSQL namespace locks until a transfer beats a concurrent delete", () =>
    withClosedRelay(({ db, call }) =>
      Effect.gen(function* () {
        const sql = db.$client;
        const teamId = yield* firstTeamId(db);
        expect(
          (yield* call("POST", "/v1/registry/projects", { body: project("demo") })).status,
        ).toBe(200);
        yield* closeFixtureOwner(call);
        const custody = yield* ClosedLibraries.ClosedLibraries.pipe(
          Effect.provide(
            ClosedLibraries.layer.pipe(
              Layer.provide(LocalAuth.layer),
              Layer.provide(Layer.succeed(RelayDb.RelayDb, db)),
            ),
          ),
        );
        const token = Redacted.make(fixtureBearer("admin"));
        const owner = { userId: alice.userId };
        const target = { ...owner, teamId };
        const transfer = yield* custody.previewTransfer(token, target);
        const deletion = yield* custody.previewDelete(token, owner);
        const transferReady = yield* Deferred.make<number>();
        const deleteReady = yield* Deferred.make<number>();
        const commit = yield* Deferred.make<void>();
        const pid = sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`;
        const transferring = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const [connection] = yield* pid;
              const result = yield* custody.confirmTransfer(token, {
                ...target,
                confirmation: transfer.confirmation,
              });
              yield* Deferred.succeed(transferReady, connection!.pid);
              yield* Deferred.await(commit);
              return result;
            }),
          )
          .pipe(Effect.forkScoped);
        const transferringPid = yield* Effect.raceFirst(
          Deferred.await(transferReady),
          Fiber.join(transferring).pipe(
            Effect.andThen(Effect.die("Transfer committed before verification")),
          ),
        );
        const deleting = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const [connection] = yield* pid;
              yield* Deferred.succeed(deleteReady, connection!.pid);
              return yield* Effect.result(
                custody.confirmDelete(token, { ...owner, confirmation: deletion.confirmation }),
              );
            }),
          )
          .pipe(Effect.forkScoped);
        yield* Effect.gen(function* () {
          const deletingPid = yield* Deferred.await(deleteReady);
          expect(deletingPid).not.toBe(transferringPid);
          expect(
            yield* sql`
            SELECT
              pg_try_advisory_xact_lock(hashtextextended(${`connect-registry:${ownerNamespace}`}, 0)) AS source_free,
              pg_try_advisory_xact_lock(hashtextextended(${`connect-registry:ws-connect:team:${teamId}`}, 0)) AS target_free
          `,
          ).toEqual([{ source_free: false, target_free: false }]);
        }).pipe(Effect.ensuring(Deferred.succeed(commit, undefined)));
        expect((yield* Fiber.join(transferring)).disposition).toBe("transferred");
        expect(yield* Fiber.join(deleting)).toMatchObject({
          _tag: "Failure",
          failure: { code: "closed_library_disposed" },
        });
        expect(
          yield* sql`
            SELECT action FROM ws_connect_audit_events WHERE target_type = 'closed_library' ORDER BY action
          `,
        ).toEqual([{ action: "library.inspect" }, { action: "library.transfer" }]);
      }),
    ),
  );
}

describe("projects", () => {
  it.live("registers idempotently and never merges a different registration", () =>
    withRelay("enabled", ({ call }) =>
      Effect.gen(function* () {
        const registered = expectOk(
          ConnectRegistryRegisterProjectResponse,
          yield* call("POST", "/v1/registry/projects", { body: project("demo") }),
        );
        expect(registered).toMatchObject({
          created: true,
          project: { revision: 1, placements: [] },
        });
        const again = expectOk(
          ConnectRegistryRegisterProjectResponse,
          yield* call("POST", "/v1/registry/projects", { body: project("demo") }),
        );
        expect(again).toEqual({ created: false, project: registered.project });
        expect(
          expectError(
            ConnectRegistryConflictError,
            409,
            yield* call("POST", "/v1/registry/projects", {
              body: project("demo", { name: "Other" }),
            }),
          ),
        ).toMatchObject({ reason: "project_exists", currentRevision: 1 });
        // Same name and remote under another ID is a separate project.
        expect(
          expectOk(
            ConnectRegistryRegisterProjectResponse,
            yield* call("POST", "/v1/registry/projects", { body: project("demo-2") }),
          ).created,
        ).toBe(true);
      }),
    ),
  );

  it.live("accepts only nonsecret Git references", () =>
    withRelay("enabled", ({ call }) =>
      Effect.gen(function* () {
        for (const remote of [
          "https://github.com/example/demo.git",
          "ssh://git@github.com/example/demo.git",
          "git@github.com:example/demo.git",
        ]) {
          const response = yield* call("POST", "/v1/registry/projects", {
            body: project(`ok-${remote.length}`, { gitReference: { remote } }),
          });
          expect(response.status, remote).toBe(200);
        }
        for (const remote of [
          "https://ghp_token@github.com/example/demo.git",
          "https://user:pass@github.com/example/demo.git",
          "https://github.com/example/demo.git?access_token=abc",
          "https://github.com/example/demo.git#token",
          "git@github.com:example/demo.git?branch=notes",
          "git@github.com:example/demo.git#notes",
          "ssh://git:pass@github.com/example/demo.git",
          "file:///Users/me/demo",
          "/Users/me/demo",
          "C:\\Users\\me\\demo",
        ]) {
          const response = yield* call("POST", "/v1/registry/projects", {
            body: project("bad", { gitReference: { remote } }),
          });
          expect(response.status, remote).toBe(400);
        }
      }),
    ),
  );

  it.live("updates and removes only at the expected revision", () =>
    withRelay("enabled", ({ call }) =>
      Effect.gen(function* () {
        expectOk(
          ConnectRegistryRegisterProjectResponse,
          yield* call("POST", "/v1/registry/projects", { body: project("demo") }),
        );
        const selection = [{ packageId: "demo-pack", revisionId: sha("r1") }];
        const updated = expectOk(
          ConnectRegistryProjectResponse,
          yield* call("POST", "/v1/registry/projects/demo", {
            body: { expectedRevision: 1, desiredSelection: selection, gitReference: null },
          }),
        );
        expect(updated.project).toMatchObject({
          revision: 2,
          name: "Demo",
          gitReference: null,
          desiredSelection: selection,
        });
        expect(
          expectError(
            ConnectRegistryConflictError,
            409,
            yield* call("POST", "/v1/registry/projects/demo", {
              body: { expectedRevision: 1, name: "Stale" },
            }),
          ),
        ).toMatchObject({ reason: "revision_mismatch", currentRevision: 2 });

        const raced = yield* Effect.forEach(
          ["A", "B", "C"],
          (name) =>
            call("POST", "/v1/registry/projects/demo", { body: { expectedRevision: 2, name } }),
          { concurrency: "unbounded" },
        );
        expect(raced.map((result) => result.status).toSorted()).toEqual([200, 409, 409]);
        const current = expectOk(
          ConnectRegistryProjectResponse,
          yield* call("GET", "/v1/registry/projects/demo"),
        );
        expect(current.project.revision).toBe(3);

        expect(
          expectError(
            ConnectRegistryConflictError,
            409,
            yield* call("DELETE", "/v1/registry/projects/demo?expectedRevision=2"),
          ),
        ).toMatchObject({ reason: "revision_mismatch", currentRevision: 3 });
        expect(
          expectOk(
            ConnectRegistryRemoveResponse,
            yield* call("DELETE", "/v1/registry/projects/demo?expectedRevision=3"),
          ),
        ).toEqual({ removed: true });
        expect((yield* call("GET", "/v1/registry/projects/demo")).status).toBe(404);
        expect(
          expectOk(
            ConnectRegistryRemoveResponse,
            yield* call("DELETE", "/v1/registry/projects/demo?expectedRevision=3"),
          ),
        ).toEqual({ removed: false });
      }),
    ),
  );

  it.live("never reuses a revision after a project is removed and registered again", () =>
    withRelay("enabled", ({ call }) =>
      Effect.gen(function* () {
        const old = expectOk(
          ConnectRegistryRegisterProjectResponse,
          yield* call("POST", "/v1/registry/projects", { body: project("demo") }),
        ).project;
        expectOk(
          ConnectRegistryRemoveResponse,
          yield* call("DELETE", `/v1/registry/projects/demo?expectedRevision=${old.revision}`),
        );
        const fresh = expectOk(
          ConnectRegistryRegisterProjectResponse,
          yield* call("POST", "/v1/registry/projects", {
            body: project("demo", { name: "New" }),
          }),
        ).project;
        expect(fresh.revision).toBeGreaterThan(old.revision);
        expect(
          expectError(
            ConnectRegistryConflictError,
            409,
            yield* call("POST", "/v1/registry/projects/demo", {
              body: { expectedRevision: old.revision, name: "Delayed" },
            }),
          ),
        ).toMatchObject({ reason: "revision_mismatch", currentRevision: fresh.revision });
        expect(
          expectError(
            ConnectRegistryConflictError,
            409,
            yield* call("DELETE", `/v1/registry/projects/demo?expectedRevision=${old.revision}`),
          ),
        ).toMatchObject({ reason: "revision_mismatch", currentRevision: fresh.revision });
        expect(
          expectOk(ConnectRegistryProjectResponse, yield* call("GET", "/v1/registry/projects/demo"))
            .project.name,
        ).toBe("New");
      }),
    ),
  );

  it.live("pages projects by ID", () =>
    withRelay("enabled", ({ call }) =>
      Effect.gen(function* () {
        for (const id of ["c", "a", "b"]) {
          expectOk(
            ConnectRegistryRegisterProjectResponse,
            yield* call("POST", "/v1/registry/projects", { body: project(id) }),
          );
        }
        const first = expectOk(
          ConnectRegistryListProjectsResponse,
          yield* call("GET", "/v1/registry/projects?limit=2"),
        );
        expect(first.projects.map((p) => p.projectId)).toEqual(["a", "b"]);
        expect(first.nextCursor).not.toBeNull();
        const second = expectOk(
          ConnectRegistryListProjectsResponse,
          yield* call(
            "GET",
            `/v1/registry/projects?limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`,
          ),
        );
        expect(second).toMatchObject({ projects: [{ projectId: "c" }], nextCursor: null });
      }),
    ),
  );

  it.live("keeps a revision while a desired selection names it", () =>
    withRelay("enabled", ({ call }) =>
      Effect.gen(function* () {
        const revision = envelope("demo-pack", demoFiles());
        expectOk(
          ConnectRegistryPublishResponse,
          yield* call("POST", publishPath, { body: { revision } }),
        );
        const selection = [
          { packageId: "demo-pack", revisionId: revision.revisionId, componentIds: ["hello"] },
        ];
        expectOk(
          ConnectRegistryRegisterProjectResponse,
          yield* call("POST", "/v1/registry/projects", {
            body: project("demo", { desiredSelection: selection }),
          }),
        );
        const path = `${publishPath}/${revision.revisionId}`;
        expect(
          expectError(ConnectRegistryConflictError, 409, yield* call("DELETE", path)),
        ).toMatchObject({
          reason: "revision_referenced",
          referencedBy: ["demo"],
        });
        expectOk(
          ConnectRegistryProjectResponse,
          yield* call("POST", "/v1/registry/projects/demo", {
            body: { expectedRevision: 1, desiredSelection: [] },
          }),
        );
        expect(expectOk(ConnectRegistryRemoveResponse, yield* call("DELETE", path))).toEqual({
          removed: true,
        });
        expect((yield* call("GET", path)).status).toBe(404);
        expect(expectOk(ConnectRegistryRemoveResponse, yield* call("DELETE", path))).toEqual({
          removed: false,
        });
      }),
    ),
  );
});

describe("placements", () => {
  const placementPath = "/v1/registry/projects/demo/placements/env-studio/project-local-1";

  it.live("links, updates by revision and unlinks without touching the project", () =>
    withRelay("enabled", ({ call }) =>
      Effect.gen(function* () {
        expect(
          expectError(
            ConnectRegistryNotFoundError,
            404,
            yield* call("POST", placementPath, {
              body: { expectedRevision: 0, kind: "checkout", observation: null },
            }),
          ),
        ).toMatchObject({ resource: "project" });
        const registered = expectOk(
          ConnectRegistryRegisterProjectResponse,
          yield* call("POST", "/v1/registry/projects", { body: project("demo") }),
        ).project;

        const link = { expectedRevision: 0, kind: "checkout", observation: observation("pending") };
        const linked = expectOk(
          ConnectRegistryPutPlacementResponse,
          yield* call("POST", placementPath, { body: link }),
        );
        expect(linked).toMatchObject({ created: true, placement: { environmentId: "env-studio" } });
        const first = linked.placement.revision;
        expect(
          expectOk(
            ConnectRegistryPutPlacementResponse,
            yield* call("POST", placementPath, { body: link }),
          ),
        ).toEqual({
          created: false,
          placement: linked.placement,
        });
        expect(
          expectError(
            ConnectRegistryConflictError,
            409,
            yield* call("POST", placementPath, { body: { ...link, kind: "worktree" } }),
          ),
        ).toMatchObject({ reason: "placement_exists", currentRevision: first });

        const reported = expectOk(
          ConnectRegistryPutPlacementResponse,
          yield* call("POST", placementPath, {
            body: {
              expectedRevision: first,
              kind: "checkout",
              observation: observation("applied"),
            },
          }),
        );
        expect(reported.placement.revision).toBeGreaterThan(first);
        expect(reported.placement.observation).toMatchObject({ status: "applied" });
        const second = reported.placement.revision;
        expect(
          expectError(
            ConnectRegistryConflictError,
            409,
            yield* call("POST", placementPath, {
              body: {
                expectedRevision: first,
                kind: "checkout",
                observation: observation("failed"),
              },
            }),
          ),
        ).toMatchObject({ reason: "revision_mismatch", currentRevision: second });

        // Placement reports do not move the project revision a desired-selection edit expects.
        const shown = expectOk(
          ConnectRegistryProjectResponse,
          yield* call("GET", "/v1/registry/projects/demo"),
        );
        expect(shown.project).toMatchObject({
          revision: registered.revision,
          placements: [{ localProjectId: "project-local-1", revision: second }],
        });

        expect(
          expectError(
            ConnectRegistryConflictError,
            409,
            yield* call("DELETE", `${placementPath}?expectedRevision=${first}`),
          ),
        ).toMatchObject({ reason: "revision_mismatch", currentRevision: second });
        expect(
          expectOk(
            ConnectRegistryRemoveResponse,
            yield* call("DELETE", `${placementPath}?expectedRevision=${second}`),
          ),
        ).toEqual({ removed: true });
        expect(
          expectOk(
            ConnectRegistryRemoveResponse,
            yield* call("DELETE", `${placementPath}?expectedRevision=${second}`),
          ),
        ).toEqual({ removed: false });
        expect(
          expectOk(ConnectRegistryProjectResponse, yield* call("GET", "/v1/registry/projects/demo"))
            .project.placements,
        ).toEqual([]);
      }),
    ),
  );

  it.live("never accepts a revision issued before an unlink and relink", () =>
    withRelay("enabled", ({ call }) =>
      Effect.gen(function* () {
        expectOk(
          ConnectRegistryRegisterProjectResponse,
          yield* call("POST", "/v1/registry/projects", { body: project("demo") }),
        );
        const old = expectOk(
          ConnectRegistryPutPlacementResponse,
          yield* call("POST", placementPath, {
            body: { expectedRevision: 0, kind: "checkout", observation: observation("pending") },
          }),
        ).placement;
        // Unlink without an expected revision stays unconditional for older callers.
        expect(
          expectOk(ConnectRegistryRemoveResponse, yield* call("DELETE", placementPath)),
        ).toEqual({ removed: true });
        const fresh = expectOk(
          ConnectRegistryPutPlacementResponse,
          yield* call("POST", placementPath, {
            body: { expectedRevision: 0, kind: "worktree", observation: null },
          }),
        ).placement;
        expect(fresh.revision).toBeGreaterThan(old.revision);
        expect(
          expectError(
            ConnectRegistryConflictError,
            409,
            yield* call("POST", placementPath, {
              body: {
                expectedRevision: old.revision,
                kind: "checkout",
                observation: observation("applied"),
              },
            }),
          ),
        ).toMatchObject({ reason: "revision_mismatch", currentRevision: fresh.revision });
        expect(
          expectError(
            ConnectRegistryConflictError,
            409,
            yield* call("DELETE", `${placementPath}?expectedRevision=${old.revision}`),
          ),
        ).toMatchObject({ reason: "revision_mismatch", currentRevision: fresh.revision });
        expect(
          expectOk(ConnectRegistryProjectResponse, yield* call("GET", "/v1/registry/projects/demo"))
            .project.placements,
        ).toMatchObject([{ kind: "worktree", revision: fresh.revision }]);
      }),
    ),
  );
});
