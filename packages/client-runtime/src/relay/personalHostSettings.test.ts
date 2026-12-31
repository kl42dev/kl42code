import {
  AuthStandardClientScopes,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type ServerConfig,
} from "@t3tools/contracts";
import { PERSONAL_HOST_SUBJECT_TOKEN_TYPE } from "@t3tools/contracts/personalHostAccess";
import { TEAM_HOST_PERMISSIONS } from "@t3tools/contracts/teamHostAccess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "@effect/vitest";
import { mFallback } from "gt-i18n";

import {
  BearerConnectionProfile,
  type BearerConnectionRegistration,
  type ConnectionCatalogEntry,
} from "../connection/catalog.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  ConnectionBlockedError,
  type NetworkStatus,
  type PreparedConnection,
  RelayConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { TeamHostConnections, type TeamHostTarget } from "../connection/teamHostConnections.ts";
import { ConnectionPersistenceError, type SavedConnection } from "../platform/persistence.ts";
import { ClientPresentation } from "../platform/capabilities.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  connectAccountMembership,
  connectEnvironmentsNotice,
  type ConnectEnvironmentsView,
  createConnectEnvironments,
} from "./connectEnvironments.ts";
import { ManagedRelayDpopSigner } from "./managedRelay.ts";
import { managedRelaySessionAtom, type ManagedRelaySession } from "./managedRelayState.ts";
import {
  createPersonalHostSettings,
  type PersonalHostDirectoryView,
  type PersonalHostRemoval,
} from "./personalHostSettings.ts";
import { wsConnectOriginAtom } from "./wsConnectSession.ts";

const RELAY = "https://relay.example.test";
const RELAY_KEY = "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n";
const HOST_KEY = "h".repeat(43);
const ALL_SCOPES = AuthStandardClientScopes;
const id = EnvironmentId.make;

interface TestHost {
  /** Addresses in the account. */
  readonly origins: ReadonlyArray<string>;
  /** Addresses that answer, with who answers when it is another environment. */
  readonly answers?: Readonly<Record<string, string>>;
  readonly protocol?: number;
  readonly exchange?: number;
}

interface Request {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: string;
}

const REFUSAL = new ConnectionBlockedError({
  reason: "authentication",
  detail: "refused",
  hop: "server",
});

const enrollmentId = (name: string) => `enrollment-${name}`;
const json = (body: unknown, status = 200) => Response.json(body, { status });
const publicDescriptor = (environmentId: string, protocol = ORCHESTRATION_PROTOCOL_VERSION) => ({
  environmentId: id(environmentId),
  label: environmentId,
  platform: { os: "linux" as const, arch: "x64" as const },
  serverVersion: "0.0.0-test",
  orchestrationProtocolVersion: protocol,
  capabilities: { repositoryIdentity: true, personalHostAccess: 1 as const },
});
const record = (name: string, revision: number, status: "pending" | "active" | "disabled") => ({
  environmentId: name,
  enrollmentId: enrollmentId(status === "active" ? name : `${name}-${revision}`),
  revision,
  status,
  challengeExpiresAt: "2026-12-29T12:00:00.000Z",
  relayIssuer: RELAY,
  enrollment: {
    label: name,
    origins: [`https://${name}.example.test`],
    relayIssuer: RELAY,
    relaySigningPublicKey: RELAY_KEY,
    hostKeyThumbprint: HOST_KEY,
  },
});

type TestRecord = Omit<ReturnType<typeof record>, "enrollment"> & {
  readonly enrollment: ReturnType<typeof record>["enrollment"] | null;
};

const share = (name: string, teamName: string): TeamHostTarget => ({
  teamId: teamName,
  teamName,
  multiTeam: true,
  environmentId: id(name),
  enrollmentId: `share-${name}`,
  approvalId: null,
  origins: [`https://${name}.team.test`],
  grantId: `grant-${name}`,
  grantVersion: 1,
  profile: "viewer",
  permissions: TEAM_HOST_PERMISSIONS.viewer,
});

interface HostEnrollment {
  readonly enrollmentId: string;
  readonly ownerAccountId?: string;
  readonly relayIssuer?: string;
}

interface SavedEnvironment {
  readonly url?: string;
  readonly state?: Partial<SupervisorConnectionState>;
  readonly directEndpoints?: ServerConfig["directEndpoints"];
  /** Whether its public descriptor offers personal access. */
  readonly personalHostAccess?: boolean;
  readonly scopes?: ReadonlyArray<string>;
  /** What the host holds itself, which can differ from the account. */
  readonly enrolled?: HostEnrollment;
}

