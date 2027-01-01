import {
  EnvironmentHttpConflictError,
  EnvironmentHttpForbiddenError,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  PersonalHostLabel,
  PersonalHostOrigin,
  PersonalHostOrigins,
} from "@t3tools/contracts/personalHostAccess";
import {
  personalHostAssertionPath,
  PersonalHostRelayApi,
  PersonalHostRelayErrorCode,
  type PersonalHostEnrollmentRecord,
  type PersonalHostEntry,
} from "@t3tools/contracts/personalHostRelay";
import { TeamHostRelayErrorCode } from "@t3tools/contracts/teamHostRelay";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient, HttpClientError } from "effect/http";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import { exchangePersonalHostAssertion } from "../authorization/remote.ts";
import {
  BearerConnectionProfile,
  BearerConnectionRegistration,
  DpopConnectionCredential,
  type ConnectionCatalogEntry,
} from "../connection/catalog.ts";
import { orchestrationProtocolCompatibilityError } from "../connection/compatibility.ts";
import { BearerConnectionTarget } from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { withTeamHostHttp } from "../connection/teamHostPlatform.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import {
  deriveWsBaseUrl,
  environmentEndpointUrl,
  normalizeHttpBaseUrl,
} from "../environment/endpoint.ts";
import { MarkedText } from "../errors/translatable.ts";
import { ClientPresentation } from "../platform/capabilities.ts";
import type { RemoteEnvironmentRequestError } from "../rpc/http.ts";
import { executeConnectedEnvironmentHttpRequest } from "../state/environmentHttpAuth.ts";
import { ManagedRelayDpopSigner } from "./managedRelay.ts";

const PersonalHostErrorReason = Schema.Literals([
  "signed-out",
  "session-changed",
  "relay-unavailable",
  "relay-refused",
  "proof-failed",
  "not-enrolled",
  "enrollment-changed",
  "owned-by-another-account",
  "unreachable",
  "mixed-content",
  "wrong-host",
  "incompatible",
  "host-refused",
  "host-permission",
  "host-conflict",
  "invalid-details",
  "review-mismatch",
  "save-failed",
  "changed-elsewhere",
  "cleanup-failed",
  "team-admin-required",
  "installation-admin-required",
  "https-address-required",
  "unexpected",
]);
export type PersonalHostErrorReason = typeof PersonalHostErrorReason.Type;

export class PersonalHostError extends Schema.TaggedError<PersonalHostError>()(
  "PersonalHostError",
  {
    reason: PersonalHostErrorReason,
    /** The environment's own explanation, when it gave one. */
    i18nMessage: Schema.optionalKey(MarkedText),
  },
) {}

const failure = (reason: PersonalHostErrorReason) => new PersonalHostError({ reason });

export interface PersonalHostAccount {
  readonly accountId: string;
  readonly origin: string;
  readonly readAccessToken: () => Effect.Effect<string | null>;
  readonly onUnauthorized: (token: string) => void;
  /** Fails once this account is no longer the one signed in. */
  readonly assertCurrent: Effect.Effect<void, PersonalHostError>;
}

const relayFailures: Record<PersonalHostRelayErrorCode, PersonalHostErrorReason> = {
  personal_host_auth_invalid: "signed-out",
  personal_host_proof_invalid: "proof-failed",
  personal_host_enrollment_proof_invalid: "review-mismatch",
  personal_host_not_found: "not-enrolled",
  personal_host_conflict: "enrollment-changed",
  personal_host_owned_by_another_account: "owned-by-another-account",
  personal_host_internal: "relay-unavailable",
};
const teamRelayFailures: Record<TeamHostRelayErrorCode, PersonalHostErrorReason> = {
  team_host_auth_invalid: "signed-out",
  team_host_proof_invalid: "proof-failed",
  team_host_enrollment_proof_invalid: "review-mismatch",
  team_host_link_proof_invalid: "review-mismatch",
  team_host_query_invalid: "relay-refused",
  team_host_admin_required: "team-admin-required",
  team_host_grant_required: "enrollment-changed",
  team_host_profile_forbidden: "enrollment-changed",
  team_host_not_found: "not-enrolled",
  team_host_conflict: "enrollment-changed",
  team_host_internal: "relay-unavailable",
};
const isRelayErrorCode = Schema.is(PersonalHostRelayErrorCode);
const isTeamRelayErrorCode = Schema.is(TeamHostRelayErrorCode);
export const isPersonalHostError = Schema.is(PersonalHostError);

