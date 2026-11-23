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
} from "@t3tools/contracts/connectRegistry";
import { libraryTreeDigestInput } from "@t3tools/contracts/libraryPortable";
import { RelayApi, RelayClientAuth, RelayClientPrincipal } from "@t3tools/contracts/relay";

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
const makeRelay = (kind: RelayKind, upgradedDb?: RelayDb.RelayDb["Service"]) =>
  Effect.gen(function* () {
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
          expect((yield* call("GET", stalePage, bob)).status).toBe(403);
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

        const { call } = yield* makeRelay("self-hosted", db);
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
        const publisher = { userId: alice.userId, username: `fixture-${alice.userId}` };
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
        yield* db.$client`UPDATE ws_connect_users SET username = 'renamed-alice' WHERE user_id = ${alice.userId}`;
        expect(
          expectOk(
            ConnectRegistryPublishResponse,
            yield* call("POST", publishPath, { ...bob, body: { revision } }),
          ),
        ).toEqual({ revision: published.revision, created: false });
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
          { revisionId: revision.revisionId, sourceEnvironmentId: "team-env", publisher },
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
        expect(pulled.summary).toHaveProperty("publisher", publisher);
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