const setup = Effect.fn("TestPersonalHosts.setup")(function* (options: {
  readonly hosts?: Readonly<Record<string, TestHost>>;
  readonly saved?: Readonly<Record<string, SavedEnvironment>>;
  readonly enrollments?: ReadonlyArray<TestRecord>;
  /** What the account's teams share with it. */
  readonly shares?: (typeof TeamHostConnections.Service)["list"];
  readonly requiresHttps?: boolean;
  /** Answers a request before the default server does. */
  readonly respond?: (request: Request) => Response | Promise<Response | undefined> | undefined;
  readonly beforeProof?: (url: string) => Promise<void> | undefined;
  /** Holds a registration where the real registry waits for the environment's lease. */
  readonly beforeCommit?: () => Promise<void> | undefined;
  /** Fails a registration that its guard refused. */
  readonly failedCleanup?: ConnectionPersistenceError;
  /** Fails a registration that its guard accepted. */
  readonly failedSave?: () => Promise<ConnectionPersistenceError>;
  /** Overrides durable snapshot reads from EnvironmentRegistry. */
  readonly savedConnection?: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<SavedConnection, ConnectionPersistenceError>;
}) {
  const requests: Request[] = [];
  const registrations: BearerConnectionRegistration[] = [];
  const replaced: string[] = [];
  const capturedSnapshots = new Map<EnvironmentId, SavedConnection>();
  const proofs: Array<{ readonly url: string; readonly accessToken?: string }> = [];
  const refusedTokens: string[] = [];
  const hosts = Object.entries(options.hosts ?? {});
  const saved = Object.entries(options.saved ?? {});

  const relay = ({ method, url, body }: Request) => {
    const path = url.slice(`${RELAY}/v1/ws-connect/personal-hosts`.length);
    const payload = body === "" ? {} : JSON.parse(body);
    if (path === "" && method === "GET") {
      return json({
        hosts: hosts.map(([name, { origins }]) => ({
          environmentId: name,
          enrollmentId: enrollmentId(name),
          revision: 1,
          label: name,
          origins,
          hostKeyThumbprint: HOST_KEY,
        })),
      });
    }
    if (path === "/enrollments" && method === "GET") {
      return json({ enrollments: options.enrollments ?? [] });
    }
    if (path === "/enrollments") {
      return json({
        environmentId: payload.environmentId,
        enrollmentId: enrollmentId("new"),
        revision: payload.expectedRevision + 1,
        challenge: "relay.challenge.signature",
        challengeExpiresAt: "2026-12-29T12:05:00.000Z",
        relayIssuer: RELAY,
        relaySigningPublicKey: RELAY_KEY,
      });
    }
    if (path.endsWith("/assertions")) {
      return json({
        assertion: `assertion.${payload.environmentId}.signature`,
        expiresAt: "2026-12-29T12:01:00.000Z",
      });
    }
    return json(record("done", 9, path.endsWith("/disable") ? "disabled" : "active"));
  };
  const environment = ({ method, url, body }: Request) => {
    const { origin, pathname } = new URL(url);
    for (const [name, host] of hosts) {
      const answer = host.answers ? host.answers[origin] : host.origins.includes(origin) && name;
      if (!answer) continue;
      if (pathname === "/.well-known/t3/environment") {
        return json(publicDescriptor(answer, host.protocol));
      }
      if (pathname === "/oauth/token") {
        return host.exchange === undefined
          ? json({
              access_token: `token-${name}`,
              issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
              token_type: "DPoP",
              expires_in: 3600,
              scope: ALL_SCOPES.join(" "),
            })
          : json({}, host.exchange);
      }
    }
    const connected = saved.find(([name]) => origin === `https://${name}.saved.test`);
    if (!connected) throw new TypeError("Failed to fetch");
    const [name, { scopes, enrolled }] = connected;
    if (pathname === "/api/auth/session") {
      return json({
        authenticated: true,
        auth: {
          policy: "remote-reachable",
          bootstrapMethods: ["one-time-token"],
          sessionMethods: ["bearer-access-token"],
          sessionCookieName: "t3_session",
        },
        permissions: scopes ?? ALL_SCOPES,
        sessionMethod: "bearer-access-token",
      });
    }
    const enrollment = (
      held: HostEnrollment,
      origins: ReadonlyArray<string> = [`https://${name}.example.test`],
      label = name,
    ) => ({
      environmentId: name,
      ownerAccountId: "owner",
      label,
      relayIssuer: RELAY,
      relaySigningPublicKey: RELAY_KEY,
      origins,
      ...held,
    });
    if (method === "GET") {
      return json({
        enrollment: enrolled ? enrollment(enrolled) : null,
        hostKeyThumbprint: HOST_KEY,
      });
    }
    const payload = JSON.parse(body);
    return pathname.endsWith("/enroll")
      ? json({
          enrollment: enrollment(
            { enrollmentId: enrollmentId("new") },
            payload.origins,
            payload.label,
          ),
          proof: "host.proof.signature",
        })
      : json({ enrollment: null });
  };
  const fetch = (async (input, init) => {
    const bytes = init?.body;
    const request = {
      method: init?.method ?? "GET",
      url: String(input),
      headers: new Headers(init?.headers),
      body: bytes instanceof Uint8Array ? new TextDecoder().decode(bytes) : String(bytes ?? ""),
    };
    requests.push(request);
    const answer = await options.respond?.(request);
    return answer ?? (request.url.startsWith(RELAY) ? relay(request) : environment(request));
  }) satisfies typeof globalThis.fetch;

  const entries = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
    new Map(
      saved.map(([name, { url = `https://${name}.saved.test/` }]) => {
        const connectionId = `bearer:${name}`;
        const base = { environmentId: id(name), label: name, connectionId };
        return [
          id(name),
          {
            target: new BearerConnectionTarget(base),
            profile: Option.some(
              new BearerConnectionProfile({
                ...base,
                httpBaseUrl: url,
                wsBaseUrl: url.replace("http", "ws"),
              }),
            ),
            enabled: true,
          },
        ];
      }),
    ),
  );
  const supervisors = new Map(
    yield* Effect.forEach(saved, ([name, { state, personalHostAccess = true }]) =>
      Effect.gen(function* () {
        const target = new BearerConnectionTarget({
          environmentId: id(name),
          label: name,
          connectionId: `bearer:${name}`,
        });
        const supervisor = EnvironmentSupervisor.of({
          target,
          state: yield* SubscriptionRef.make<SupervisorConnectionState>({
            ...AVAILABLE_CONNECTION_STATE,
            phase: "connected",
            ...state,
          }),
          session: yield* SubscriptionRef.make(Option.some({} as RpcSession)),
          prepared: yield* SubscriptionRef.make(
            Option.some<PreparedConnection>({
              environmentId: id(name),
              label: name,
              httpBaseUrl: `https://${name}.saved.test/`,
              socketUrl: `wss://${name}.saved.test/ws`,
              httpAuthorization: { _tag: "Bearer", token: "saved-token" },
              target,
              descriptor: {
                ...publicDescriptor(name),
                capabilities: {
                  repositoryIdentity: true,
                  ...(personalHostAccess ? { personalHostAccess: 1 as const } : {}),
                },
              },
            }),
          ),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        return [id(name), supervisor] as const;
      }),
    ),
  );
  const supervisorFor = (environmentId: EnvironmentId) =>
    Layer.succeed(EnvironmentSupervisor, supervisors.get(environmentId)!);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      layerRemoteHttpClient(fetch),
      Layer.succeed(ClientPresentation, {
        metadata: { label: "Test phone", deviceType: "mobile" },
      }),
      Layer.succeed(ManagedRelayDpopSigner, {
        thumbprint: Effect.succeed("t".repeat(43)),
        createProof: ({ url, accessToken }) =>
          Effect.promise(async () => {
            await options.beforeProof?.(url);
            proofs.push({ url, ...(accessToken === undefined ? {} : { accessToken }) });
            return `proof-${proofs.length}`;
          }),
      }),
      Layer.mock(TeamHostConnections)({
        list: options.shares ?? Effect.succeed([]),
      }),
      Layer.mock(EnvironmentRegistry)({
        registerTeamHost: (routes) =>
          SubscriptionRef.update(entries, (current) =>
            new Map(current).set(routes[0]!.environmentId, {
              target: routes[0]!,
              profile: Option.none(),
              enabled: true,
            }),
          ).pipe(Effect.as(true)),
        entries,
        networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
        savedConnection: (environmentId) =>
          options.savedConnection
            ? options.savedConnection(environmentId)
            : Effect.gen(function* () {
                if (!(yield* SubscriptionRef.get(entries)).has(environmentId)) return [];
                const existing = capturedSnapshots.get(environmentId);
                if (existing !== undefined) return existing;
                const snapshot: SavedConnection = [
                  {
                    target: new RelayConnectionTarget({
                      environmentId,
                      label: `saved after ${requests.filter(({ method }) => method === "POST").length} requests`,
                    }),
                    profile: undefined,
                    credential: undefined,
                  },
                ];
                capturedSnapshots.set(environmentId, snapshot);
                return snapshot;
              }),
        register: (registration, registering) =>
          Effect.gen(function* () {
            const added = registration as BearerConnectionRegistration;
            yield* Effect.promise(async () => options.beforeCommit?.());
            const current = (yield* SubscriptionRef.get(entries)).get(added.target.environmentId);
            const refused =
              registering?.guard &&
              !(yield* registering
                .guard(current)
                .pipe(Effect.mapError((error) => options.failedCleanup ?? error)));
            if (refused) return false;
            if (options.failedSave) {
              return yield* yield* Effect.promise(options.failedSave);
            }
            registrations.push(added);
            replaced.push(...(registering?.replaces ?? []).map(({ target }) => target.label));
            yield* SubscriptionRef.update(entries, (current) =>
              new Map(current).set(added.target.environmentId, {
                target: added.target,
                profile: Option.some(added.profile),
                enabled: true,
              }),
            );
            return true;
          }),
        run: (environmentId, effect) => Effect.provide(effect, supervisorFor(environmentId)),
        followStream: (environmentId, stream) =>
          supervisors.has(environmentId)
            ? Stream.provide(stream, supervisorFor(environmentId))
            : Stream.never,
      }),
    ),
  );

  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (current) =>
    Effect.sync(() => current.dispose()),
  );
  const session = {
    kind: "ws-connect",
    accountId: "owner",
    registryOrigin: RELAY,
    readAccessToken: () => Effect.succeed("relay-token"),
    onUnauthorized: (token) => {
      refusedTokens.push(token);
    },
    relayData: {
      capabilities: async () => ({ personalHostsV1: true }) as never,
      listMyTeams: () => Promise.reject(new Error("unexpected")),
      invalidateDiscovery: () => {},
      refreshTeamAccess: async () => null,
    },
  } satisfies ManagedRelaySession;
  registry.set(wsConnectOriginAtom, RELAY);
  registry.set(managedRelaySessionAtom, session);

  const catalogAtom = Atom.make((get) => ({
    isReady: true,
    entries: get(entriesAtom),
  }));
  const entriesAtom = Atom.make(yield* SubscriptionRef.get(entries));
  yield* SubscriptionRef.changes(entries).pipe(
    Stream.runForEach((current) => Effect.sync(() => registry.set(entriesAtom, current))),
    Effect.forkScoped({ startImmediately: true }),
  );
  const settings = createPersonalHostSettings(runtime, {
    catalogAtom,
    // The socket's config never carries the personal access capability, as on a real server.
    configAtom: (environmentId) =>
      Atom.make({
        environment: { ...publicDescriptor(environmentId), capabilities: {} },
        directEndpoints: options.saved?.[environmentId]?.directEndpoints,
      } as unknown as ServerConfig),
    requiresHttps: () => options.requiresHttps ?? false,
  });
  yield* AtomRegistry.mount(registry, settings.view);
  const offers = createConnectEnvironments(runtime, { personalHosts: settings, catalogAtom });
  const connectAll = () =>
    settings.connect(
      registry,
      (registry.get(settings.view)?.rows ?? []).map(({ enrollmentId }) => enrollmentId),
    );
  const when = (predicate: (view: PersonalHostDirectoryView) => boolean) =>
    AtomRegistry.toStream(registry, settings.view).pipe(
      Stream.filter((view): view is PersonalHostDirectoryView => view !== null && predicate(view)),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  const checked = when((view) => view.status === "ready" && !view.checking);
  const paths = (origin: string) =>
    requests.flatMap(({ method, url }) =>
      url.startsWith(origin) ? [`${method} ${new URL(url).pathname}`] : [],
    );
  const setConnection = (name: string, state: Partial<SupervisorConnectionState>) =>
    SubscriptionRef.update(supervisors.get(id(name))!.state, (current) => ({
      ...current,
      ...state,
    }));
  return {
    settings,
    offers,
    connectAll,
    entries,
    setConnection,
    registry,
    requests,
    registrations,
    replaced,
    proofs,
    refusedTokens,
    session,
    when,
    checked,
    paths,
  };
});