function relayFailure(error: unknown) {
  if (isPersonalHostError(error)) return error;
  if (typeof error === "object" && error !== null && "code" in error) {
    if (isRelayErrorCode(error.code)) return failure(relayFailures[error.code]);
    if (isTeamRelayErrorCode(error.code)) return failure(teamRelayFailures[error.code]);
  }
  const status = HttpClientError.isHttpClientError(error) ? error.response?.status : undefined;
  return failure(
    status !== undefined && status < 500 && status !== 408 && status !== 429
      ? "relay-refused"
      : "relay-unavailable",
  );
}

const makeRelayClient = Effect.fnUntraced(function* (origin: string) {
  const httpClient = yield* HttpClient.HttpClient;
  return yield* HttpApiClient.group(PersonalHostRelayApi, {
    group: "personalHosts",
    httpClient,
    baseUrl: origin,
  });
});

/** Runs one relay call for the account. A reply that arrives after it changed counts as stale. */
export const relayAccountRequest = Effect.fn("personalHosts.relayRequest")(function* <A, E, R>(
  account: PersonalHostAccount,
  call: (bearer: string) => Effect.Effect<A, E, R>,
) {
  const bearer = yield* account.readAccessToken();
  yield* account.assertCurrent;
  if (bearer === null) return yield* failure("signed-out");
  return yield* withTeamHostHttp(call(bearer)).pipe(
    Effect.timeout("10 seconds"),
    Effect.mapError(relayFailure),
    Effect.tapError(() => account.assertCurrent),
    Effect.tapError(({ reason }) =>
      reason === "signed-out" ? Effect.sync(() => account.onUnauthorized(bearer)) : Effect.void,
    ),
    Effect.tap(() => account.assertCurrent),
  );
});

const relayRequest = <A, E, R>(
  account: PersonalHostAccount,
  call: (
    relay: Effect.Success<ReturnType<typeof makeRelayClient>>,
    bearer: string,
  ) => Effect.Effect<A, E, R>,
) =>
  relayAccountRequest(account, (bearer) =>
    Effect.flatMap(makeRelayClient(account.origin), (relay) => call(relay, bearer)),
  );

const authorization = (bearer: string) => ({ authorization: `Bearer ${bearer}` });

const listEnrollments = (account: PersonalHostAccount) =>
  relayRequest(account, (relay, bearer) =>
    relay.listEnrollments({ headers: authorization(bearer) }),
  ).pipe(Effect.map(({ enrollments }) => enrollments));

export const listPersonalHosts = Effect.fn("personalHosts.list")((account: PersonalHostAccount) =>
  Effect.all(
    {
      hosts: relayRequest(account, (relay, bearer) =>
        relay.listHosts({ headers: authorization(bearer) }),
      ).pipe(Effect.map(({ hosts }) => hosts)),
      enrollments: listEnrollments(account),
    },
    { concurrency: "unbounded" },
  ),
);

const PROBE_TIMEOUT_MS = 6_000;

/** Asks one address who it is. Nothing that identifies this device or account is sent. */
const probeOrigin = Effect.fnUntraced(function* (environmentId: EnvironmentId, origin: string) {
  const descriptor = yield* withTeamHostHttp(
    fetchRemoteEnvironmentDescriptor({ httpBaseUrl: origin, timeoutMs: PROBE_TIMEOUT_MS }),
  ).pipe(Effect.mapError(() => failure("unreachable")));
  if (descriptor.environmentId !== environmentId) return yield* failure("wrong-host");
  const incompatible = orchestrationProtocolCompatibilityError(descriptor);
  if (incompatible !== null) {
    return yield* new PersonalHostError({
      reason: "incompatible",
      ...(incompatible.i18nMessage === undefined ? {} : { i18nMessage: incompatible.i18nMessage }),
    });
  }
  return origin;
});

const isHttps = (origin: string) => origin.startsWith("https://");

/**
 * The approved address to use from this device: the first HTTPS one that answers, otherwise the
 * first HTTP one. All are asked at once, so a dead address does not hold up a live one.
 */
