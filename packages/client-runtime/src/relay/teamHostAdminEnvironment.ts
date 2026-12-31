import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthRelayWriteScope,
  AuthTeamHostClientScopes,
  EnvironmentHttpConflictError,
  EnvironmentHttpForbiddenError,
  type EnvironmentId,
  sessionGrantsScope,
} from "@t3tools/contracts";
import {
  TEAM_HOST_ACCESS_VERSION,
  TEAM_HOST_ENROLLMENT_TYP,
  TEAM_HOST_LINK_APPROVAL_TYP,
  TEAM_HOST_LINK_APPROVAL_VERSION,
  TeamHostEnrollmentProofClaims,
  TeamHostLinkApprovalProofClaims,
  teamHostEnvironmentAudience,
  teamHostProfileForPermissions,
} from "@t3tools/contracts/teamHostAccess";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { importRelayPublicKey, verifyCompactRelaySignature } from "@t3tools/shared/relayJwt";
import type * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Jwk from "effect/jose/Jwk";
import * as Jwt from "effect/jose/Jwt";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { FetchHttpClient, HttpClient } from "effect/http";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import { executeConnectedEnvironmentHttpRequest } from "../state/environmentHttpAuth.ts";
import {
  createEnvironmentCommand,
  environmentConnectionAtom,
  runAtomCommand,
  squashAtomCommandFailure,
} from "../state/runtime.ts";
import type { createEnvironmentSessionAtoms } from "../state/session.ts";
import { TeamHostAdminError, type TeamHostTrustedAdmin } from "./teamHostAdmin.ts";
import { readTeamHostChallenge } from "./teamHostAdminRelay.ts";

type SessionAtoms = Pick<
  ReturnType<typeof createEnvironmentSessionAtoms>,
  "sessionStateAtom" | "preparedConnectionValueAtom"
>;

export function createTeamHostAdminEnvironmentAccess<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  sessions: SessionAtoms,
  relayOrigin: string,
) {
  return Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const result = get(sessions.sessionStateAtom(environmentId));
      const auth = result._tag === "Success" ? result.value : null;
      if (
        !auth ||
        !sessionGrantsScope(auth, AuthAccessWriteScope) ||
        !sessionGrantsScope(auth, AuthRelayWriteScope)
      )
        return null;
      const connection = AsyncResult.getOrElse(
        get(environmentConnectionAtom(runtime, environmentId)),
        () => null,
      );
      const prepared = Option.getOrNull(get(sessions.preparedConnectionValueAtom(environmentId)));
      if (
        !connection ||
        connection[0].phase !== "connected" ||
        Option.isNone(connection[1]) ||
        !prepared
      )
        return null;
      if (
        !prepared.descriptor ||
        (prepared.descriptor.capabilities.teamHostAccess !== TEAM_HOST_ACCESS_VERSION &&
          prepared.descriptor.capabilities.teamHostFullAccess !== TEAM_HOST_ACCESS_VERSION)
      )
        return null;
      const url = new URL(prepared.httpBaseUrl);
      if (
        url.origin === relayOrigin ||
        (url.protocol !== "https:" &&
          !(url.protocol === "http:" && isLocalLoopbackHost(url.hostname)))
      )
        return null;
      return {
        session: connection[1].value,
        origin: url.origin,
        generation: connection[0].generation,
        canConfirm:
          prepared.descriptor.capabilities.teamHostFullAccess === TEAM_HOST_ACCESS_VERSION &&
          AuthTeamHostClientScopes.every((scope) => sessionGrantsScope(auth, scope)),
        canApproveViewer: sessionGrantsScope(auth, AuthOrchestrationReadScope),
        canApproveOperator: sessionGrantsScope(auth, AuthOrchestrationOperateScope),
        supportsLinkApproval:
          prepared.descriptor.capabilities.teamHostLinkApproval === TEAM_HOST_LINK_APPROVAL_VERSION,
      };
    }),
  );
}

