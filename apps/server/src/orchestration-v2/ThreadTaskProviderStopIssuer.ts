import {
  AuthOrchestrationOperateScope,
  DEFAULT_THREAD_TASKS_POLICY,
  resolveThreadTaskPermission,
  ThreadTasksError,
  type ServerAuthPolicy,
  type ThreadTasksPolicy,
} from "@t3tools/contracts";
import {
  teamHostAllowsProfile,
  teamHostProfileForPermissions,
} from "@t3tools/contracts/teamHostAccess";
import type { OfferResult } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { sessionAllowedByDestinationPolicy } from "../auth/EnvironmentAuth.ts";
import * as EnvironmentAuthPolicy from "../auth/EnvironmentAuthPolicy.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as TeamHostEnrollments from "../persistence/TeamHostEnrollments.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { ExactTaskStopSettlement, makeExactTaskStopSettlement } from "./ExactTaskStopSettlement.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { readExactProviderOwner } from "./ThreadTaskStopFences.ts";
import { ThreadTasksPolicyService } from "./ThreadTaskStopPlanning.ts";
import type {
  ExactStopClaimTicket,
  ThreadTaskIssueTarget,
  ThreadTaskStopIssuer,
} from "./ThreadTaskStopService.ts";
import { ThreadTaskStopStore } from "./ThreadTaskStopStore.ts";

const mapUnavailable = () => new ThreadTasksError({ reason: "unavailable" });

/** Only the committed worker can call the issuer with a fresh single-use crash-fence ticket. */
export interface ThreadTaskExactProviderStopPort {
  readonly issueCommitted: (ticket: ExactStopClaimTicket) => Effect.Effect<void, ThreadTasksError>;
}

/** Tasks checks exact availability here. Only the legacy Force route reads issue. */
export class ThreadTaskProviderStopIssuer extends Context.Service<
  ThreadTaskProviderStopIssuer,
  {
    readonly issue?: ThreadTaskStopIssuer["issue"];
    readonly exact?: ThreadTaskExactProviderStopPort;
  }
>()("t3/orchestration-v2/ThreadTaskProviderStopIssuer") {}

/** The legacy router and exact issuer use the destination's current authenticated grant. */
export const authorizeDelayedTarget = Effect.fn("ThreadTaskStopService.authorizeDelayedTarget")(
  function* (input: {
    readonly authSessions: AuthSessions.AuthSessionRepository["Service"];
    readonly enrollments: TeamHostEnrollments.TeamHostEnrollments["Service"];
    readonly managedPolicy: ManagedPolicy.ManagedPolicy["Service"];
    readonly authPolicy?: ServerAuthPolicy | undefined;
    readonly policy: ThreadTasksPolicy;
    readonly selectionKind: "row" | "all";
    readonly target:
      | Extract<ThreadTaskIssueTarget, { readonly kind: "tasks" }>
      | Pick<
          Extract<ThreadTaskIssueTarget, { readonly kind: "composer" }>,
          "kind" | "owner" | "authority"
        >;
  }): Effect.fn.Return<AuthSessions.AuthSessionRecord | null, ThreadTasksError> {
    const { authSessions, enrollments, managedPolicy, authPolicy, policy, selectionKind, target } =
      input;
    const { authority } = target;
    if (!authority.scopes.includes(AuthOrchestrationOperateScope)) {
      return null;
    }
    if (target.kind === "tasks") {
      const actionPermissionClass =
        target.target.candidate.kind === "completionCohort"
          ? "all"
          : target.target.candidate.selection.action;
      if (resolveThreadTaskPermission(authority.audience, actionPermissionClass, policy) === null) {
        return null;
      }
      if (
        selectionKind === "all" &&
        resolveThreadTaskPermission(authority.audience, "all", policy) === null
      ) {
        return null;
      }
    } else if (authority.audience !== "ordinary" && authority.audience !== "trusted-operator") {
      return null;
    }

    const stored = yield* authSessions
      .getById({ sessionId: authority.sessionId })
      .pipe(Effect.mapError(mapUnavailable));
    if (Option.isNone(stored)) {
      return null;
    }
    const session = stored.value;
    const now = yield* DateTime.now;
    if (
      session.revokedAt !== null ||
      session.expiresAt.epochMilliseconds <= now.epochMilliseconds ||
      session.subject !== authority.principal ||
      !session.scopes.includes(AuthOrchestrationOperateScope)
    ) {
      return null;
    }
    if (
      !sessionAllowedByDestinationPolicy({
        managedPolicy,
        authPolicy,
        session: {
          subject: session.subject,
          client: session.client,
          isTeamHost: session.teamEnrollmentId !== null,
        },
      })
    ) {
      return null;
    }

    if (authority.audience === "ordinary") {
      return session.teamEnrollmentId === null ? session : null;
    }

    if (authority.audience === "trusted-operator" || authority.audience === "viewer") {
      if (session.teamEnrollmentId === null) {
        return null;
      }
      if (teamHostProfileForPermissions(session.scopes) !== authority.audience) {
        return null;
      }
      const enrollment = yield* enrollments.current.pipe(Effect.mapError(mapUnavailable));
      if (
        Option.isNone(enrollment) ||
        enrollment.value.environmentId !== target.owner.environmentId ||
        enrollment.value.enrollmentId !== session.teamEnrollmentId ||
        !teamHostAllowsProfile(enrollment.value.profile, authority.audience)
      ) {
        return null;
      }
      if ((session.teamId === null) !== (session.teamApprovalId === null)) {
        return null;
      }
      if (session.teamId !== null && session.teamApprovalId !== null) {
        const linkActive = yield* enrollments
          .isLinkActive({
            enrollmentId: session.teamEnrollmentId,
            teamId: session.teamId,
            approvalId: session.teamApprovalId,
            profile: authority.audience,
          })
          .pipe(Effect.mapError(mapUnavailable));
        if (!linkActive) {
          return null;
        }
      }
      return session;
    }

    return null;
  },
);