export const probePersonalHost = Effect.fn("personalHosts.probe")(function* (
  host: Pick<PersonalHostEntry, "environmentId" | "origins">,
  requiresHttps: boolean,
) {
  const secure = host.origins.filter(isHttps);
  const plain = requiresHttps ? [] : host.origins.filter((origin) => !isHttps(origin));
  const groups = [secure, plain].filter((origins) => origins.length > 0);
  if (groups.length === 0) return yield* failure("mixed-content");
  const races = yield* Effect.forEach(groups, (origins) =>
    Effect.raceAll(origins.map((origin) => probeOrigin(host.environmentId, origin))).pipe(
      Effect.forkScoped,
    ),
  );
  const failures: PersonalHostError[] = [];
  for (const race of races) {
    const exit = yield* Fiber.await(race);
    if (Exit.isSuccess(exit)) return exit.value;
    failures.push(...exit.cause.reasons.filter(Cause.isFailReason).map(({ error }) => error));
  }
  return yield* (
    failures.find(({ reason }) => reason === "incompatible") ??
      failures.find(({ reason }) => reason === "wrong-host") ??
      failure("unreachable")
  );
}, Effect.scoped);

function exchangeFailure(error: RemoteEnvironmentRequestError) {
  return failure(
    error._tag === "RemoteEnvironmentAuthTimeoutError" ||
      error._tag === "RemoteEnvironmentAuthFetchError"
      ? "unreachable"
      : "host-refused",
  );
}

const signProof = Effect.fnUntraced(function* (url: string, accessToken?: string) {
  const signer = yield* ManagedRelayDpopSigner;
  return yield* signer
    .createProof({ method: "POST", url, ...(accessToken === undefined ? {} : { accessToken }) })
    .pipe(Effect.mapError(() => failure("proof-failed")));
});

function savingFailure(error: { readonly _tag: string; readonly operation?: string }) {
  if (error._tag !== "ConnectionPersistenceError") return failure("save-failed");
  switch (error.operation) {
    case "discard-connection":
      return failure("cleanup-failed");
    case "saved-connection-changed":
      return failure("changed-elsewhere");
    default:
      return failure("save-failed");
  }
}

/**
 * Signs this device in to one enrolled environment and saves it. Each call opens a new device
 * session on the host, so `wanted` decides from what is saved now whether that is still needed. It
 * is asked again before the exchange and while the environment is saved.
 */