function captureTeamHostAdminEnvironment<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
  registry: AtomRegistry.AtomRegistry,
  access: ReturnType<typeof createTeamHostAdminEnvironmentAccess>,
  environmentId: EnvironmentId,
  fetch: typeof globalThis.fetch,
) {
  const read = () => registry.get(access(environmentId));

  const reviewed = read();
  if (!reviewed) return null;
  const isCurrent = () => {
    const current = read();
    return (
      current?.session === reviewed.session &&
      current.generation === reviewed.generation &&
      current.origin === reviewed.origin &&
      current.canConfirm === reviewed.canConfirm &&
      current.canApproveViewer === reviewed.canApproveViewer &&
      current.canApproveOperator === reviewed.canApproveOperator &&
      current.supportsLinkApproval === reviewed.supportsLinkApproval
    );
  };

  const run = async <A, RequestError>(
    assertAccount: () => void,
    request: Effect.Effect<A, RequestError, EnvironmentSupervisor | HttpClient.HttpClient | R>,
  ): Promise<A> => {
    const command = createEnvironmentCommand(runtime, {
      label: "team-host:trusted-admin-request",
      execute: Effect.fn("teamHostAdmin.requestOnTrustedEnvironment")(function* (_input: null) {
        const supervisor = yield* EnvironmentSupervisor;
        const http = yield* HttpClient.HttpClient;
        const verifyConnection = Effect.fn("teamHostAdmin.verifyTrustedEnvironment")(function* () {
          yield* Effect.sync(assertAccount);
          if (
            !isCurrent() ||
            Option.getOrNull(yield* SubscriptionRef.get(supervisor.session)) !== reviewed.session ||
            (yield* SubscriptionRef.get(supervisor.state)).phase !== "connected"
          ) {
            return yield* new TeamHostAdminError({ reason: "scopeChanged" });
          }
        });
        yield* verifyConnection();
        const descriptor = yield* fetchRemoteEnvironmentDescriptor({
          httpBaseUrl: reviewed.origin,
        }).pipe(
          Effect.provideService(FetchHttpClient.RequestInit, {
            credentials: "omit",
            redirect: "error",
            cache: "no-store",
          }),
          Effect.provideService(FetchHttpClient.Fetch, fetch),
        );
        if (descriptor.environmentId !== environmentId)
          return yield* new TeamHostAdminError({ reason: "scopeChanged" });
        if (
          descriptor.capabilities.teamHostAccess !== TEAM_HOST_ACCESS_VERSION &&
          descriptor.capabilities.teamHostFullAccess !== TEAM_HOST_ACCESS_VERSION
        ) {
          return yield* new TeamHostAdminError({ reason: "unsupportedHost" });
        }
        // The API client applies its base URL during request preprocessing.
        const pinned = HttpClient.transform(http, (send, outbound) =>
          verifyConnection().pipe(
            Effect.orDie,
            Effect.andThen(
              Effect.sync(() => {
                if (new URL(outbound.url).origin !== reviewed.origin) {
                  throw new TeamHostAdminError({ reason: "scopeChanged" });
                }
              }),
            ),
            Effect.andThen(send),
          ),
        );
        return yield* request.pipe(
          Effect.provideService(HttpClient.HttpClient, pinned),
          Effect.provideService(FetchHttpClient.Fetch, fetch),
        );
      }),
    });
    const result = await runAtomCommand(
      registry,
      command,
      { environmentId, input: null },
      { reportFailure: false },
    );
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    return result.value;
  };

  return {
    isCurrent,
    run,
    canConfirm: reviewed.canConfirm,
    canApproveViewer: reviewed.canApproveViewer,
    canApproveOperator: reviewed.canApproveOperator,
    supportsLinkApproval: reviewed.supportsLinkApproval,
  };
}

const isConflict = Schema.is(EnvironmentHttpConflictError);
const isForbidden = Schema.is(EnvironmentHttpForbiddenError);
const decodeProofClaims = Schema.decodeUnknownEffect(TeamHostEnrollmentProofClaims);
const decodeLinkProofClaims = Schema.decodeUnknownEffect(TeamHostLinkApprovalProofClaims);
const hostRequestOptions = {
  group: "teamHost",
  requestInit: { credentials: "omit", redirect: "error", cache: "no-store" },
  timeoutMs: 8_000,
} as const;

function hostRequestFailure(error: { readonly _tag: string }, accepting = false) {
  const original = "cause" in error ? error.cause : error;
  if (isConflict(original) || (accepting && error._tag === "EnvironmentAuthInvalidError")) {
    return new TeamHostAdminError({ reason: "staleVersion" });
  }
  if (
    isForbidden(original) ||
    error._tag === "EnvironmentScopeRequiredError" ||
    error._tag === "EnvironmentAuthInvalidError"
  ) {
    return new TeamHostAdminError({ reason: "permissionDenied" });
  }
  return new TeamHostAdminError({ reason: "unavailable" });
}