const PRE_OFFER_BUDGET_MS = 2_000;
const policyDenied = { state: "refused", reason: "policy_denied" } as const;
const stale = { state: "refused", reason: "stale_generation" } as const;
const retryableFailure = { state: "failed", reason: "execution_failed", retryable: true } as const;

const make = Effect.gen(function* () {
  const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const sql = yield* SqlClient.SqlClient;
  const store = yield* ThreadTaskStopStore;
  const authSessions = yield* AuthSessions.AuthSessionRepository;
  const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;
  const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
  const authPolicyOpt = yield* Effect.serviceOption(EnvironmentAuthPolicy.EnvironmentAuthPolicy);
  const authPolicy = Option.isSome(authPolicyOpt)
    ? (yield* authPolicyOpt.value.getDescriptor()).policy
    : undefined;
  const policy = Option.getOrElse(
    yield* Effect.serviceOption(ThreadTasksPolicyService),
    () => DEFAULT_THREAD_TASKS_POLICY,
  );
  const gate = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerEnvironment.ThreadTaskActionsGate),
  );
  const clock = yield* Clock.Clock;
  const settlement = yield* makeExactTaskStopSettlement;

  const issueCommitted: ThreadTaskExactProviderStopPort["issueCommitted"] = Effect.fn(
    "ThreadTaskProviderStopIssuer.issueCommitted",
  )(function* (ticket) {
    const claim = ticket.consume();
    if (claim === undefined) return;
    const { target, capture, selectionKind, job } = claim;
    if (capture.native.action !== "interruptTurn") {
      job.finish({ state: "unsupported", reason: "provider_unsupported" });
      return;
    }

    // Each attempt owns a distinct permit, even if a timed-out preparation completes later.
    for (let index = 0; index < 2; index++) {
      const attempt = job.openAttempt();
      const deadline = clock.currentTimeMillisUnsafe() + PRE_OFFER_BUDGET_MS;
      const tryOnce = Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* (): Effect.fn.Return<OfferResult, ThreadTasksError> {
          if (gate?.isEnabledSync() !== true) return { kind: "zero_send", outcome: policyDenied };
          const prepared = yield* restore(manager.prepareExactStop(capture));
          if (prepared.kind === "zero_send") return prepared;
          const request = prepared.request;

          return yield* restore(
            sql
              .withTransaction(
                Effect.gen(function* (): Effect.fn.Return<
                  OfferResult,
                  ThreadTasksError | import("effect/sql/SqlError").SqlError
                > {
                  if (!(yield* store.isThreadLive(capture.threadId))) {
                    return {
                      kind: "zero_send",
                      outcome: { state: "refused", reason: "thread_deleted" },
                    };
                  }
                  const session = yield* authorizeDelayedTarget({
                    authSessions,
                    enrollments,
                    managedPolicy,
                    authPolicy,
                    policy,
                    selectionKind,
                    target,
                  });
                  if (session === null) return { kind: "zero_send", outcome: policyDenied };
                  const issued = yield* store.readExactClaim(target);
                  if (
                    Option.isNone(issued) ||
                    issued.value.phase !== "issued" ||
                    issued.value.outcomeState !== "accepted"
                  ) {
                    return { kind: "zero_send", outcome: retryableFailure };
                  }
                  if (
                    !(yield* readExactProviderOwner(capture).pipe(
                      Effect.provideService(SqlClient.SqlClient, sql),
                    ))
                  ) {
                    return { kind: "zero_send", outcome: stale };
                  }
                  return yield* request.tryOffer(() => {
                    const now = clock.currentTimeMillisUnsafe();
                    if (now >= deadline) return retryableFailure;
                    return gate.isEnabledSync() && now < session.expiresAt.epochMilliseconds
                      ? undefined
                      : policyDenied;
                  }, attempt.admission);
                }),
              )
              .pipe(
                Effect.provideService(SqlClient.BeginTransaction, "BEGIN IMMEDIATE"),
                Effect.catchCauseIf(
                  (cause) => attempt.admitted() && !Cause.hasInterruptsOnly(cause),
                  () => Effect.succeed({ kind: "admitted" } as const),
                ),
                Effect.catchTags({ SqlError: () => mapUnavailable() }),
                Effect.tap(() =>
                  attempt.admitted() ? request.afterOffer.pipe(Effect.ignoreCause) : Effect.void,
                ),
              ),
          ).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                attempt.close();
                if (!attempt.admitted()) request.dispose();
              }),
            ),
          );
        }),
      );

      const result = yield* tryOnce.pipe(
        Effect.timeoutOption(PRE_OFFER_BUDGET_MS),
        Effect.ensuring(Effect.sync(attempt.close)),
      );
      if (attempt.admitted() || Option.isNone(result)) return;
      if (result.value.kind === "zero_send") {
        job.finish(result.value.outcome);
        return;
      }
      if (result.value.kind !== "recheck") return;
    }
  });

  return Context.make(ThreadTaskProviderStopIssuer, { exact: { issueCommitted } }).pipe(
    Context.add(ExactTaskStopSettlement, settlement),
  );
});

/** Runtime assembly provides this same layer to the worker, Tasks services and shutdown. */
export const layerExactTaskStopIssuer = Layer.effectContext(make);