/** Stops the first matching step until the test releases it. */
function hold<A>(matches: (input: A) => boolean) {
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<undefined>();
  let held = false;
  return {
    reached: Effect.promise(() => reached.promise),
    release: () => released.resolve(undefined),
    step: (input: A): Promise<undefined> | undefined => {
      if (held || !matches(input)) return undefined;
      held = true;
      reached.resolve();
      return released.promise;
    },
  };
}

type TestSetup = Effect.Success<ReturnType<typeof setup>>;
const SESSION_CHANGES = {
  "sign-out": (test: TestSetup) => test.registry.set(managedRelaySessionAtom, null),
  "another account": (test: TestSetup) =>
    test.registry.set(managedRelaySessionAtom, { ...test.session, accountId: "someone-else" }),
  "another relay": (test: TestSetup) =>
    test.registry.set(wsConnectOriginAtom, "https://other.example.test"),
};
const remove = (
  test: TestSetup,
  enrollment: TestRecord,
  mode: PersonalHostRemoval["mode"] = "host",
) =>
  Effect.promise(() =>
    test.settings.removePersonalHost(test.registry, {
      mode,
      accountId: "owner",
      relayOrigin: RELAY,
      environmentId: id(enrollment.environmentId),
      enrollmentId: enrollment.enrollmentId,
      revision: enrollment.revision,
      relayIssuer: RELAY,
    }),
  );
