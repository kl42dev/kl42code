import { AuthOrchestrationOperateScope, AuthSessionId } from "@t3tools/contracts";
import { teamHostProfileForPermissions } from "@t3tools/contracts/teamHostAccess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as TeamHostEnrollments from "../persistence/TeamHostEnrollments.ts";
import * as ContextRescue from "./ContextRescueService.ts";

const make = Effect.gen(function* () {
  const sessions = yield* AuthSessions.AuthSessionRepository;
  const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;
  const verify: ContextRescue.ContextRescueAuthority["Service"]["verify"] = Effect.fn(
    "ContextRescueClientAuthority.verify",
  )(
    function* ({ principal }) {
      if (principal.kind !== "human") return false;
      const active = yield* sessions.getById({ sessionId: AuthSessionId.make(principal.key) });
      if (Option.isNone(active)) return false;
      const { scopes, expiresAt, revokedAt, teamEnrollmentId, teamId, teamApprovalId } =
        active.value;
      const now = yield* DateTime.now;
      if (
        revokedAt !== null ||
        expiresAt.epochMilliseconds <= now.epochMilliseconds ||
        !scopes.includes(AuthOrchestrationOperateScope)
      )
        return false;
      if (teamEnrollmentId === null) return true;
      const profile = teamHostProfileForPermissions(scopes);
      if (profile !== "trusted-operator" || (teamId === null) !== (teamApprovalId === null))
        return false;
      if (!(yield* enrollments.isActive(teamEnrollmentId))) return false;
      if (teamId === null || teamApprovalId === null) return true;
      return yield* enrollments.isLinkActive({
        enrollmentId: teamEnrollmentId,
        teamId,
        approvalId: teamApprovalId,
        profile,
      });
    },
    Effect.orElseSucceed(() => false),
  );
  return { capture: () => Effect.undefined, verify };
});

export const layer = Layer.effect(ContextRescue.ContextRescueAuthority, make).pipe(
  Layer.provide(Layer.merge(AuthSessions.layer, TeamHostEnrollments.layer)),
);