export const connectPersonalHost = Effect.fn("personalHosts.connect")(function* (input: {
  readonly account: PersonalHostAccount;
  readonly host: PersonalHostEntry;
  /** The issuer the host pinned, which the relay checks the device proof against. */
  readonly relayIssuer: string;
  readonly requiresHttps: boolean;
  /** Whether to replace the saved connection, instead of adding one where there is none. */
  readonly replacing: boolean;
  readonly wanted: (
    saved: ConnectionCatalogEntry | undefined,
  ) => Effect.Effect<boolean, PersonalHostError>;
}) {
  const { account, host } = input;
  const { environmentId, enrollmentId, label } = host;
  const registry = yield* EnvironmentRegistry;
  const wanted = SubscriptionRef.get(registry.entries).pipe(
    Effect.flatMap((entries) => input.wanted(entries.get(environmentId))),
  );
  if (!(yield* wanted)) return "already-saved" as const;
  const ignoreAddedElsewhere = <A, R>(effect: Effect.Effect<A, PersonalHostError, R>) =>
    effect.pipe(
      Effect.catchIf(
        ({ reason }) => reason === "changed-elsewhere" && !input.replacing,
        () => Effect.succeed(null),
      ),
    );
  // Kept from here on, so that a sign-in another tab finishes meanwhile is not replaced,
  // and an add-only pass stops before probing when another tab already saved this machine.
  const replaces = yield* ignoreAddedElsewhere(
    registry.savedConnection(environmentId).pipe(
      Effect.mapError(savingFailure),
      Effect.flatMap((saved) =>
        !input.replacing && saved.length > 0
          ? Effect.succeed(null)
          : Effect.succeed(input.replacing ? saved : []),
      ),
    ),
  );
  if (replaces === null) return "already-saved" as const;
  if (!(yield* wanted)) return "already-saved" as const;
  const origin = yield* probePersonalHost(host, input.requiresHttps);
  const { assertion } = yield* relayRequest(account, (relay, bearer) =>
    signProof(`${input.relayIssuer}${personalHostAssertionPath(enrollmentId)}`, bearer).pipe(
      Effect.tap(() => account.assertCurrent),
      Effect.flatMap((dpop) =>
        relay.issueAssertion({
          params: { enrollmentId },
          headers: { ...authorization(bearer), dpop },
          payload: { environmentId },
        }),
      ),
    ),
  );
  const presentation = yield* ClientPresentation;
  const httpBaseUrl = normalizeHttpBaseUrl(origin);
  const dpopProof = yield* signProof(environmentEndpointUrl(httpBaseUrl, "/oauth/token"));
  if (!(yield* wanted)) return "already-saved" as const;
  const stillMatches = yield* ignoreAddedElsewhere(
    registry.savedConnection(environmentId).pipe(
      Effect.mapError(savingFailure),
      Effect.flatMap((saved) =>
        Equal.equals(saved, replaces)
          ? Effect.succeed(true)
          : Effect.fail(failure("changed-elsewhere")),
      ),
    ),
  );
  if (stillMatches === null) return "already-saved" as const;
  if (!(yield* wanted)) return "already-saved" as const;
  const access = yield* withTeamHostHttp(
    exchangePersonalHostAssertion({
      httpBaseUrl,
      assertion,
      clientMetadata: presentation.metadata,
      dpopProof,
    }),
  ).pipe(Effect.mapError(exchangeFailure));
  if (access.token_type !== "DPoP") return yield* failure("host-refused");
  const connectionId = `bearer:${environmentId}:${origin}`;
  const registered = yield* registry
    .register(
      new BearerConnectionRegistration({
        target: new BearerConnectionTarget({ environmentId, label, connectionId }),
        profile: new BearerConnectionProfile({
          connectionId,
          environmentId,
          label,
          httpBaseUrl,
          wsBaseUrl: deriveWsBaseUrl(httpBaseUrl),
        }),
        credential: new DpopConnectionCredential({
          accessToken: access.access_token,
          expiresAtEpochMs: (yield* Clock.currentTimeMillis) + access.expires_in * 1_000,
        }),
      }),
      { guard: input.wanted, replaces },
    )
    .pipe(
      Effect.mapError((error) => (isPersonalHostError(error) ? error : savingFailure(error))),
      Effect.catchIf(
        ({ reason }) => reason === "changed-elsewhere" && !input.replacing,
        () => Effect.succeed(false),
      ),
    );
  return registered ? ("connected" as const) : ("already-saved" as const);
});

const isConflict = Schema.is(EnvironmentHttpConflictError);
const isForbidden = Schema.is(EnvironmentHttpForbiddenError);

function hostFailure(error: { readonly _tag: string }) {
  const original = "cause" in error ? error.cause : error;
  if (isPersonalHostError(original)) return original;
  if (isConflict(original)) return failure("host-conflict");
  if (isForbidden(original) || error._tag === "EnvironmentScopeRequiredError") {
    return failure("host-permission");
  }
  return failure(error._tag === "EnvironmentAuthInvalidError" ? "host-refused" : "unreachable");
}

const hostRequestOptions = {
  group: "personalHost",
  requestInit: { credentials: "omit", redirect: "error", cache: "no-store" },
  timeoutMs: 8_000,
} as const;

/** Runs on the saved connection to the environment, with the access this device already has. */
export const onEnvironment = Effect.fnUntraced(function* <
  A,
  E extends { readonly _tag: string },
  R,
>(environmentId: EnvironmentId, request: Effect.Effect<A, E, R>) {
  const registry = yield* EnvironmentRegistry;
  return yield* registry
    .run(environmentId, withTeamHostHttp(request))
    .pipe(Effect.mapError(hostFailure));
});

const readHostState = executeConnectedEnvironmentHttpRequest({
  ...hostRequestOptions,
  method: "GET",
  url: (urls) => urls.state(),
  request: ({ client, headers }) => client.state({ headers }),
});

/** What the environment itself is enrolled as, which can differ from what the account lists. */
export const readPersonalHostEnrollment = (environmentId: EnvironmentId) =>
  onEnvironment(environmentId, readHostState).pipe(Effect.map(({ enrollment }) => enrollment));

/**
 * Whether what an environment holds is this account's. A relay reached through an alias names
 * itself by its own issuer, which only the account's records tell.
 */
