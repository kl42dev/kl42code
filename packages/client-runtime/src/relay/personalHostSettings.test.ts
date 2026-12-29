import {
  AuthStandardClientScopes,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type ServerConfig,
} from "@t3tools/contracts";
import { PERSONAL_HOST_SUBJECT_TOKEN_TYPE } from "@t3tools/contracts/personalHostAccess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "@effect/vitest";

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
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { ClientPresentation } from "../platform/capabilities.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import { ManagedRelayDpopSigner } from "./managedRelay.ts";
import { managedRelaySessionAtom, type ManagedRelaySession } from "./managedRelayState.ts";
import {
  createPersonalHostSettings,
  type PersonalHostDirectoryView,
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

const enrollmentId = (name: string) => `enrollment-${name}`;
const json = (body: unknown, status = 200) => Response.json(body, { status });
const publicDescriptor = (environmentId: string, protocol = ORCHESTRATION_PROTOCOL_VERSION) => ({
  environmentId,
  label: environmentId,
  platform: { os: "linux", arch: "x64" },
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
  enrollment: {
    label: name,
    origins: [`https://${name}.example.test`],
    relayIssuer: RELAY,
    relaySigningPublicKey: RELAY_KEY,
    hostKeyThumbprint: HOST_KEY,
  },
});

interface SavedEnvironment {
  readonly url?: string;
  readonly state?: Partial<SupervisorConnectionState>;
  readonly config?: Partial<Pick<ServerConfig, "directEndpoints">> & {
    readonly personalHostAccess?: boolean;
  };
  readonly scopes?: ReadonlyArray<string>;
}

const setup = Effect.fn("TestPersonalHosts.setup")(function* (options: {
  readonly hosts?: Readonly<Record<string, TestHost>>;
  readonly saved?: Readonly<Record<string, SavedEnvironment>>;
  readonly enrollments?: ReadonlyArray<ReturnType<typeof record>>;
  readonly requiresHttps?: boolean;
  /** Answers a request before the default server does. */
  readonly respond?: (request: Request) => Response | Promise<Response> | undefined;
}) {
  const requests: Request[] = [];
  const registrations: BearerConnectionRegistration[] = [];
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
    const [name, { scopes }] = connected;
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
    const enrollment = (enrolled: string, origins: ReadonlyArray<string>, label: string) => ({
      environmentId: name,
      enrollmentId: enrolled,
      ownerAccountId: "owner",
      label,
      relayIssuer: RELAY,
      relaySigningPublicKey: RELAY_KEY,
      origins,
    });
    if (method === "GET") {
      return json({
        enrollment: enrollment(enrollmentId(name), ["https://a.example.test"], name),
        hostKeyThumbprint: HOST_KEY,
      });
    }
    const payload = JSON.parse(body);
    return pathname.endsWith("/enroll")
      ? json({
          enrollment: enrollment(enrollmentId("new"), payload.origins, payload.label),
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
    yield* Effect.forEach(saved, ([name, { state }]) =>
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
          Effect.sync(() => {
            proofs.push({ url, ...(accessToken === undefined ? {} : { accessToken }) });
            return `proof-${proofs.length}`;
          }),
      }),
      Layer.mock(EnvironmentRegistry)({
        entries,
        networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
        register: (registration) =>
          Effect.gen(function* () {
            const added = registration as BearerConnectionRegistration;
            registrations.push(added);
            yield* SubscriptionRef.update(entries, (current) =>
              new Map(current).set(added.target.environmentId, {
                target: added.target,
                profile: Option.some(added.profile),
                enabled: true,
              }),
            );
            return true;
          }),
        setCompatibility: () => Effect.void,
        setEnabled: () => Effect.void,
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
    configAtom: (environmentId) => {
      const config = options.saved?.[environmentId]?.config;
      return Atom.make({
        environment: {
          ...publicDescriptor(environmentId),
          capabilities:
            config?.personalHostAccess === false ? {} : { personalHostAccess: 1 as const },
        },
        directEndpoints: config?.directEndpoints,
      } as unknown as ServerConfig);
    },
    requiresHttps: () => options.requiresHttps ?? false,
  });
  yield* AtomRegistry.mount(registry, settings.view);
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
  return {
    settings,
    registry,
    requests,
    registrations,
    proofs,
    refusedTokens,
    session,
    when,
    checked,
    paths,
  };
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
      expect(view.connectable).toBe(2);
      expect(view.rows[0]!.origin).toBe(lan);
      for (const { url, headers } of test.requests) {
        if (url.startsWith(RELAY)) continue;
        expect([headers.has("authorization"), headers.has("dpop"), headers.has("cookie")]).toEqual([
          false,
          false,
          false,
        ]);
      }

      const results = yield* Effect.promise(() => test.settings.connectAll(test.registry));
      expect(results.map(({ label, status, error }) => [label, status, error?.reason])).toEqual([
        ["studio", "connected", undefined],
        ["air", "already-saved", undefined],
        ["asleep", "unreachable", "unreachable"],
        ["swapped", "failed", "wrong-host"],
        ["old", "failed", "incompatible"],
        ["refusing", "failed", "host-refused"],
      ]);
      const after = yield* test.when((current) => current.summary !== null);
      expect(after.summary).toEqual({ connected: 1, saved: 1, unreachable: 1, failed: 3 });
      expect(after.connecting).toBe(false);
      expect(statuses(after).studio).toBe("already-saved");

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
      const refusal = new ConnectionBlockedError({
        reason: "authentication",
        detail: "refused",
        hop: "server",
      });
      const test = yield* setup({
        hosts: { studio: { origins: ["https://studio.example.test"] } },
        saved: { studio: { state: { phase: "blocked", lastFailure: refusal } } },
      });
      const view = yield* test.when(({ rows }) => rows[0]?.signInAgain === true);
      expect(view.rows[0]!.status).toBe("already-saved");
      const [all] = yield* Effect.promise(() => test.settings.connectAll(test.registry));
      expect(all?.status).toBe("already-saved");
      expect(test.registrations).toHaveLength(0);
      const one = yield* Effect.promise(() =>
        test.settings.connectOne(test.registry, enrollmentId("studio")),
      );
      expect(one?.status).toBe("connected");
      expect(test.registrations).toHaveLength(1);
    }),
  );

  it.effect("saves nothing when the account changes while an environment connects", () =>
    Effect.gen(function* () {
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<undefined>();
      const test = yield* setup({
        hosts: { studio: { origins: ["https://studio.example.test"] } },
        respond: ({ url }) => {
          if (!url.endsWith("/oauth/token")) return undefined;
          reached.resolve();
          return release.promise as never;
        },
      });
      yield* test.checked;
      const connecting = test.settings.connectAll(test.registry);
      yield* Effect.promise(() => reached.promise);
      test.registry.set(managedRelaySessionAtom, { ...test.session, accountId: "someone-else" });
      release.resolve(undefined);
      const [result] = yield* Effect.promise(() => connecting);
      expect(result?.error?.reason).toBe("session-changed");
      expect(test.registrations).toHaveLength(0);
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
        test.settings.enrollOne(test.registry, {
          environmentId: id("studio"),
          label: " Studio ",
          origins,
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

  it.effect("enrolls reviewed environments and hands back the ones to correct or retry", () =>
    Effect.gen(function* () {
      const test = yield* setup({
        saved: { studio: {}, air: {} },
        respond: ({ url }) =>
          url === "https://air.saved.test/api/connect/personal-host/enroll"
            ? json({ _tag: "EnvironmentHttpConflictError", message: "taken" }, 409)
            : undefined,
      });
      yield* test.checked;
      const draft = (name: string, addresses: string) => ({
        environmentId: id(name),
        name,
        label: name,
        addresses,
        invalid: false,
        error: null,
      });
      const enroll = (drafts: ReadonlyArray<ReturnType<typeof draft>>) =>
        Effect.promise(() => test.settings.enrollDrafts(test.registry, drafts));
      const posts = () => test.requests.filter(({ method }) => method === "POST").length;
      const studio = draft("studio", "https://studio.example.test\nhttp://100.90.1.2:3773");

      const rejected = yield* enroll([draft("air", "http://public.example.test"), studio]);
      expect(rejected.map(({ name, invalid }) => [name, invalid])).toEqual([
        ["air", true],
        ["studio", false],
      ]);
      expect(posts()).toBe(0);

      const left = yield* enroll([draft("air", "https://air.example.test"), studio]);
      expect(left.map(({ name, invalid, error }) => [name, invalid, error?.reason])).toEqual([
        ["air", false, "host-conflict"],
      ]);
      expect(posts()).toBeGreaterThan(0);
    }),
  );

  it.effect("offers only environments this device may enroll, with addresses others can use", () =>
    Effect.gen(function* () {
      const test = yield* setup({
        saved: {
          studio: {
            url: "http://127.0.0.1:3773/",
            config: {
              directEndpoints: [
                { kind: "lan", httpBaseUrl: "http://192.168.1.20:3773/" },
                { kind: "tailnet", httpBaseUrl: "http://100.90.1.2:3773/" },
              ] as unknown as NonNullable<ServerConfig["directEndpoints"]>,
            },
          },
          older: { config: { personalHostAccess: false } },
          limited: { scopes: ["orchestration:read"] },
          offline: { state: { phase: "backoff" } },
        },
        enrollments: [record("elsewhere", 2, "active"), record("limited", 1, "disabled")],
      });
      yield* AtomRegistry.mount(test.registry, test.settings.management);
      const rows = yield* AtomRegistry.toStream(test.registry, test.settings.management).pipe(
        Stream.filter(
          (current) =>
            current.length > 0 && current.every(({ eligibility }) => eligibility !== "checking"),
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(
        rows.map(({ label, eligibility, record: active }) => [
          label,
          eligibility,
          active?.revision,
        ]),
      ).toEqual([
        ["studio", "eligible", undefined],
        ["older", "update-required", undefined],
        ["limited", "no-access", undefined],
        ["offline", "disconnected", undefined],
        ["elsewhere", "not-saved", 2],
      ]);
      expect(rows[0]!.suggested.origins).toEqual([
        "http://192.168.1.20:3773",
        "http://100.90.1.2:3773",
      ]);
    }),
  );

  it.effect("keeps the account entry when the host is unreachable, unless told to go on", () =>
    Effect.gen(function* () {
      let offline = true;
      const studio = record("studio", 3, "active");
      const test = yield* setup({
        saved: { studio: {} },
        enrollments: [studio],
        respond: ({ url }) => {
          if (offline && url.includes("/api/connect/personal-host")) {
            throw new TypeError("Failed to fetch");
          }
          return undefined;
        },
      });
      yield* test.checked;
      const remove = (relayOnly: boolean) =>
        Effect.promise(() =>
          test.settings.removePersonalHost(
            test.registry,
            { ...studio, environmentId: id("studio") },
            { relayOnly },
          ),
        );
      const disabled = () => test.paths(RELAY).filter((path) => path.endsWith("/disable")).length;
      expect((yield* remove(false))?.reason).toBe("unreachable");
      expect(disabled()).toBe(0);
      expect(yield* remove(true)).toBeNull();
      expect(disabled()).toBe(1);
      offline = false;
      expect(yield* remove(false)).toBeNull();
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

  it.effect.each([
    { owner: "owner", ended: ["enrollment-unfinished"] },
    { owner: "someone-else", ended: [] },
  ])("ends the enrollment the host holds now when it belongs to $owner", ({ owner, ended }) =>
    Effect.gen(function* () {
      const studio = record("studio", 3, "active");
      const test = yield* setup({
        saved: { studio: {} },
        enrollments: [studio],
        respond: ({ method, url }) =>
          method === "GET" && url.endsWith("/api/connect/personal-host")
            ? json({
                enrollment: {
                  environmentId: "studio",
                  enrollmentId: "enrollment-unfinished",
                  ownerAccountId: owner,
                  label: "studio",
                  relayIssuer: RELAY,
                  relaySigningPublicKey: RELAY_KEY,
                  origins: ["https://studio.example.test"],
                },
                hostKeyThumbprint: HOST_KEY,
              })
            : undefined,
      });
      yield* test.checked;
      const error = yield* Effect.promise(() =>
        test.settings.removePersonalHost(
          test.registry,
          { ...studio, environmentId: id("studio") },
          { relayOnly: false },
        ),
      );
      expect(error).toBeNull();
      expect(
        test.requests
          .filter(({ url }) => url.endsWith("/unenroll"))
          .map(({ body }) => JSON.parse(body).enrollmentId),
      ).toEqual(ended);
    }),
  );
});