/** The managed environments once their access is known. */
const managed = Effect.fnUntraced(function* (test: TestSetup) {
  yield* AtomRegistry.mount(test.registry, test.settings.management);
  return yield* AtomRegistry.toStream(test.registry, test.settings.management).pipe(
    Stream.filter(
      (rows) => rows.length > 0 && rows.every(({ eligibility }) => eligibility !== "checking"),
    ),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
});

const statuses = (view: PersonalHostDirectoryView) =>
  Object.fromEntries(view.rows.map(({ label, status }) => [label, status]));

describe("personal host settings", () => {
  it.effect("connects every reachable environment that is not saved and reports the rest", () =>
    Effect.gen(function* () {
      const lan = "http://192.168.1.20:3773";
      const test = yield* setup({
        hosts: {
          studio: {
            origins: ["https://studio.example.test", lan],
            answers: { [lan]: "studio" },
          },
          air: { origins: ["https://air.example.test"] },
          asleep: { origins: ["https://asleep.example.test"], answers: {} },
          swapped: {
            origins: ["https://swapped.example.test"],
            answers: { "https://swapped.example.test": "someone-else" },
          },
          old: { origins: ["https://old.example.test"], protocol: 0 },
          refusing: { origins: ["https://refusing.example.test"], exchange: 401 },
        },
        saved: { air: {} },
      });
      const view = yield* test.checked;
      expect(statuses(view)).toEqual({
        studio: "reachable",
        air: "already-saved",
        asleep: "unreachable",
        swapped: "wrong-host",
        old: "incompatible",
        refusing: "reachable",
      });
      expect(view.rows[0]!.origin).toBe(lan);
      for (const { url, headers } of test.requests) {
        if (url.startsWith(RELAY)) continue;
        expect([headers.has("authorization"), headers.has("dpop"), headers.has("cookie")]).toEqual([
          false,
          false,
          false,
        ]);
      }

      const results = yield* Effect.promise(() => test.connectAll());
      expect(results.map(({ label, status, error }) => [label, status, error?.reason])).toEqual([
        ["studio", "connected", undefined],
        ["air", "already-saved", undefined],
        ["asleep", "unreachable", "unreachable"],
        ["swapped", "failed", "wrong-host"],
        ["old", "failed", "incompatible"],
        ["refusing", "failed", "host-refused"],
      ]);
      const after = yield* test.when(({ rows }) => rows[0]?.status === "already-saved");
      expect(after.rows.some(({ connecting }) => connecting)).toBe(false);

      // A saved environment gets no second device session.
      expect(test.paths(RELAY).filter((path) => path.endsWith("/assertions"))).toEqual([
        "POST /v1/ws-connect/personal-hosts/enrollment-studio/assertions",
        "POST /v1/ws-connect/personal-hosts/enrollment-refusing/assertions",
      ]);
      expect(test.proofs).toContainEqual({
        url: `${RELAY}/v1/ws-connect/personal-hosts/enrollment-studio/assertions`,
        accessToken: "relay-token",
      });
      expect(test.proofs).toContainEqual({ url: `${lan}/oauth/token` });
      const exchange = test.requests.find(({ url }) => url === `${lan}/oauth/token`)!;
      expect(exchange.headers.get("dpop")).toMatch(/^proof-/u);
      const form = new URLSearchParams(exchange.body);
      expect(form.get("subject_token_type")).toBe(PERSONAL_HOST_SUBJECT_TOKEN_TYPE);
      expect(form.get("subject_token")).toBe("assertion.studio.signature");
      expect(form.get("client_label")).toBe("Test phone");
      expect(form.has("scope")).toBe(false);
      expect(test.registrations).toHaveLength(1);
      expect(test.registrations[0]).toMatchObject({
        target: { environmentId: "studio", connectionId: `bearer:studio:${lan}` },
        profile: { httpBaseUrl: `${lan}/`, wsBaseUrl: "ws://192.168.1.20:3773/" },
        credential: { _tag: "DpopConnectionCredential", accessToken: "token-studio" },
      });
    }),
  );

  it.effect("offers what this device lacks, once each, and adds only what was chosen", () =>
    Effect.gen(function* () {
      const test = yield* setup({
        hosts: {
          studio: { origins: ["https://studio.example.test"] },
          air: { origins: ["https://air.example.test"] },
          saved: { origins: ["https://saved.example.test"] },
          asleep: { origins: ["https://asleep.example.test"], answers: {} },
        },
        saved: { saved: {}, savedShare: {} },
        enrollments: [record("asleep", 3, "active")],
        shares: Effect.succeed([
          share("studio", "Design"),
          share("build", "Design"),
          share("build", "Web"),
          share("lab", "Web"),
          share("savedShare", "Web"),
        ]),
      });
      const offered = (names: ReadonlyArray<string>) =>
        AtomRegistry.toStream(test.registry, test.offers.view).pipe(
          Stream.filter(
            (view) =>
              view?.checking === false &&
              view.rows.map((r) => r.environmentId).join() === names.join(),
          ),
          Stream.runHead,
          Effect.map((view) => Option.getOrThrow(view)!.rows),
        );
      const rows = yield* offered(["studio", "air", "asleep", "build", "lab"]);
      expect(rows.map(({ teams, ready }) => [teams, ready])).toEqual([
        [[], true],
        [[], true],
        [[], false],
        [["Design", "Web"], true],
        [["Web"], true],
      ]);
      expect(rows[2]!.own?.accountRemoval).toMatchObject({ mode: "account-only", revision: 3 });

      for (const name of ["air", "asleep", "lab"]) test.offers.toggle(test.registry, id(name));
      expect(yield* Effect.promise(() => test.offers.add(test.registry))).toEqual(["asleep"]);
      const left = yield* offered(["air", "asleep", "lab"]);
      // Trying again adds what failed and nothing that was left out.
      expect(left.filter(({ chosen }) => chosen).map(({ label }) => label)).toEqual(["asleep"]);
      const saved = yield* SubscriptionRef.get(test.entries);
      expect(saved.size).toBe(4);
      expect(saved.get(id("studio"))?.target._tag).toBe("BearerConnectionTarget");
      expect(saved.get(id("build"))?.target).toMatchObject({ teamName: "Design" });
    }),
  );

  /** Holds the sign-in to studio, which the host then refuses. */
  const startAdding = Effect.fn("TestConnectEnvironments.startAdding")(function* () {
    const signIn = hold<Request>(({ url }) => url === "https://studio.example.test/oauth/token");
    const test = yield* setup({
      hosts: {
        studio: { origins: ["https://studio.example.test"], exchange: 403 },
        air: { origins: ["https://air.example.test"] },
      },
      respond: signIn.step,
    });
    const settled = AtomRegistry.toStream(test.registry, test.offers.view).pipe(
      Stream.filter((view) => view?.checking === false),
      Stream.runHead,
    );
    yield* AtomRegistry.mount(test.registry, test.offers.view);
    yield* settled;
    test.offers.toggle(test.registry, id("air"));
    const added = test.offers.add(test.registry);
    yield* signIn.reached;
    const state = () => {
      const view = test.registry.get(test.offers.view)!;
      return [view.adding, ...view.rows.filter((row) => row.chosen).map((row) => row.label)];
    };
    return { ...test, settled, state, signIn, added: Effect.promise(() => added) };
  });

  it.effect("accepts no other choice and no second add while one runs", () =>
    Effect.gen(function* () {
      const { registry, offers, requests, state, signIn, added } = yield* startAdding();
      const before = requests.length;
      offers.toggle(registry, id("studio"));
      offers.toggle(registry, id("air"));
      expect(state()).toEqual([true, "studio"]);
      expect(yield* Effect.promise(() => offers.add(registry))).toBeNull();
      expect(requests).toHaveLength(before);
      signIn.release();
      expect(yield* added).toEqual(["studio"]);
      expect(state()).toEqual([false, "studio"]);
    }),
  );

  it.effect("leaves another account's choice alone when an earlier add finishes", () =>
    Effect.gen(function* () {
      const test = yield* startAdding();
      SESSION_CHANGES["another account"](test);
      yield* test.settled;
      test.offers.toggle(test.registry, id("studio"));
      expect(test.state()).toEqual([false, "air"]);
      test.signIn.release();
      expect(yield* test.added).toBeNull();
      expect(test.state()).toEqual([false, "air"]);
    }),
  );

  it.effect("offers no share while the account's own environments are unknown", () =>
    Effect.gen(function* () {
      let refuse = true;
      const listing = hold<Request>(
        ({ method, url }) => method === "GET" && url.endsWith("/ws-connect/personal-hosts"),
      );
      const test = yield* setup({
        hosts: { studio: { origins: ["https://studio.example.test"] } },
        shares: Effect.succeed([share("studio", "Design"), share("build", "Design")]),
        respond: async (request) => {
          await listing.step(request);
          return refuse && request.url.endsWith("/ws-connect/personal-hosts")
            ? json({}, 503)
            : undefined;
        },
      });
      const next = (done: (view: ConnectEnvironmentsView) => boolean) =>
        AtomRegistry.toStream(test.registry, test.offers.view).pipe(
          Stream.filter((view): view is ConnectEnvironmentsView => view !== null && done(view)),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
      yield* AtomRegistry.mount(test.registry, test.offers.view);
      yield* listing.reached;
      yield* AtomRegistry.toStream(test.registry, test.offers.shares).pipe(
        Stream.takeUntil((shares) => shares?.status === "ready"),
        Stream.runDrain,
      );
      expect(test.registry.get(test.offers.view)).toMatchObject({ status: "loading", rows: [] });
      listing.release();
      expect((yield* next(({ status }) => status === "failed")).rows).toEqual([]);

      refuse = false;
      yield* Effect.promise(() => test.offers.refresh(test.registry));
      const { rows } = yield* next(({ checking }) => !checking);
      expect(rows.map(({ label, teams }) => [label, teams])).toEqual([
        ["studio", []],
        ["build.team.test", ["Design"]],
      ]);
    }),
  );

  it.effect("does not take a relay that cannot list shares for an account without any", () =>
    Effect.gen(function* () {
      const test = yield* setup({
        hosts: { studio: { origins: ["https://studio.example.test"] } },
        shares: Effect.fail(
          new ConnectionBlockedError({ reason: "unsupported", detail: "old", hop: "relay" }),
        ),
      });
      const view = yield* AtomRegistry.toStream(test.registry, test.offers.view).pipe(
        Stream.filter((current) => current?.checking === false),
        Stream.runHead,
        Effect.map((current) => Option.getOrThrow(current)!),
      );
      // The mobile app deletes saved choices that a finished listing does not name.
      expect(test.registry.get(test.offers.shares)?.status).toBe("unsupported");
      expect(view.rows.map(({ label }) => label)).toEqual(["studio"]);
      expect(connectEnvironmentsNotice(view, mFallback)).toBe(
        "This relay cannot list shared environments.",
      );
    }),
  );

  it.effect("finishes a refresh once every environment has answered", () =>
    Effect.gen(function* () {
      let refreshing = false;
      const answer = hold<Request>(({ url }) => refreshing && url.startsWith("https://studio."));
      const test = yield* setup({
        hosts: { studio: { origins: ["https://studio.example.test"] } },
        respond: answer.step,
      });
      yield* test.checked;
      refreshing = true;
      let finished = false;
      const refresh = Promise.resolve(test.settings.refresh(test.registry)).then(() => {
        finished = true;
      });
      yield* answer.reached;
      expect(test.registry.get(test.settings.view)?.checking).toBe(true);
      expect(finished).toBe(false);
      answer.release();
      yield* Effect.promise(() => refresh);
      expect(test.registry.get(test.settings.view)?.checking).toBe(false);
    }),
  );

  it.effect("asks an HTTPS page's environments only over HTTPS", () =>
    Effect.gen(function* () {
      const test = yield* setup({
        requiresHttps: true,
        hosts: {
          plain: { origins: ["http://192.168.1.20:3773"] },
          both: { origins: ["http://192.168.1.21:3773", "https://both.example.test"] },
        },
      });
      const view = yield* test.checked;
      expect(statuses(view)).toEqual({ plain: "mixed-content", both: "reachable" });
      expect(view.rows[1]!.origin).toBe("https://both.example.test");
      expect(test.requests.filter(({ url }) => url.startsWith("http:"))).toEqual([]);
    }),
  );

  it.effect.each([
    { code: "personal_host_auth_invalid", reason: "signed-out", refused: ["relay-token"] },
    { code: "personal_host_proof_invalid", reason: "proof-failed", refused: [] },
  ])("ends the relay session only when the relay says so: $code", ({ code, reason, refused }) =>
    Effect.gen(function* () {
      const test = yield* setup({
        hosts: { studio: { origins: ["https://studio.example.test"] } },
        respond: ({ url }) => (url.endsWith("/assertions") ? json({ code }, 401) : undefined),
      });
      yield* test.checked;
      const result = yield* Effect.promise(() =>
        test.settings.connectOne(test.registry, enrollmentId("studio")),
      );
      expect(result?.error?.reason).toBe(reason);
      expect(test.refusedTokens).toEqual(refused);
    }),
  );

  it.effect("signs in again to a saved environment only after it refused this device", () =>
    Effect.gen(function* () {
      const test = yield* setup({
        hosts: { studio: { origins: ["https://studio.example.test"] } },
        saved: { studio: { state: { phase: "blocked", lastFailure: REFUSAL } } },
      });
      const view = yield* test.when(({ rows }) => rows[0]?.signInAgain === true);
      expect(view.rows[0]!.status).toBe("already-saved");
      const [all] = yield* Effect.promise(() => test.connectAll());
      expect(all?.status).toBe("already-saved");
      expect(test.registrations).toHaveLength(0);
      const one = yield* Effect.promise(() =>
        test.settings.connectOne(test.registry, enrollmentId("studio")),
      );
      expect(one?.status).toBe("connected");
      expect(test.registrations).toHaveLength(1);
      expect(test.replaced).toEqual(["saved after 0 requests"]);
    }),
  );

  it.effect("keeps a saved session that was accepted again while signing in", () =>
    Effect.gen(function* () {
      const exchange = hold<Request>(({ url }) => url.endsWith("/oauth/token"));
      const test = yield* setup({
        hosts: { studio: { origins: ["https://studio.example.test"] } },
        saved: { studio: { state: { phase: "blocked", lastFailure: REFUSAL } } },
        respond: exchange.step,
      });
      yield* test.when(({ rows }) => rows[0]?.signInAgain === true);
      const signingIn = test.settings.connectOne(test.registry, enrollmentId("studio"));
      yield* exchange.reached;
      yield* test.setConnection("studio", { phase: "connected", lastFailure: null });
      yield* test.when(({ rows }) => rows[0]?.signInAgain === false);
      exchange.release();
      expect((yield* Effect.promise(() => signingIn))?.status).toBe("already-saved");
      expect(test.registrations).toHaveLength(0);
    }),
  );

  it.effect.each([
    { change: "another address", connectionId: "bearer:again", held: "/oauth/token", exchanged: 1 },
    { change: "another address", connectionId: "bearer:again", held: "/assertions", exchanged: 0 },
    {
      change: "the same address",
      connectionId: "bearer:studio",
      held: "/oauth/token",
      exchanged: 1,
    },
  ])(
    "does not sign in over a connection saved again at $change while $held was asked",
    ({ connectionId, held, exchanged }) =>
      Effect.gen(function* () {
        const step = hold<Request>(({ url }) => url.endsWith(held));
        const test = yield* setup({
          hosts: { studio: { origins: ["https://studio.example.test"] } },
          saved: { studio: { state: { phase: "blocked", generation: 1, lastFailure: REFUSAL } } },
          respond: step.step,
        });
        yield* test.when(({ rows }) => rows[0]?.signInAgain === true);
        const signingIn = test.settings.connectOne(test.registry, enrollmentId("studio"));
        yield* step.reached;
        yield* SubscriptionRef.update(test.entries, (current) => {
          const saved = current.get(id("studio"))!;
          const target = new BearerConnectionTarget({
            environmentId: id("studio"),
            label: "studio",
            connectionId,
          });
          return new Map(current).set(id("studio"), { ...saved, target });
        });
        yield* test.setConnection("studio", {
          generation: connectionId === "bearer:studio" ? 1 : 2,
          lastFailure: new ConnectionBlockedError({
            reason: "authentication",
            detail: "refused again",
            hop: "server",
          }),
        });
        step.release();
        expect((yield* Effect.promise(() => signingIn))?.status).toBe("already-saved");
        expect(test.registrations).toHaveLength(0);
        expect(test.requests.filter(({ url }) => url.endsWith("/oauth/token"))).toHaveLength(
          exchanged,
        );
      }),
  );

  it.effect("says when what a refused registration wrote could not be deleted", () =>
    Effect.gen(function* () {
      const commit = hold<void>(() => true);
      const test = yield* setup({
        hosts: { studio: { origins: ["https://studio.example.test"] } },
        beforeCommit: commit.step,
        failedCleanup: new ConnectionPersistenceError({
          operation: "discard-connection",
          message: "The store stopped accepting writes.",
        }),
      });
      yield* test.checked;
      const connecting = test.connectAll();
      yield* commit.reached;
      SESSION_CHANGES["sign-out"](test);
      commit.release();
      const [result] = yield* Effect.promise(() => connecting);
      expect(result?.error?.reason).toBe("cleanup-failed");
    }),
  );

  it.effect.each([
    {
      token: "the signed-in account's",
      stale: false,
      reason: "signed-out",
      refused: ["relay-token"],
    },
    { token: "an earlier account's", stale: true, reason: "session-changed", refused: [] },
  ])("treats a late 401 for $token token as $reason", ({ stale, reason, refused }) =>
    Effect.gen(function* () {
      const disabling = hold<Request>(({ url }) => url.endsWith("/disable"));
      const studio = record("studio", 3, "active");
      const test = yield* setup({
        enrollments: [studio],
        respond: (request) =>
          disabling.step(request)?.then(() => json({ code: "personal_host_auth_invalid" }, 401)),
      });
      yield* test.checked;
      const removing = yield* Effect.forkChild(remove(test, studio, "account-only"), {
        startImmediately: true,
      });
      yield* disabling.reached;
      if (stale) SESSION_CHANGES["another account"](test);
      disabling.release();
      expect((yield* Fiber.join(removing))?.reason).toBe(reason);
      expect(test.refusedTokens).toEqual(refused);
    }),
  );

  it.effect.each([
    { step: "token exchange", change: "another account" },
    { step: "queued registration", change: "sign-out" },
    { step: "queued registration", change: "another account" },
    { step: "queued registration", change: "another relay" },
  ] as const)("saves nothing after $change during the $step", ({ step, change }) =>
    Effect.gen(function* () {
      const exchange = hold<Request>(({ url }) => url.endsWith("/oauth/token"));
      const commit = hold<void>(() => true);
      const held = step === "token exchange" ? exchange : commit;
      const test = yield* setup({
        hosts: { studio: { origins: ["https://studio.example.test"] } },
        ...(held === exchange ? { respond: exchange.step } : { beforeCommit: commit.step }),
      });
      yield* test.checked;
      const connecting = test.connectAll();
      yield* held.reached;
      SESSION_CHANGES[change](test);
      held.release();
      const [result] = yield* Effect.promise(() => connecting);
      expect(result?.error?.reason).toBe("session-changed");
      expect(test.registrations).toHaveLength(0);
    }),
  );

  it.effect.each([
    { failed: "register-connection", during: "nothing else", reason: "save-failed" },
    { failed: "register-connection", during: "sign-out", reason: "session-changed" },
    { failed: "discard-connection", during: "nothing else", reason: "cleanup-failed" },
    { failed: "discard-connection", during: "another account", reason: "cleanup-failed" },
  ] as const)(
    "reports a save that ended with a failed $failed and $during as $reason",
    ({ failed, during, reason }) =>
      Effect.gen(function* () {
        const saving = hold<void>(() => true);
        const test = yield* setup({
          hosts: { studio: { origins: ["https://studio.example.test"] } },
          failedSave: async () => {
            await saving.step();
            return new ConnectionPersistenceError({
              operation: failed,
              message: "The store stopped accepting writes.",
            });
          },
        });
        yield* test.checked;
        const connecting = test.connectAll();
        yield* saving.reached;
        if (during !== "nothing else") SESSION_CHANGES[during](test);
        saving.release();
        const [result] = yield* Effect.promise(() => connecting);
        expect(result).toMatchObject({ status: "failed", error: { reason } });
      }),
  );

  it.effect.each([
    { action: "Connect all", saved: {}, outcome: ["already-saved", undefined] },
    {
      action: "Sign in again",
      saved: { studio: { state: { phase: "blocked", lastFailure: REFUSAL } } },
      outcome: ["failed", "changed-elsewhere"],
    },
  ] as const)("leaves a connection another tab saved during $action", ({ saved, outcome }) =>
    Effect.gen(function* () {
      const test = yield* setup({
        hosts: { studio: { origins: ["https://studio.example.test"] } },
        saved,
        failedSave: async () =>
          new ConnectionPersistenceError({
            operation: "saved-connection-changed",
            message: "Another tab saved it.",
          }),
      });
      if ("studio" in saved) yield* test.when(({ rows }) => rows[0]?.signInAgain === true);
      else yield* test.checked;
      const result = yield* Effect.promise(() =>
        test.settings.connectOne(test.registry, enrollmentId("studio")),
      );
      expect([result?.status, result?.error?.reason]).toEqual(outcome);
      expect(test.registrations).toHaveLength(0);
    }),
  );

  it.effect.each([
    { name: "reachable", answers: undefined },
    { name: "unreachable", answers: {} },
  ] as const)(
    "skips probing and token exchange when another tab already saved a $name environment",
    ({ answers }) =>
      Effect.gen(function* () {
        const test = yield* setup({
          hosts: {
            studio: {
              origins: ["https://studio.example.test"],
              ...(answers === undefined ? {} : { answers }),
            },
          },
          savedConnection: () =>
            Effect.fail(
              new ConnectionPersistenceError({
                operation: "saved-connection-changed",
                message: "Another tab saved it.",
              }),
            ),
        });
        yield* test.checked;
        const before = test.requests.length;

        const firstBatch = yield* Effect.promise(() => test.connectAll());
        const secondBatch = yield* Effect.promise(() => test.connectAll());
        const one = yield* Effect.promise(() =>
          test.settings.connectOne(test.registry, enrollmentId("studio")),
        );

        for (const result of [...firstBatch, ...secondBatch, one]) {
          expect(result).toMatchObject({ status: "already-saved", error: null });
        }
        expect(test.requests.slice(before)).toEqual([]);
        expect(test.registrations).toHaveLength(0);
      }),
  );

  it.effect(
    "stops before token exchange when another tab saves during discovery or proof signing",
    () =>
      Effect.gen(function* () {
        let savedElsewhere = false;
        const test = yield* setup({
          hosts: { studio: { origins: ["https://studio.example.test"] } },
          beforeProof: async (url) => {
            if (url.endsWith("/oauth/token")) savedElsewhere = true;
          },
          savedConnection: () =>
            savedElsewhere
              ? Effect.fail(
                  new ConnectionPersistenceError({
                    operation: "saved-connection-changed",
                    message: "Another tab saved it.",
                  }),
                )
              : Effect.succeed([]),
        });
        yield* test.checked;
        const [result] = yield* Effect.promise(() => test.connectAll());
        expect(result).toMatchObject({ status: "already-saved", error: null });
        expect(test.requests.filter(({ url }) => url.endsWith("/oauth/token"))).toEqual([]);
        expect(test.registrations).toHaveLength(0);
      }),
  );

  it.effect("reports a storage read failure during add-only preflight as save-failed", () =>
    Effect.gen(function* () {
      const test = yield* setup({
        hosts: { studio: { origins: ["https://studio.example.test"] } },
        savedConnection: () =>
          Effect.fail(
            new ConnectionPersistenceError({
              operation: "register-connection",
              message: "Storage unavailable.",
            }),
          ),
      });
      yield* test.checked;
      const before = test.requests.length;
      const [result] = yield* Effect.promise(() => test.connectAll());
      expect(result).toMatchObject({ status: "failed", error: { reason: "save-failed" } });
      expect(test.requests.slice(before)).toEqual([]);
      expect(test.registrations).toHaveLength(0);
    }),
  );

  it.effect.each(["sign-out", "another account", "another relay"] as const)(
    "sends no token exchange after %s during the final storage check",
    (change) =>
      Effect.gen(function* () {
        const secondRead = hold<void>(() => true);
        let reads = 0;
        const test = yield* setup({
          hosts: { studio: { origins: ["https://studio.example.test"] } },
          savedConnection: () =>
            Effect.gen(function* () {
              if (++reads === 2) yield* Effect.promise(async () => secondRead.step());
              return [];
            }),
        });
        yield* test.checked;
        const connecting = test.connectAll();
        yield* secondRead.reached;
        SESSION_CHANGES[change](test);
        secondRead.release();
        const [result] = yield* Effect.promise(() => connecting);
        expect(result?.error?.reason).toBe("session-changed");
        expect(test.requests.filter(({ url }) => url.endsWith("/oauth/token"))).toEqual([]);
        expect(test.registrations).toHaveLength(0);
      }),
  );

  it.effect(
    "sends no token exchange when a refused session recovers during the final storage check",
    () =>
      Effect.gen(function* () {
        const secondRead = hold<void>(() => true);
        const snapshot: SavedConnection = [
          {
            target: new RelayConnectionTarget({ environmentId: id("studio"), label: "studio" }),
            profile: undefined,
            credential: undefined,
          },
        ];
        let reads = 0;
        const test = yield* setup({
          hosts: { studio: { origins: ["https://studio.example.test"] } },
          saved: { studio: { state: { phase: "blocked", lastFailure: REFUSAL } } },
          savedConnection: () =>
            Effect.gen(function* () {
              if (++reads === 2) yield* Effect.promise(async () => secondRead.step());
              return snapshot;
            }),
        });
        yield* test.when(({ rows }) => rows[0]?.signInAgain === true);
        const signingIn = test.settings.connectOne(test.registry, enrollmentId("studio"));
        yield* secondRead.reached;
        yield* test.setConnection("studio", { phase: "connected", lastFailure: null });
        yield* test.when(({ rows }) => rows[0]?.signInAgain === false);
        secondRead.release();
        const result = yield* Effect.promise(() => signingIn);
        expect(result).toMatchObject({ status: "already-saved", error: null });
        expect(test.requests.filter(({ url }) => url.endsWith("/oauth/token"))).toEqual([]);
        expect(test.registrations).toHaveLength(0);
      }),
  );

  it.effect("still reports what was saved before the owner signed out", () =>
    Effect.gen(function* () {
      const exchange = hold<Request>(({ url }) => url === "https://air.example.test/oauth/token");
      const test = yield* setup({
        hosts: {
          studio: { origins: ["https://studio.example.test"] },
          air: { origins: ["https://air.example.test"] },
        },
        respond: exchange.step,
      });
      yield* test.checked;
      const connecting = test.connectAll();
      yield* exchange.reached;
      yield* test.when(({ rows }) => rows[0]?.status === "already-saved");
      SESSION_CHANGES["sign-out"](test);
      exchange.release();
      const results = yield* Effect.promise(() => connecting);
      expect(results.map(({ status, error }) => [status, error?.reason])).toEqual([
        ["connected", undefined],
        ["failed", "session-changed"],
      ]);
    }),
  );

  it.effect("sends no assertion request once the account changed while its proof was signed", () =>
    Effect.gen(function* () {
      const proof = hold<string>((url) => url.endsWith("/assertions"));
      const test = yield* setup({
        hosts: { studio: { origins: ["https://studio.example.test"] } },
        beforeProof: proof.step,
      });
      yield* test.checked;
      const connecting = test.connectAll();
      yield* proof.reached;
      SESSION_CHANGES["another relay"](test);
      proof.release();
      const [result] = yield* Effect.promise(() => connecting);
      expect(result?.error?.reason).toBe("session-changed");
      expect(test.requests.filter(({ method }) => method === "POST")).toEqual([]);
    }),
  );

  it.effect.each([
    { held: "GET /api/connect/personal-host", change: "sign-out", sent: [] },
    { held: "GET /api/connect/personal-host", change: "another account", sent: [] },
    { held: "GET /api/connect/personal-host", change: "another relay", sent: [] },
    {
      held: "POST /v1/ws-connect/personal-hosts/enrollment-studio/disable",
      change: "sign-out",
      sent: ["/unenroll", "/disable"],
    },
  ] as const)(
    "stops a removal and reports it as stale after $change during $held",
    ({ held, change, sent }) =>
      Effect.gen(function* () {
        const step = hold<Request>(
          ({ method, url }) => `${method} ${new URL(url).pathname}` === held,
        );
        const studio = record("studio", 3, "active");
        const test = yield* setup({
          saved: { studio: { enrolled: studio } },
          enrollments: [studio],
          respond: step.step,
        });
        yield* test.checked;
        const removing = yield* Effect.forkChild(remove(test, studio), { startImmediately: true });
        yield* step.reached;
        SESSION_CHANGES[change](test);
        step.release();
        expect((yield* Fiber.join(removing))?.reason).toBe("session-changed");
        expect(
          test.requests
            .filter(({ method }) => method === "POST")
            .map(({ url }) => url.slice(url.lastIndexOf("/"))),
        ).toEqual(sent);
      }),
  );

  it.effect("reports an enrollment as stale when its owner signed out before it completed", () =>
    Effect.gen(function* () {
      const completion = hold<Request>(({ url }) => url.endsWith("/complete"));
      const test = yield* setup({ saved: { studio: {} }, respond: completion.step });
      yield* test.checked;
      const enrolling = test.settings.enroll(test.registry, {
        environmentId: id("studio"),
        label: "Studio",
        addresses: "https://a.test",
      });
      yield* completion.reached;
      SESSION_CHANGES["sign-out"](test);
      completion.release();
      expect((yield* Effect.promise(() => enrolling))?.reason).toBe("session-changed");
    }),
  );

  it.effect("opens one session per environment when it is enrolled again meanwhile", () =>
    Effect.gen(function* () {
      const exchange = hold<Request>(({ url }) => url.endsWith("/oauth/token"));
      let listed = enrollmentId("studio");
      const test = yield* setup({
        hosts: { studio: { origins: ["https://studio.example.test"] } },
        respond: ({ method, url, ...request }) =>
          method === "GET" && url === `${RELAY}/v1/ws-connect/personal-hosts`
            ? json({
                hosts: [
                  {
                    environmentId: "studio",
                    enrollmentId: listed,
                    revision: 1,
                    label: "studio",
                    origins: ["https://studio.example.test"],
                    hostKeyThumbprint: HOST_KEY,
                  },
                ],
              })
            : exchange.step({ method, url, ...request }),
      });
      yield* test.checked;
      const first = test.connectAll();
      yield* exchange.reached;
      listed = "enrollment-again";
      test.settings.refresh(test.registry);
      const again = yield* test.when(
        ({ rows, checking }) => !checking && rows[0]?.enrollmentId === "enrollment-again",
      );
      expect(again.rows[0]!.connecting).toBe(true);
      expect(
        yield* Effect.promise(() => test.settings.connectOne(test.registry, "enrollment-again")),
      ).toBeNull();
      exchange.release();
      const [stale] = yield* Effect.promise(() => first);
      expect(stale?.error?.reason).toBe("enrollment-changed");
      expect(test.registrations).toHaveLength(0);

      const retried = yield* Effect.promise(() => test.connectAll());
      expect(retried.map(({ status }) => status)).toEqual(["connected"]);
      expect(test.registrations).toHaveLength(1);
    }),
  );

  it.effect("lets a later successful check replace an unreachable result, not a refusal", () =>
    Effect.gen(function* () {
      let offline = false;
      const test = yield* setup({
        hosts: {
          studio: { origins: ["https://studio.example.test"] },
          refusing: { origins: ["https://refusing.example.test"], exchange: 401 },
        },
        respond: ({ url }) => {
          if (offline && url.startsWith("https://studio.example.test")) {
            throw new TypeError("Failed to fetch");
          }
          return undefined;
        },
      });
      const reasons = (view: PersonalHostDirectoryView) =>
        view.rows.map(({ status, error }) => [status, error?.reason]);
      yield* test.checked;
      offline = true;
      yield* Effect.promise(() => test.connectAll());
      offline = false;
      expect(reasons(test.registry.get(test.settings.view)!)).toEqual([
        ["reachable", "unreachable"],
        ["reachable", "host-refused"],
      ]);
      yield* Effect.promise(() => test.settings.refresh(test.registry));
      expect(reasons(yield* test.checked)).toEqual([
        ["reachable", undefined],
        ["reachable", "host-refused"],
      ]);
    }),
  );

  it.effect("enrolls with the newest revision and asks again for a lost relay reply", () =>
    Effect.gen(function* () {
      let lost = false;
      const test = yield* setup({
        saved: { studio: {} },
        enrollments: [record("studio", 4, "active"), record("studio", 7, "disabled")],
        respond: ({ url }) => {
          if (!url.endsWith("/complete") || lost) return undefined;
          lost = true;
          return json({ code: "personal_host_internal" }, 500);
        },
      });
      yield* test.checked;
      const origins = ["https://b.example.test", "http://100.90.1.2:3773"];
      const error = yield* Effect.promise(() =>
        test.settings.enroll(test.registry, {
          environmentId: id("studio"),
          label: " Studio ",
          addresses: origins.join("\n"),
        }),
      );
      expect(error).toBeNull();
      const body = (path: string) =>
        test.requests
          .filter(({ method, url }) => method === "POST" && url.endsWith(path))
          .map((request) => JSON.parse(request.body));
      expect(body("/personal-hosts/enrollments")).toEqual([
        { environmentId: "studio", expectedRevision: 7 },
      ]);
      expect(body("/personal-host/enroll")).toEqual([
        {
          challenge: "relay.challenge.signature",
          relayIssuer: RELAY,
          relaySigningPublicKey: RELAY_KEY,
          origins,
          label: "Studio",
        },
      ]);
      const completion = {
        expectedRevision: 8,
        proof: "host.proof.signature",
        reviewedHostKeyThumbprint: HOST_KEY,
        reviewedOrigins: origins,
        reviewedLabel: "Studio",
      };
      expect(body("/complete")).toEqual([completion, completion]);
    }),
  );

  it.effect("sends nothing for an address that other devices could not use", () =>
    Effect.gen(function* () {
      const test = yield* setup({ saved: { studio: {} } });
      yield* test.checked;
      const error = yield* Effect.promise(() =>
        test.settings.enroll(test.registry, {
          environmentId: id("studio"),
          label: "studio",
          addresses: "http://public.example.test",
        }),
      );
      expect(error?.reason).toBe("invalid-details");
      expect(test.requests.filter(({ method }) => method === "POST")).toEqual([]);
    }),
  );

  it.effect(
    "offers what this device may do in each environment, with addresses others can use",
    () =>
      Effect.gen(function* () {
        const admin = ["access:write", "relay:write"];
        const test = yield* setup({
          saved: {
            studio: {
              url: "http://127.0.0.1:3773/",
              directEndpoints: [
                { kind: "lan", httpBaseUrl: "http://192.168.1.20:3773/" },
                { kind: "tailnet", httpBaseUrl: "http://100.90.1.2:3773/" },
              ] as unknown as NonNullable<ServerConfig["directEndpoints"]>,
            },
            active: {},
            older: { personalHostAccess: false },
            paused: { personalHostAccess: false },
            admin: { scopes: admin },
            limited: { scopes: ["orchestration:read"] },
            offline: { state: { phase: "backoff" } },
          },
          enrollments: [
            record("active", 2, "active"),
            record("paused", 2, "active"),
            record("admin", 2, "active"),
            record("offline", 2, "active"),
            record("limited", 1, "disabled"),
          ],
        });
        const rows = yield* managed(test);
        expect(
          rows.map(({ label, eligibility, removal }) => [label, eligibility, removal?.mode]),
        ).toEqual([
          ["studio", "eligible", undefined],
          ["active", "eligible", "host"],
          ["older", "update-required", undefined],
          ["paused", "update-required", "host"],
          ["admin", "no-access", "host"],
          ["limited", "no-access", undefined],
          ["offline", "disconnected", "account-only"],
        ]);
        expect(rows[0]!.suggested.origins).toEqual([
          "http://192.168.1.20:3773",
          "http://100.90.1.2:3773",
        ]);
      }),
  );

  it.effect("ends an enrollment that only the environment still holds, if it is this owner's", () =>
    Effect.gen(function* () {
      const enrollments = [record("partial", 1, "pending"), record("removed", 4, "disabled")];
      const other = "https://other.example.test";
      const test = yield* setup({
        saved: {
          partial: { enrolled: { enrollmentId: "enrollment-partial" }, scopes: ALL_SCOPES },
          removed: { enrolled: { enrollmentId: "enrollment-removed" } },
          taken: { enrolled: { enrollmentId: "enrollment-taken", ownerAccountId: "bob" } },
          moved: { enrolled: { enrollmentId: "enrollment-moved", relayIssuer: other } },
        },
        enrollments,
      });
      yield* managed(test);
      const rows = yield* AtomRegistry.toStream(test.registry, test.settings.management).pipe(
        Stream.filter(
          (current) =>
            current.filter(({ eligibility }) => eligibility === "enrolled-elsewhere").length ===
              2 && current.filter(({ removal }) => removal !== null).length === 2,
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(
        rows.map(({ label, eligibility, removal }) => [
          label,
          eligibility,
          removal?.mode,
          removal?.enrollmentId,
        ]),
      ).toEqual([
        ["partial", "eligible", "host-only", "enrollment-partial"],
        ["removed", "eligible", "host-only", "enrollment-removed"],
        ["taken", "enrolled-elsewhere", undefined, undefined],
        ["moved", "enrolled-elsewhere", undefined, undefined],
      ]);
      // Out of the account, so it can be kept again without ending the old sign-ins first.
      expect(connectAccountMembership(rows[0]!)).toEqual({
        kept: false,
        changeable: true,
        leftover: rows[0]!.removal,
      });
      const end = (removal: PersonalHostRemoval | null) =>
        Effect.promise(() => test.settings.removePersonalHost(test.registry, removal!));
      const posts = () =>
        test.requests.filter(({ method }) => method === "POST").map(({ url }) => url);

      expect(yield* end(rows[0]!.removal)).toBeNull();
      expect(posts()).toEqual(["https://partial.saved.test/api/connect/personal-host/unenroll"]);

      // Another device enrolled it since, so there is something else to review.
      enrollments[1] = record("removed", 6, "active");
      expect((yield* end(rows[1]!.removal))?.reason).toBe("enrollment-changed");
      expect(posts()).toHaveLength(1);
    }),
  );

  it.effect.each([
    { answer: "failed", eligibility: "check-failed" },
    { answer: "found another account's enrollment", eligibility: "enrolled-elsewhere" },
  ])(
    "does not offer to enroll an environment while its check runs, nor once it $answer",
    ({ answer, eligibility }) =>
      Effect.gen(function* () {
        const reading = hold<Request>(({ url }) => url.endsWith("/api/connect/personal-host"));
        const test = yield* setup({
          saved: {
            taken: { enrolled: { enrollmentId: "enrollment-taken", ownerAccountId: "bob" } },
          },
          respond: (request) =>
            reading.step(request)?.then(() => {
              if (answer === "failed") throw new TypeError("Failed to fetch");
              return undefined;
            }),
        });
        yield* AtomRegistry.mount(test.registry, test.settings.management);
        const settled = AtomRegistry.toStream(test.registry, test.settings.management).pipe(
          Stream.filter(([row]) => row !== undefined && row.eligibility !== "checking"),
          Stream.runHead,
          Effect.map((rows) => Option.getOrThrow(rows)[0]!),
        );
        yield* reading.reached;
        const [held] = test.registry.get(test.settings.management);
        expect.soft(held!.eligibility).toBe("checking");
        reading.release();
        const row = yield* settled;
        expect(row.eligibility).toBe(eligibility);

        test.settings.checkEnrollment(test.registry, id("taken"));
        const [again] = test.registry.get(test.settings.management);
        expect(again!.eligibility).toBe(answer === "failed" ? "checking" : "enrolled-elsewhere");
        yield* AtomRegistry.toStream(test.registry, test.settings.management).pipe(
          Stream.filter(([current]) => current?.eligibility === "enrolled-elsewhere"),
          Stream.runHead,
        );
      }),
  );

  it.effect.each([
    { before: "not enrolled", enrolled: undefined },
    { before: "enrolled by this account", enrolled: { enrollmentId: "enrollment-studio" } },
  ])("does not offer to enroll a host found $before while it is asked again", ({ enrolled }) =>
    Effect.gen(function* () {
      let again = false;
      const reading = hold<Request>(
        ({ url }) => again && url.endsWith("/api/connect/personal-host"),
      );
      const studio: { enrolled?: HostEnrollment } = enrolled ? { enrolled } : {};
      const test = yield* setup({ saved: { studio }, respond: reading.step });
      const current = () => {
        const [row] = test.registry.get(test.settings.management);
        return [row!.eligibility, row!.removal?.mode];
      };
      yield* managed(test);
      expect(current()).toEqual(["eligible", enrolled && "host-only"]);

      studio.enrolled = { enrollmentId: "enrollment-taken", ownerAccountId: "bob" };
      again = true;
      const refreshing = test.settings.refresh(test.registry);
      yield* reading.reached;
      expect(current()).toEqual(["checking", undefined]);
      reading.release();
      yield* Effect.promise(() => refreshing);
      yield* managed(test);
      expect(current()).toEqual(["enrolled-elsewhere", undefined]);
    }),
  );

  it.effect.each([
    { held: "another account", by: { ownerAccountId: "bob" }, error: "host-conflict" },
    {
      held: "a relay this account does not list",
      by: { relayIssuer: "https://another.example.test" },
      error: "host-conflict",
    },
    {
      held: "this relay under its own name",
      by: { relayIssuer: "https://canonical.example.test" },
      error: undefined,
    },
  ])("enrolls a host that is held by $held only if its row offers that", ({ by, error }) =>
    Effect.gen(function* () {
      const canonical = "https://canonical.example.test";
      const test = yield* setup({
        saved: { taken: { enrolled: { enrollmentId: "enrollment-taken", ...by } } },
        enrollments: [{ ...record("air", 1, "pending"), relayIssuer: canonical, enrollment: null }],
      });
      yield* test.checked;
      const problem = yield* Effect.promise(() =>
        test.settings.enroll(test.registry, {
          environmentId: id("taken"),
          label: "taken",
          addresses: "https://taken.example.test",
        }),
      );
      expect(problem?.reason).toBe(error);
      const posts = test.requests.filter(({ method }) => method === "POST");
      expect(posts).toHaveLength(error === undefined ? 3 : 0);
    }),
  );

  it.effect("ends a first enrollment that stopped halfway through a relay alias", () =>
    Effect.gen(function* () {
      const relayIssuer = "https://canonical.example.test";
      const pending = { ...record("studio", 1, "pending"), relayIssuer, enrollment: null };
      const test = yield* setup({
        saved: { studio: { enrolled: { enrollmentId: pending.enrollmentId, relayIssuer } } },
        enrollments: [pending],
      });
      yield* managed(test);
      const [row] = yield* AtomRegistry.toStream(test.registry, test.settings.management).pipe(
        Stream.filter(
          ([first]) => first?.removal != null || first?.eligibility === "enrolled-elsewhere",
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(row).toMatchObject({
        eligibility: "eligible",
        removal: { mode: "host-only", enrollmentId: pending.enrollmentId, relayIssuer },
      });
    }),
  );

  it.effect("keeps the account entry when the host is unreachable, unless told to go on", () =>
    Effect.gen(function* () {
      let offline = true;
      const studio = record("studio", 3, "active");
      const test = yield* setup({
        saved: { studio: { enrolled: studio } },
        enrollments: [studio],
        respond: ({ url }) => {
          if (offline && url.includes("/api/connect/personal-host")) {
            throw new TypeError("Failed to fetch");
          }
          return undefined;
        },
      });
      yield* test.checked;
      const disabled = () => test.paths(RELAY).filter((path) => path.endsWith("/disable")).length;
      expect((yield* remove(test, studio))?.reason).toBe("unreachable");
      expect(disabled()).toBe(0);
      expect(yield* remove(test, studio, "account-only")).toBeNull();
      expect(disabled()).toBe(1);
      offline = false;
      expect(yield* remove(test, studio)).toBeNull();
      const order = test.requests
        .filter(({ method }) => method === "POST")
        .map(({ url }) => new URL(url).pathname)
        .slice(-2);
      expect(order).toEqual([
        "/api/connect/personal-host/unenroll",
        "/v1/ws-connect/personal-hosts/enrollment-studio/disable",
      ]);
    }),
  );

  const unfinished = { enrollmentId: "enrollment-unfinished" };
  const elsewhere = "https://other.example.test";
  it.effect.each([
    { case: "an unfinished replacement", held: unfinished, ended: true, disabled: true },
    {
      case: "another account's",
      held: { ...unfinished, ownerAccountId: "someone-else" },
      ended: false,
      disabled: true,
    },
    {
      case: "another relay's",
      held: { ...unfinished, relayIssuer: elsewhere },
      ended: false,
      disabled: true,
    },
    {
      case: "a completed replacement",
      held: unfinished,
      replaced: true,
      ended: false,
      disabled: false,
    },
  ])("removes with $case enrollment on the host", ({ held, replaced, ended, disabled }) =>
    Effect.gen(function* () {
      const studio = record("studio", 3, "active");
      const enrollments = [studio];
      const test = yield* setup({ saved: { studio: { enrolled: held } }, enrollments });
      yield* test.checked;
      if (replaced) enrollments[0] = { ...record("studio", 5, "active"), ...unfinished };
      const error = yield* remove(test, studio);
      expect(error?.reason).toBe(replaced ? "enrollment-changed" : undefined);
      const posted = (path: string) =>
        test.requests.filter(({ url }) => url.endsWith(path)).map(({ body }) => JSON.parse(body));
      expect(posted("/unenroll")).toEqual(ended ? [unfinished] : []);
      expect(posted("/disable")).toEqual(disabled ? [{ expectedRevision: 3 }] : []);
    }),
  );

  const cancel = "/v1/ws-connect/personal-hosts/enrollment-unfinished/disable";
  const unenroll = "/api/connect/personal-host/unenroll";
  it.effect.each([
    { mode: "host", completed: true, posts: [cancel] },
    { mode: "host-only", completed: true, posts: [cancel] },
    {
      mode: "host",
      completed: false,
      posts: [cancel, unenroll, "/v1/ws-connect/personal-hosts/enrollment-studio/disable"],
    },
    { mode: "host-only", completed: false, posts: [cancel, unenroll] },
  ] as const)(
    "cancels a pending enrollment before ending it on the host ($mode, completed: $completed)",
    ({ mode, completed, posts }) =>
      Effect.gen(function* () {
        const active = record("studio", 2, "active");
        const pending = { ...record("studio", 3, "pending"), ...unfinished, enrollment: null };
        let enrollments: ReadonlyArray<TestRecord> =
          mode === "host" ? [active, pending] : [pending];
        let removing = false;
        const listing = hold<Request>(
          ({ method, url }) => removing && method === "GET" && url.endsWith("/enrollments"),
        );
        const test = yield* setup({
          saved: { studio: { enrolled: unfinished } },
          enrollments,
          respond: (request) => {
            const { url, body } = request;
            if (url.endsWith("/disable")) {
              const { expectedRevision } = JSON.parse(body);
              const target = enrollments.find((row) =>
                url.endsWith(`/${row.enrollmentId}/disable`),
              );
              return target?.status !== "disabled" && target?.revision === expectedRevision
                ? json({ ...target, status: "disabled", revision: 4 })
                : json({ code: "personal_host_conflict" }, 409);
            }
            // The relay answered before the replacement completed, and the answer arrives after.
            const answer = json({ enrollments });
            return listing.step(request)?.then(() => answer);
          },
        });
        yield* test.checked;
        removing = true;
        const removal = yield* Effect.forkChild(
          remove(test, mode === "host" ? active : pending, mode),
          { startImmediately: true },
        );
        yield* listing.reached;
        if (completed) enrollments = [{ ...record("studio", 4, "active"), ...unfinished }];
        listing.release();
        expect((yield* Fiber.join(removal))?.reason).toBe(
          completed ? "enrollment-changed" : undefined,
        );
        expect(
          test.requests
            .filter(({ method }) => method === "POST")
            .map(({ url }) => new URL(url).pathname),
        ).toEqual(posts);
      }),
  );
});