export const isHeldByAccount = (
  held: { readonly ownerAccountId: string; readonly relayIssuer: string },
  account: Pick<PersonalHostAccount, "accountId" | "origin">,
  enrollments: ReadonlyArray<Pick<PersonalHostEnrollmentRecord, "relayIssuer">>,
) =>
  held.ownerAccountId === account.accountId &&
  (held.relayIssuer === account.origin ||
    enrollments.some(({ relayIssuer }) => relayIssuer === held.relayIssuer));

export interface PersonalHostEnrollmentInput {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly origins: ReadonlyArray<string>;
}

const decodeLabel = Schema.decodeUnknownEffect(PersonalHostLabel);
const decodeOrigins = Schema.decodeUnknownEffect(PersonalHostOrigins);
export const isRelayUnavailable = ({ reason }: PersonalHostError) => reason === "relay-unavailable";

/**
 * Enrolls an environment, or replaces its approved addresses and name. The host switches to the
 * new enrollment before the relay does, so a lost relay reply is asked for again.
 */
export const enrollPersonalHost = Effect.fn("personalHosts.enroll")(function* (
  account: PersonalHostAccount,
  input: PersonalHostEnrollmentInput,
) {
  const { environmentId } = input;
  const [label, origins] = yield* Effect.all([
    decodeLabel(input.label.trim()),
    decodeOrigins(input.origins),
  ]).pipe(Effect.mapError(() => failure("invalid-details")));
  const { hostKeyThumbprint, enrollment: held } = yield* onEnvironment(
    environmentId,
    readHostState,
  );
  const enrollments = yield* listEnrollments(account);
  // It can have been enrolled since this was reviewed. Asking the relay first would replace a
  // pending enrollment there before the host refuses.
  if (held !== null && !isHeldByAccount(held, account, enrollments)) {
    return yield* failure("host-conflict");
  }
  const expectedRevision = Math.max(
    0,
    ...enrollments
      .filter((record) => record.environmentId === environmentId)
      .map(({ revision }) => revision),
  );
  const { challenge, relayIssuer, relaySigningPublicKey, enrollmentId, revision } =
    yield* relayRequest(account, (relay, bearer) =>
      relay.startEnrollment({
        headers: authorization(bearer),
        payload: { environmentId, expectedRevision },
      }),
    );
  const { enrollment, proof } = yield* onEnvironment(
    environmentId,
    executeConnectedEnvironmentHttpRequest({
      ...hostRequestOptions,
      method: "POST",
      url: (urls) => urls.enroll(),
      request: ({ client, headers }) =>
        account.assertCurrent.pipe(
          Effect.andThen(
            client.enroll({
              headers,
              payload: { challenge, relayIssuer, relaySigningPublicKey, origins, label },
            }),
          ),
        ),
    }),
  );
  if (
    enrollment.environmentId !== environmentId ||
    enrollment.enrollmentId !== enrollmentId ||
    enrollment.label !== label ||
    enrollment.origins.length !== origins.length ||
    !enrollment.origins.every((origin, index) => origin === origins[index])
  ) {
    return yield* failure("review-mismatch");
  }
  return yield* relayRequest(account, (relay, bearer) =>
    relay.completeEnrollment({
      headers: authorization(bearer),
      params: { enrollmentId },
      payload: {
        expectedRevision: revision,
        proof,
        reviewedHostKeyThumbprint: hostKeyThumbprint,
        reviewedOrigins: enrollment.origins,
        reviewedLabel: enrollment.label,
      },
    }),
  ).pipe(Effect.retry({ times: 1, while: isRelayUnavailable }));
});

interface ReviewedRemoval {
  /** The account and relay it was reviewed for. */
  readonly accountId: string;
  readonly relayOrigin: string;
  readonly environmentId: EnvironmentId;
  readonly enrollmentId: string;
  /** The relay the enrollment is pinned to. */
  readonly relayIssuer: string;
}

/**
 * One removal as its owner reviewed it. `host` ends it on the environment and in the account.
 * `account-only` skips an environment that cannot be told, whose device sessions then stay active.
 * `host-only` ends one that the account no longer lists.
 */
export type PersonalHostRemoval =
  | (ReviewedRemoval & { readonly mode: "host" | "account-only"; readonly revision: number })
  | (ReviewedRemoval & { readonly mode: "host-only" });

