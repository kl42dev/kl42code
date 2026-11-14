import type { OrchestrationV2Run, ProviderInteractionMode } from "@t3tools/contracts";

/**
 * A message joins a running turn only in that turn's Build/Plan mode. A message with no mode of
 * its own, such as a notification or wake, follows the turn it joins. A run without a recorded
 * mode runs in the thread's, which cannot change while it is live without recording it first.
 */
export function messageMayJoinRun(
  run: Pick<OrchestrationV2Run, "interactionMode">,
  threadInteractionMode: ProviderInteractionMode,
  messageInteractionMode: ProviderInteractionMode | undefined,
): boolean {
  return (
    messageInteractionMode === undefined ||
    (run.interactionMode ?? threadInteractionMode) === messageInteractionMode
  );
}
