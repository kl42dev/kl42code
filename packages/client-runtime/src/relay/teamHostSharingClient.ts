import type { EnvironmentId } from "@t3tools/contracts";
import {
  TEAM_HOST_CHALLENGE_TYP,
  TEAM_HOST_ENROLLMENT_TYP,
  TEAM_HOST_LINK_APPROVAL_TYP,
  TEAM_HOST_LINK_CHALLENGE_TYP,
  TeamHostChallengeClaims,
  TeamHostEnrollmentProofClaims,
  TeamHostLinkApprovalProofClaims,
  TeamHostLinkChallengeClaims,
  TeamHostOrigins,
  teamHostEnvironmentAudience,
  type TeamHostEnrollment,
  type TeamHostState,
} from "@t3tools/contracts/teamHostAccess";
import {
  TeamHostScopedRelayApi,
  type TeamHostAdminHostPage,
} from "@t3tools/contracts/teamHostRelay";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { importRelayPublicKey, verifyCompactRelaySignature } from "@t3tools/shared/relayJwt";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient } from "effect/http";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Jwk from "effect/jose/Jwk";
import * as Jwt from "effect/jose/Jwt";

import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { executeConnectedEnvironmentHttpRequest } from "../state/environmentHttpAuth.ts";
import {
  isRelayUnavailable,
  onEnvironment,
  PersonalHostError,
  relayAccountRequest,
  type PersonalHostAccount,
  type PersonalHostErrorReason,
} from "./personalHostClient.ts";

/** Full access, as the relay and the environment name it. */
const FULL_ACCESS = "trusted-operator";

/** The part of sharing that was under way. */
export type SharingStep =
  | "check"
  | "start"
  | "approve"
  | "complete"
  | "members"
  | "confirm"
  | "end"
  | "unlist";
type Progress = (step: SharingStep) => void;
export type SharedHost = TeamHostAdminHostPage["hosts"][number];

/** One team's access to an environment, as somebody reviewed it. */
export interface ShareTarget {
  readonly environmentId: EnvironmentId;
  readonly enrollmentId: string;
  readonly teamId: string;
  /** Null for the team the environment was first shared with. */
  readonly approvalId: string | null;
}

const failure = (reason: PersonalHostErrorReason) => new PersonalHostError({ reason });
const mismatch = () => failure("review-mismatch");
const changed = () => failure("enrollment-changed");

const makeRelayClient = Effect.fnUntraced(function* (origin: string) {
  const httpClient = yield* HttpClient.HttpClient;
  return yield* HttpApiClient.group(TeamHostScopedRelayApi, {
    group: "scopedTeamHosts",
    httpClient,
    baseUrl: origin,
  });
});

const relayRequest = <A, E, R>(
  account: PersonalHostAccount,
  call: (
    relay: Effect.Success<ReturnType<typeof makeRelayClient>>,
    headers: { readonly authorization: string },
  ) => Effect.Effect<A, E, R>,
) =>
  relayAccountRequest(account, (bearer) =>
    Effect.flatMap(makeRelayClient(account.origin), (relay) =>
      call(relay, { authorization: `Bearer ${bearer}` }),
    ),
  );
/** The relay refuses both kinds of administrator with one code. */
const installationRequest: typeof relayRequest = (account, call) =>
  relayRequest(account, call).pipe(
    Effect.mapError((error) =>
      error.reason === "team-admin-required" ? failure("installation-admin-required") : error,
    ),
  );

/** Every shared environment of the installation, one page at a time. */
export const listSharedHosts = Effect.fn("teamHosts.listShared")(
  (account: PersonalHostAccount, cursor?: string) =>
    installationRequest(account, (relay, headers) =>
      relay.listInstallationHosts({
        headers,
        payload: { limit: 100, ...(cursor === undefined ? {} : { cursor }) },
      }),
    ),
);