const disableOnRelay = (
  account: PersonalHostAccount,
  { enrollmentId, revision }: Pick<PersonalHostEnrollmentRecord, "enrollmentId" | "revision">,
) =>
  relayRequest(account, (relay, bearer) =>
    relay.disableEnrollment({
      headers: authorization(bearer),
      params: { enrollmentId },
      payload: { expectedRevision: revision },
    }),
  );

const unenrollOnHost = Effect.fnUntraced(function* (
  account: PersonalHostAccount,
  removal: PersonalHostRemoval,
) {
  const { environmentId } = removal;
  const enrollment = yield* readPersonalHostEnrollment(environmentId);
  if (enrollment === null) return;
  const { enrollmentId } = enrollment;
  if (
    enrollment.ownerAccountId !== account.accountId ||
    enrollment.relayIssuer !== removal.relayIssuer
  ) {
    return removal.mode === "host-only" ? yield* failure("enrollment-changed") : undefined;
  }
  // The host switches before the relay does. A newer id is part of what was reviewed only while
  // the relay still lists the reviewed one, so that its replacement never finished.
  if (removal.mode === "host-only" || enrollmentId !== removal.enrollmentId) {
    const records = (yield* listEnrollments(account)).filter(
      (record) => record.environmentId === environmentId,
    );
    const active = records.find(({ status }) => status === "active");
    const current =
      removal.mode === "host-only"
        ? active === undefined && enrollmentId === removal.enrollmentId
        : active?.enrollmentId === removal.enrollmentId && active.revision === removal.revision;
    if (!current) return yield* failure("enrollment-changed");
    // Another device can still complete a pending one. Only the relay decides which comes first, so
    // it is cancelled there before the host ends its sessions.
    const pending = records.find(
      (record) => record.enrollmentId === enrollmentId && record.status === "pending",
    );
    if (pending !== undefined) {
      yield* disableOnRelay(account, pending).pipe(
        Effect.mapError((error) =>
          error.reason === "not-enrolled" ? failure("enrollment-changed") : error,
        ),
      );
    }
  }
  yield* onEnvironment(
    environmentId,
    executeConnectedEnvironmentHttpRequest({
      ...hostRequestOptions,
      method: "POST",
      url: (urls) => urls.unenroll(),
      request: ({ client, headers }) =>
        account.assertCurrent.pipe(
          Effect.andThen(client.unenroll({ headers, payload: { enrollmentId } })),
        ),
    }),
  ).pipe(
    // Here a conflict means the environment was enrolled again after its state was read.
    Effect.mapError((error) =>
      error.reason === "host-conflict" ? failure("enrollment-changed") : error,
    ),
  );
});

/** Removes an environment from the account, from the environment itself, or from both. */
export const removePersonalHost = Effect.fn("personalHosts.remove")(function* (
  account: PersonalHostAccount,
  removal: PersonalHostRemoval,
) {
  if (removal.accountId !== account.accountId || removal.relayOrigin !== account.origin) {
    return yield* failure("session-changed");
  }
  yield* account.assertCurrent;
  if (removal.mode !== "account-only") yield* unenrollOnHost(account, removal);
  if (removal.mode === "host-only") return;
  yield* disableOnRelay(account, removal).pipe(
    Effect.retry({ times: 1, while: isRelayUnavailable }),
  );
});

const isPersonalHostOrigin = Schema.is(PersonalHostOrigin);
const MAX_ORIGINS = 8;

/** The addresses among `urls` that a personal environment may list, as unique origins. */
export function personalHostOrigins(urls: Iterable<string>): ReadonlyArray<string> {
  const origins = new Set<string>();
  for (const url of urls) {
    if (!URL.canParse(url)) continue;
    const { origin } = new URL(url);
    if (isPersonalHostOrigin(origin)) origins.add(origin);
  }
  return [...origins].slice(0, MAX_ORIGINS);
}

/** Reads one address per line; null when a line is not an address that can be listed. */
export function parsePersonalHostOrigins(text: string): ReadonlyArray<string> | null {
  const lines = text.split(/[\s,]+/u).filter(Boolean);
  const origins = new Set<string>();
  for (const line of lines) {
    if (!URL.canParse(line)) return null;
    const { origin, pathname, search, hash } = new URL(line);
    if (pathname !== "/" || search !== "" || hash !== "" || !isPersonalHostOrigin(origin)) {
      return null;
    }
    origins.add(origin);
  }
  return origins.size === 0 || origins.size > MAX_ORIGINS ? null : [...origins];
}
