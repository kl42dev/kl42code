import {
  type CommandId,
  type OrchestrationV2ServerCommand,
  parseGoalCommand,
} from "@t3tools/contracts";
import * as Context from "effect/Context";

import { isNativeMaintenanceCommand } from "./CommandPolicy.ts";

export const AuthenticatedComposerCommand = Context.Reference<CommandId | undefined>(
  "t3/orchestration-v2/AuthenticatedComposerCommand",
  { defaultValue: () => undefined },
);

export function isHumanRescueComposerPrompt(
  command: Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>,
  authenticatedCommandId: CommandId | undefined,
): boolean {
  return (
    authenticatedCommandId === command.commandId &&
    command.createdBy === "user" &&
    (command.creationSource === "web" || command.creationSource === "mobile") &&
    command.guestMessageId === undefined &&
    command.context?.guest === undefined &&
    command.manualContinuationOfRunId === undefined &&
    command.restartContinuationOfRunId === undefined &&
    command.usageLimitContinuationOfRunId === undefined &&
    command.usageLimitRecoveryRequestId === undefined &&
    command.steerFollowUpOfRunId === undefined &&
    command.steerFollowUpAfterRunOrdinal === undefined &&
    command.deliveryIntent !== "steer" &&
    command.deliveryIntent !== "restart" &&
    command.dispatchMode.type !== "steer_active" &&
    command.dispatchMode.type !== "restart_active" &&
    command.scheduledTaskId === undefined &&
    command.senderThreadId === undefined &&
    command.linkedSender === undefined &&
    command.delegatedCompletion === undefined &&
    command.notification === undefined &&
    command.idleCompaction === undefined &&
    command.sourcePlanRef === undefined &&
    !isNativeMaintenanceCommand(command) &&
    parseGoalCommand(command) === null
  );
}