const findSharedHost = Effect.fnUntraced(function* (
  account: PersonalHostAccount,
  matches: (host: SharedHost) => boolean,
) {
  let cursor: string | undefined;
  do {
    const page = yield* listSharedHosts(account, cursor);
    const found = page.hosts.find(matches);
    if (found) return found;
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return null;
});

/** What the relay shares with a team. Only its administrators see that. */
export const teamShareLinks = Effect.fn("teamHosts.links")(function* (
  account: PersonalHostAccount,
  teamId: string,
) {
  const { links } = yield* relayRequest(account, (relay, headers) =>
    relay.listHosts({ headers, params: { teamId } }),
  );
  return links ?? (yield* failure("team-admin-required"));
});

/** The addresses of the environments that a team was the first to get, by enrollment. */
export const teamShareAddresses = Effect.fn("teamHosts.addresses")(
  (account: PersonalHostAccount, teamId: string) =>
    installationRequest(account, (relay, headers) =>
      relay.listEnrollments({ headers, params: { teamId } }),
    ).pipe(
      Effect.map(
        ({ enrollments }) =>
          new Map(
            enrollments.map(({ enrollmentId, enrollment }) => [
              enrollmentId,
              enrollment?.origins ?? [],
            ]),
          ),
      ),
    ),
);

const disable = (account: PersonalHostAccount, { enrollmentId, revision }: SharedHost) =>
  installationRequest(account, (relay, headers) =>
    relay.disableEnrollment({
      headers,
      params: { enrollmentId },
      payload: { expectedRevision: revision },
    }),
  );

/** Ends a share in Connect for all its teams, also when it changed since it was listed. */
export const disableSharedHost = Effect.fn("teamHosts.disable")(
  (account: PersonalHostAccount, enrollmentId: string) =>
    Effect.gen(function* () {
      const host = yield* findSharedHost(
        account,
        (candidate) => candidate.enrollmentId === enrollmentId,
      );
      if (host !== null && host.status !== "disabled") yield* disable(account, host);
    }).pipe(Effect.retry({ times: 1, while: (error) => error.reason === "enrollment-changed" })),
);

/** Whether access to an environment may be managed at this address. */
export function isSecureHostUrl(httpBaseUrl: string, relayOrigin: string) {
  const { origin, protocol, hostname } = new URL(httpBaseUrl);
  return (
    origin !== relayOrigin &&
    (protocol === "https:" || (protocol === "http:" && isLocalLoopbackHost(hostname)))
  );
}

const hostRequestOptions = {
  group: "teamHost",
  requestInit: { credentials: "omit", redirect: "error", cache: "no-store" },
  timeoutMs: 8_000,
} as const;

/** Sends to the saved connection only while it is encrypted and its account is signed in. */
const guarded = Effect.fnUntraced(function* <A, E, R>(
  account: PersonalHostAccount,
  request: Effect.Effect<A, E, R>,
) {
  const { prepared } = yield* EnvironmentSupervisor;
  const url = Option.map(yield* SubscriptionRef.get(prepared), ({ httpBaseUrl }) => httpBaseUrl);
  if (Option.isSome(url) && !isSecureHostUrl(url.value, account.origin)) {
    return yield* failure("https-address-required");
  }
  yield* account.assertCurrent;
  return yield* request;
});

/** The environment's own record: which teams it accepts, and whether its owner confirmed them. */
export const readTeamHostState = Effect.fn("teamHosts.hostState")(
  (account: PersonalHostAccount, environmentId: EnvironmentId) =>
    onEnvironment(
      environmentId,
      guarded(
        account,
        executeConnectedEnvironmentHttpRequest({
          ...hostRequestOptions,
          method: "GET",
          url: (urls) => urls.state(),
          request: ({ client, headers }) => client.state({ headers }),
        }),
      ),
    ),
);

/** A conflict here means the environment holds something else than what was reviewed. */
const staleHost = (error: PersonalHostError) =>
  error.reason === "host-conflict" ? changed() : error;

const decodeOrigins = Schema.decodeUnknownEffect(TeamHostOrigins);
const decodeShareOrigins = (origins: ReadonlyArray<string>) =>
  decodeOrigins(origins).pipe(Effect.mapError(() => failure("https-address-required")));
const decodeChallenge = Schema.decodeUnknownEffect(TeamHostChallengeClaims);
const decodeLinkChallenge = Schema.decodeUnknownEffect(TeamHostLinkChallengeClaims);
const decodeProof = Schema.decodeUnknownEffect(TeamHostEnrollmentProofClaims);
const decodeLinkProof = Schema.decodeUnknownEffect(TeamHostLinkApprovalProofClaims);

/** The claims of a token that `publicKeyPem` signed. */
const signedClaims = Effect.fnUntraced(function* (
  token: Redacted.Redacted<string>,
  publicKeyPem: string,
  typ: string,
) {
  const key = yield* importRelayPublicKey(publicKeyPem);
  if (!(yield* verifyCompactRelaySignature(token, key, typ))) return yield* mismatch();
  const { claims } = yield* Jwt.decodeUnverified(Redacted.value(token));
  return { claims, thumbprint: yield* Jwk.thumbprint(key) };
}, Effect.mapError(mismatch));

const sameOrigins = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((origin, index) => origin === right[index]);

/** Shares an environment for the first time, or again once its earlier share can not be used. */
const enroll = Effect.fn("teamHosts.enroll")(function* (
  account: PersonalHostAccount,
  input: SharingInput,
  held: TeamHostState,
  progress: Progress,
) {
  const { environmentId, teamId } = input;
  const origins = yield* decodeShareOrigins(input.origins);
  // The relay refuses somebody who may not start sharing before anything ends on the environment.
  const listed = yield* findSharedHost(account, (host) => host.environmentId === environmentId);
  const { enrollment: replaced } = held;
  const moves =
    replaced?.teamId === teamId &&
    !sameOrigins(replaced.origins, origins) &&
    !held.links?.length &&
    listed?.links.every((shared) => shared.teamId === teamId);
  if (
    !moves &&
    replaced?.profile === FULL_ACCESS &&
    listed?.status === "active" &&
    listed.enrollmentId === replaced.enrollmentId
  ) {
    // Both sides still hold it, so other teams may be using it.
    return yield* changed();
  }
  progress("start");
  if (replaced !== null) yield* unenroll(account, environmentId, replaced.enrollmentId);
  const resumes =
    listed !== null && listed.status !== "active" && listed.anchorTeam.teamId === teamId;
  if (listed !== null && !resumes && listed.status !== "disabled") yield* disable(account, listed);
  const challenge = yield* installationRequest(account, (relay, headers) =>
    relay.startEnrollment({
      headers,
      params: { teamId },
      payload: { environmentId, expectedRevision: resumes ? listed.revision : 0 },
    }),
  );
  const { enrollmentId, relaySigningPublicKey, relayIssuer } = challenge;
  const audience = teamHostEnvironmentAudience(environmentId);
  const relayKey = yield* signedClaims(
    challenge.challenge,
    relaySigningPublicKey,
    TEAM_HOST_CHALLENGE_TYP,
  );
  const request = yield* decodeChallenge(relayKey.claims).pipe(Effect.mapError(mismatch));
  if (
    relayIssuer !== account.origin ||
    challenge.environmentId !== environmentId ||
    challenge.teamId !== teamId ||
    request.iss !== account.origin ||
    request.aud !== audience ||
    request.sub !== account.accountId ||
    request.teamId !== teamId ||
    request.environmentId !== environmentId ||
    request.enrollmentId !== enrollmentId
  ) {
    return yield* mismatch();
  }

  progress("approve");
  const accepted = yield* onEnvironment(
    environmentId,
    guarded(
      account,
      executeConnectedEnvironmentHttpRequest({
        ...hostRequestOptions,
        method: "POST",
        url: (urls) => urls.enroll(),
        request: ({ client, headers }) =>
          client.enroll({
            headers,
            payload: {
              challenge: challenge.challenge,
              relayIssuer,
              relaySigningPublicKey,
              origins,
              profile: FULL_ACCESS,
            },
          }),
      }),
    ),
  ).pipe(Effect.mapError(staleHost));
  const claimed = yield* Jwt.decodeUnverified(Redacted.value(accepted.proof)).pipe(
    Effect.flatMap(({ claims }) => decodeProof(claims)),
    Effect.mapError(mismatch),
  );
  const hostKey = yield* signedClaims(
    accepted.proof,
    claimed.environmentPublicKey,
    TEAM_HOST_ENROLLMENT_TYP,
  );
  const { enrollment } = accepted;
  if (
    hostKey.thumbprint !== held.hostKeyThumbprint ||
    claimed.iss !== audience ||
    claimed.aud !== relayIssuer ||
    claimed.sub !== environmentId ||
    claimed.environmentId !== environmentId ||
    claimed.enrollmentId !== enrollmentId ||
    claimed.teamId !== teamId ||
    claimed.accountId !== account.accountId ||
    claimed.challengeId !== request.jti ||
    claimed.jti !== enrollmentId ||
    claimed.iat !== request.iat ||
    claimed.exp !== request.exp ||
    claimed.relayKeyThumbprint !== relayKey.thumbprint ||
    claimed.profile !== FULL_ACCESS ||
    !sameOrigins(claimed.origins, origins) ||
    enrollment.environmentId !== environmentId ||
    enrollment.enrollmentId !== enrollmentId ||
    enrollment.teamId !== teamId ||
    enrollment.relayIssuer !== relayIssuer ||
    enrollment.relaySigningPublicKey !== relaySigningPublicKey ||
    enrollment.profile !== FULL_ACCESS ||
    !sameOrigins(enrollment.origins, origins)
  ) {
    return yield* mismatch();
  }

  progress("complete");
  yield* installationRequest(account, (relay, headers) =>
    relay.completeEnrollment({
      headers,
      params: { teamId, enrollmentId },
      payload: {
        expectedRevision: challenge.revision,
        proof: accepted.proof,
        reviewedHostKeyThumbprint: held.hostKeyThumbprint,
        reviewedOrigins: origins,
        reviewedProfile: FULL_ACCESS,
      },
    }),
  ).pipe(Effect.retry({ times: 1, while: isRelayUnavailable }));
  return { environmentId, enrollmentId, teamId, approvalId: null } satisfies ShareTarget;
});

/**
 * Shares an environment that another team already has with one more. Null when the relay no longer
 * has the share this one would join.
 */
const link = Effect.fn("teamHosts.link")(function* (
  account: PersonalHostAccount,
  { environmentId, teamId }: SharingInput,
  trust: TeamHostEnrollment,
  progress: Progress,
) {
  const { enrollmentId } = trust;
  progress("start");
  const started = yield* relayRequest(account, (relay, headers) =>
    relay.startLink({
      headers,
      params: { teamId, enrollmentId },
      payload: { profile: FULL_ACCESS },
    }),
  ).pipe(
    Effect.catchIf(
      ({ reason }) => reason === "not-enrolled",
      () => Effect.succeed(null),
    ),
  );
  if (started === null) return null;
  // The environment pinned the relay's key when it was first shared, so only that key counts.
  const relayKey = yield* signedClaims(
    started.challenge,
    trust.relaySigningPublicKey,
    TEAM_HOST_LINK_CHALLENGE_TYP,
  );
  const request = yield* decodeLinkChallenge(relayKey.claims).pipe(Effect.mapError(mismatch));
  const audience = teamHostEnvironmentAudience(environmentId);
  const { approvalId, teamName } = started;
  if (
    started.teamId !== teamId ||
    started.enrollmentId !== enrollmentId ||
    started.environmentId !== environmentId ||
    request.iss !== trust.relayIssuer ||
    request.aud !== audience ||
    request.sub !== account.accountId ||
    request.environmentId !== environmentId ||
    request.enrollmentId !== enrollmentId ||
    request.teamId !== teamId ||
    request.teamName !== teamName ||
    request.approvalId !== approvalId ||
    request.profile !== FULL_ACCESS
  ) {
    return yield* mismatch();
  }

  progress("approve");
  const approved = yield* onEnvironment(
    environmentId,
    guarded(
      account,
      executeConnectedEnvironmentHttpRequest({
        ...hostRequestOptions,
        method: "POST",
        url: (urls) => urls.approveLink(),
        request: ({ client, headers }) =>
          client.approveLink({
            headers,
            payload: {
              challenge: started.challenge,
              enrollmentId,
              teamId,
              teamName,
              profile: FULL_ACCESS,
            },
          }),
      }),
    ),
  ).pipe(Effect.mapError(staleHost));
  const token = yield* Jwt.decodeUnverified(Redacted.value(approved.proof)).pipe(
    Effect.mapError(mismatch),
  );
  const proof = yield* decodeLinkProof(token.claims).pipe(Effect.mapError(mismatch));
  if (
    token.protectedHeader.typ !== TEAM_HOST_LINK_APPROVAL_TYP ||
    token.protectedHeader.alg !== "EdDSA" ||
    proof.iss !== audience ||
    proof.aud !== request.iss ||
    proof.sub !== environmentId ||
    proof.environmentId !== environmentId ||
    proof.enrollmentId !== enrollmentId ||
    proof.teamId !== teamId ||
    proof.teamName !== teamName ||
    proof.approvalId !== approvalId ||
    proof.jti !== approvalId ||
    proof.accountId !== request.sub ||
    proof.challengeId !== request.jti ||
    proof.iat !== request.iat ||
    proof.exp !== request.exp ||
    proof.relayKeyThumbprint !== relayKey.thumbprint ||
    proof.profile !== FULL_ACCESS ||
    approved.link.enrollmentId !== enrollmentId ||
    approved.link.teamId !== teamId ||
    approved.link.approvalId !== approvalId ||
    approved.link.profile !== FULL_ACCESS
  ) {
    return yield* mismatch();
  }

  progress("complete");
  yield* relayRequest(account, (relay, headers) =>
    relay.completeLink({
      headers,
      params: { teamId, enrollmentId },
      payload: { proof: approved.proof },
    }),
  );
  return { environmentId, enrollmentId, teamId, approvalId } satisfies ShareTarget;
});

export interface SharingInput {
  readonly environmentId: EnvironmentId;
  readonly teamId: string;
  readonly origins: ReadonlyArray<string>;
}

/** The accounts of a team that have full access through this share. */
export const listShareMembers = Effect.fn("teamHosts.members")(function* (
  account: PersonalHostAccount,
  { teamId, enrollmentId, approvalId }: ShareTarget,
) {
  const listed = yield* relayRequest(account, (relay, headers) =>
    relay.listGrants({ headers, params: { teamId, enrollmentId } }),
  );
  if (listed.approvalId !== approvalId) return yield* changed();
  return listed.grants;
});

/** Gives access to exactly the chosen members. Whoever loses it goes first. */
export const setShareMembers = Effect.fn("teamHosts.setMembers")(function* (
  account: PersonalHostAccount,
  share: ShareTarget,
  chosen: ReadonlySet<string>,
) {
  const { teamId, enrollmentId, approvalId } = share;
  const grants = yield* listShareMembers(account, share);
  const versions = new Map(grants.map(({ accountId, version }) => [accountId, version]));
  const put = (accountId: string, enabled: boolean) =>
    relayRequest(account, (relay, headers) =>
      relay.putGrant({
        headers,
        params: { teamId, enrollmentId, accountId },
        payload: {
          expectedVersion: versions.get(accountId) ?? 0,
          expectedApprovalId: approvalId,
          enabled,
          ...(enabled ? { profile: FULL_ACCESS } : {}),
        },
      }),
    );
  const enabled = grants.filter((grant) => grant.enabled);
  const holders = new Set(
    enabled.filter(({ profile }) => profile === FULL_ACCESS).map(({ accountId }) => accountId),
  );
  for (const { accountId } of enabled) if (!chosen.has(accountId)) yield* put(accountId, false);
  for (const accountId of chosen) if (!holders.has(accountId)) yield* put(accountId, true);
});

/** Turns full access on for one team. Call it only after the owner agreed to exactly this share. */
export const confirmShare = Effect.fn("teamHosts.confirm")(
  (
    account: PersonalHostAccount,
    { environmentId, enrollmentId, teamId, approvalId }: ShareTarget,
  ) =>
    onEnvironment(
      environmentId,
      guarded(
        account,
        executeConnectedEnvironmentHttpRequest({
          ...hostRequestOptions,
          method: "POST",
          url: (urls) => urls.confirm(),
          request: ({ client, headers }) =>
            client.confirm({
              headers,
              payload: { enrollmentId, teamId, ...(approvalId === null ? {} : { approvalId }) },
            }),
        }),
      ),
    ).pipe(Effect.asVoid, Effect.mapError(staleHost)),
);

/**
 * Shares an environment with a team and gives the chosen members full access. Each run starts from
 * what the environment and the relay hold now, so running it again finishes one that stopped half
 * way, also when only the reply was lost. The first team's share starts over for other addresses.
 */
export const shareWithTeam = Effect.fn("teamHosts.share")(function* (
  account: PersonalHostAccount,
  input: SharingInput & { readonly chosen: ReadonlySet<string> },
  progress: Progress,
) {
  const { environmentId, teamId, chosen } = input;
  progress("check");
  const [held, links] = yield* Effect.all([
    readTeamHostState(account, environmentId),
    teamShareLinks(account, teamId),
  ]);
  const { enrollment } = held;
  if (enrollment !== null && enrollment.relayIssuer !== account.origin) {
    return yield* failure("host-conflict");
  }
  const usable = enrollment?.profile === FULL_ACCESS ? enrollment : null;
  const own =
    usable?.teamId === teamId
      ? { approvalId: null, profile: usable.profile }
      : held.links?.find((approved) => approved.teamId === teamId);
  const moved =
    usable?.teamId === teamId &&
    !sameOrigins(usable.origins, yield* decodeShareOrigins(input.origins));
  const share =
    usable !== null &&
    !moved &&
    own?.profile === FULL_ACCESS &&
    links.some(
      ({ enrollmentId, approvalId }) =>
        enrollmentId === usable.enrollmentId && approvalId === own.approvalId,
    )
      ? { environmentId, enrollmentId: usable.enrollmentId, teamId, approvalId: own.approvalId }
      : ((usable !== null && usable.teamId !== teamId
          ? yield* link(account, input, usable, progress)
          : null) ?? (yield* enroll(account, input, held, progress)));
  progress("members");
  yield* setShareMembers(account, share, chosen);
  progress("confirm");
  yield* confirmShare(account, share);
});

const unenroll = (
  account: PersonalHostAccount,
  environmentId: EnvironmentId,
  enrollmentId: string,
) =>
  onEnvironment(
    environmentId,
    guarded(
      account,
      executeConnectedEnvironmentHttpRequest({
        ...hostRequestOptions,
        method: "POST",
        url: (urls) => urls.unenroll(),
        request: ({ client, headers }) => client.unenroll({ headers, payload: { enrollmentId } }),
      }),
    ),
  ).pipe(Effect.asVoid, Effect.mapError(staleHost));

/**
 * Ends a team's access on the environment, which signs its members out, and then in Connect. The
 * team it was first shared with carries the others, so stopping that one ends them all.
 */
export const stopSharing = Effect.fn("teamHosts.stop")(function* (
  account: PersonalHostAccount,
  { environmentId, enrollmentId, teamId, approvalId }: ShareTarget,
  progress: Progress,
) {
  progress("end");
  const { enrollment } = yield* readTeamHostState(account, environmentId);
  if (enrollment?.enrollmentId === enrollmentId) {
    yield* approvalId === null
      ? unenroll(account, environmentId, enrollmentId)
      : onEnvironment(
          environmentId,
          guarded(
            account,
            executeConnectedEnvironmentHttpRequest({
              ...hostRequestOptions,
              method: "POST",
              url: (urls) => urls.detachLink(),
              request: ({ client, headers }) =>
                client.detachLink({ headers, payload: { enrollmentId, teamId } }),
            }),
          ),
        ).pipe(Effect.mapError(staleHost));
    // Another relay's record is not this account's to end.
    if (enrollment.relayIssuer !== account.origin) return;
  }
  progress("unlist");
  yield* approvalId === null
    ? disableSharedHost(account, enrollmentId)
    : relayRequest(account, (relay, headers) =>
        relay.detachLink({ headers, params: { teamId, enrollmentId } }),
      ).pipe(
        Effect.catchIf(
          ({ reason }) => reason === "not-enrolled",
          // Either nothing is left to remove, or this account left the team and can not see it.
          () =>
            teamShareLinks(account, teamId).pipe(
              Effect.mapError((error) =>
                error.reason === "not-enrolled" ? failure("team-admin-required") : error,
              ),
            ),
        ),
        Effect.asVoid,
      );
});
