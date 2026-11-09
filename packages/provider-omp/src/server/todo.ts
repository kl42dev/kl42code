import type { OrchestrationV2PlanStep } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const OmpTodoPhases = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    tasks: Schema.Array(
      Schema.Struct({
        content: Schema.String,
        status: Schema.Literals(["pending", "in_progress", "completed", "abandoned", "blocked"]),
        blocker: Schema.optional(Schema.String),
      }),
    ),
  }),
);

const decodeOmpTodoPhases = Schema.decodeUnknownOption(OmpTodoPhases);

export function ompTodoSteps(input: unknown): ReadonlyArray<OrchestrationV2PlanStep> | undefined {
  const phases = decodeOmpTodoPhases(input);
  if (phases._tag === "None") return undefined;
  return phases.value.flatMap((phase, phaseIndex) =>
    phase.tasks.flatMap((task, taskIndex): OrchestrationV2PlanStep[] => {
      const content = task.content.trim();
      if (content.length === 0) return [];
      const name = phase.name.trim();
      const suffix =
        task.status === "abandoned"
          ? " (abandoned)"
          : task.status === "blocked"
            ? ` (blocked${task.blocker?.trim() ? `: ${task.blocker.trim()}` : ""})`
            : "";
      return [
        {
          id: `${phaseIndex}:${taskIndex}`,
          text: `${name ? `${name}: ` : ""}${content}${suffix}`,
          status:
            task.status === "completed" || task.status === "abandoned"
              ? "completed"
              : task.status === "in_progress"
                ? "running"
                : "pending",
        },
      ];
    }),
  );
}
