import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { TeamHostEnrollments } from "../persistence/TeamHostEnrollments.ts";

/** Whether this host is shared with a team. An enrollment that can't be read counts as one. */
export const isTeamHost = (enrollments: Pick<TeamHostEnrollments["Service"], "current">) =>
  enrollments.current.pipe(
    Effect.map(Option.isSome),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("Turned MCP servers off: the team enrollment couldn't be read.", {
            cause,
          }).pipe(Effect.as(true)),
    ),
  );