export function createTeamHostTrustedAdmin<R, E>(input: {
  readonly runtime: Atom.AtomRuntime<
    EnvironmentRegistry | HttpClient.HttpClient | Digest.Digest | R,
    E
  >;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly access: ReturnType<typeof createTeamHostAdminEnvironmentAccess>;
  readonly environmentId: EnvironmentId;
  readonly fetch: typeof globalThis.fetch;
}): TeamHostTrustedAdmin | null {
  const { environmentId } = input;
  const connection = captureTeamHostAdminEnvironment(
    input.runtime,
    input.registry,
    input.access,
    environmentId,
    input.fetch,
  );
  if (!connection) return null;

  return {
    isCurrent: connection.isCurrent,
    canApproveViewer: connection.canApproveViewer,
    canApproveOperator: connection.canApproveOperator,
    supportsLinkApproval: connection.supportsLinkApproval,
    status: (assertCurrent) =>
      connection.run(
        assertCurrent,
        executeConnectedEnvironmentHttpRequest({
          ...hostRequestOptions,
          method: "GET",
          url: (urls) => urls.state(),
          request: ({ client, headers }) => client.state({ headers }),
        }).pipe(Effect.mapError((error) => hostRequestFailure(error))),
      ),
    accept: (assertCurrent, challenge, approval, expectedHostKey) =>
      connection.run(
        assertCurrent,
        Effect.gen(function* () {
          const request = yield* readTeamHostChallenge(challenge.challenge);
          const accepted = yield* executeConnectedEnvironmentHttpRequest({
            ...hostRequestOptions,
            method: "POST",
            url: (urls) => urls.enroll(),
            request: ({ client, headers }) =>
              client.enroll({
                headers,
                payload: {
                  challenge: challenge.challenge,
                  relayIssuer: challenge.relayIssuer,
                  relaySigningPublicKey: challenge.relaySigningPublicKey,
                  ...approval,
                },
              }),
          }).pipe(Effect.mapError((error) => hostRequestFailure(error, true)));
          const decoded = yield* Jwt.decodeUnverified(Redacted.value(accepted.proof)).pipe(
            Effect.mapError(() => new TeamHostAdminError({ reason: "reviewMismatch" })),
          );
          const proof = yield* decodeProofClaims(decoded.claims).pipe(
            Effect.mapError(() => new TeamHostAdminError({ reason: "reviewMismatch" })),
          );
          const audience = teamHostEnvironmentAudience(environmentId);
          if (
            proof.iss !== audience ||
            proof.aud !== challenge.relayIssuer ||
            proof.sub !== environmentId ||
            proof.environmentId !== environmentId ||
            proof.enrollmentId !== challenge.enrollmentId ||
            proof.teamId !== challenge.teamId ||
            proof.accountId !== request.sub ||
            proof.challengeId !== request.jti ||
            proof.jti !== challenge.enrollmentId ||
            proof.iat !== request.iat ||
            proof.exp !== request.exp ||
            proof.relayKeyThumbprint !== challenge.relayKeyThumbprint ||
            proof.profile !== approval.profile ||
            proof.origins.length !== approval.origins.length ||
            !proof.origins.every((origin, index) => origin === approval.origins[index])
          ) {
            return yield* new TeamHostAdminError({ reason: "reviewMismatch" });
          }
          const hostKeyThumbprint = yield* verifyTeamHostProof(
            accepted.proof,
            proof.environmentPublicKey,
            expectedHostKey,
          );
          return { ...accepted, hostKeyThumbprint };
        }),
      ),
    unlink: (assertCurrent, enrollmentId) =>
      connection.run(
        assertCurrent,
        executeConnectedEnvironmentHttpRequest({
          ...hostRequestOptions,
          method: "POST",
          url: (urls) => urls.unenroll(),
          request: ({ client, headers }) => client.unenroll({ headers, payload: { enrollmentId } }),
        }).pipe(
          Effect.asVoid,
          Effect.mapError((error) => hostRequestFailure(error)),
        ),
      ),
    approveLink: (assertCurrent, request, expectedRelayKeyThumbprint, expectedChallenge) =>
      connection.run(
        assertCurrent,
        Effect.gen(function* () {
          if (!connection.supportsLinkApproval) {
            return yield* new TeamHostAdminError({ reason: "unsupportedHost" });
          }
          const approved = yield* executeConnectedEnvironmentHttpRequest({
            ...hostRequestOptions,
            method: "POST",
            url: (urls) => urls.approveLink(),
            request: ({ client, headers }) => client.approveLink({ headers, payload: request }),
          }).pipe(Effect.mapError((error) => hostRequestFailure(error, true)));
          const decoded = yield* Jwt.decodeUnverified(Redacted.value(approved.proof)).pipe(
            Effect.filterOrFail(
              (token) =>
                token.protectedHeader.typ === TEAM_HOST_LINK_APPROVAL_TYP &&
                token.protectedHeader.alg === "EdDSA",
              () => new TeamHostAdminError({ reason: "linkProofInvalid" }),
            ),
            Effect.mapError(() => new TeamHostAdminError({ reason: "linkProofInvalid" })),
          );
          const proof = yield* decodeLinkProofClaims(decoded.claims).pipe(
            Effect.mapError(() => new TeamHostAdminError({ reason: "linkProofInvalid" })),
          );
          const audience = teamHostEnvironmentAudience(environmentId);
          if (
            proof.iss !== audience ||
            proof.aud !== expectedChallenge.iss ||
            proof.sub !== environmentId ||
            proof.environmentId !== environmentId ||
            proof.enrollmentId !== request.enrollmentId ||
            proof.teamId !== request.teamId ||
            proof.teamName !== request.teamName ||
            proof.approvalId !== expectedChallenge.approvalId ||
            proof.jti !== expectedChallenge.approvalId ||
            proof.accountId !== expectedChallenge.sub ||
            proof.challengeId !== expectedChallenge.jti ||
            proof.iat !== expectedChallenge.iat ||
            proof.exp !== expectedChallenge.exp ||
            proof.relayKeyThumbprint !== expectedRelayKeyThumbprint ||
            proof.profile !== request.profile ||
            teamHostProfileForPermissions(proof.permissions) !== request.profile ||
            approved.link.enrollmentId !== request.enrollmentId ||
            approved.link.teamId !== request.teamId ||
            approved.link.teamName !== request.teamName ||
            approved.link.approvalId !== expectedChallenge.approvalId ||
            approved.link.profile !== request.profile ||
            approved.visibility.teamId !== request.teamId ||
            approved.visibility.teamName !== request.teamName ||
            approved.visibility.profile !== request.profile ||
            approved.visibility.sharedThreads !== true
          ) {
            return yield* new TeamHostAdminError({ reason: "linkProofInvalid" });
          }
          return approved;
        }),
      ),
    ...(connection.canConfirm && {
      confirm: (assertCurrent, request) =>
        connection.run(
          assertCurrent,
          executeConnectedEnvironmentHttpRequest({
            ...hostRequestOptions,
            method: "POST",
            url: (urls) => urls.confirm(),
            request: ({ client, headers }) => client.confirm({ headers, payload: request }),
          }).pipe(Effect.mapError((error) => hostRequestFailure(error))),
        ),
    }),
    detachLink: (assertCurrent, request) =>
      connection.run(
        assertCurrent,
        Effect.gen(function* () {
          if (!connection.supportsLinkApproval) {
            return yield* new TeamHostAdminError({ reason: "unsupportedHost" });
          }
          return yield* executeConnectedEnvironmentHttpRequest({
            ...hostRequestOptions,
            method: "POST",
            url: (urls) => urls.detachLink(),
            request: ({ client, headers }) => client.detachLink({ headers, payload: request }),
          }).pipe(Effect.mapError((error) => hostRequestFailure(error)));
        }),
      ),
  };
}

const verifyTeamHostProof = Effect.fn("teamHostAdmin.verifyHostProof")(
  function* (proof: Redacted.Redacted<string>, publicKeyPem: string, expectedHostKey: string) {
    const key = yield* importRelayPublicKey(publicKeyPem);
    const hostKeyThumbprint = yield* Jwk.thumbprint(key);
    if (
      hostKeyThumbprint !== expectedHostKey ||
      !(yield* verifyCompactRelaySignature(proof, key, TEAM_HOST_ENROLLMENT_TYP))
    ) {
      return yield* new TeamHostAdminError({ reason: "reviewMismatch" });
    }
    return hostKeyThumbprint;
  },
  Effect.mapError(() => new TeamHostAdminError({ reason: "reviewMismatch" })),
);
