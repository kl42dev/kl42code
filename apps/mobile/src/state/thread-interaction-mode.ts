import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProviderInteractionMode, ThreadId } from "@t3tools/contracts";

import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import { threadEnvironment } from "./threads";
import {
  releaseComposerDraftInteractionMode,
  updateComposerDraftSettings,
} from "./use-composer-drafts";

/** Saves an existing thread's Build/Plan mode now; the thread stays the source of truth. */
export function selectThreadInteractionMode(
  ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  interactionMode: ProviderInteractionMode,
): void {
  const threadKey = scopedThreadKey(ref.environmentId, ref.threadId);
  updateComposerDraftSettings(threadKey, { interactionMode });
  // Released on any reply, so a failed save or another client's later change shows.
  void runAtomCommand(
    appAtomRegistry,
    threadEnvironment.setInteractionMode,
    {
      environmentId: ref.environmentId,
      input: {
        threadId: ref.threadId,
        interactionMode,
        createdAt: new Date().toISOString(),
      },
    },
    { label: "change mode", reportFailure: true, reportDefect: true },
  ).then(() => releaseComposerDraftInteractionMode(threadKey, interactionMode));
}
