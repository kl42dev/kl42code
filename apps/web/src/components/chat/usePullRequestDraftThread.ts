import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { UnifiedSettings } from "@t3tools/contracts";
import { useStableCallback } from "../../hooks/useStableCallback";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { DraftId } from "../../composerDraftStore";
import { useStartThread } from "../../hooks/useHandleNewThread";
import { openPullRequestThreadDialog } from "./ChatOverlayHosts";
interface PullRequestDraftThreadInput {
  readonly routeKind: "server" | "draft";
  readonly draftId: DraftId | null;
  readonly isServerThread: boolean;
  readonly settings: UnifiedSettings;
  readonly projectGroupingSettings: ReturnType<typeof selectProjectGroupingSettings>;
  readonly activeProject: EnvironmentProject | null;
  readonly activeThreadKey: string | null;
  readonly canCheckoutPullRequestIntoThread: boolean;
}

/**
 * Checking out a pull request into a thread: opens the dialog, then puts the prepared branch or
 * worktree on the project's draft thread, reusing the one already open when there is one.
 */
export function usePullRequestDraftThread(input: PullRequestDraftThreadInput) {
  const {
    routeKind,
    draftId,
    isServerThread,
    settings,
    projectGroupingSettings,
    activeProject,
    activeThreadKey,
    canCheckoutPullRequestIntoThread,
  } = input;
  const startThread = useStartThread();

  const openPullRequestDialog = (reference?: string) => {
    if (!canCheckoutPullRequestIntoThread) {
      return;
    }
    if (activeThreadKey === null) return;
    openPullRequestThreadDialog(activeThreadKey, reference);
  };
  const openPullRequestDialogStable = useStableCallback(openPullRequestDialog);

  const handlePreparedPullRequestThread = async (input: {
    branch: string;
    worktreePath: string | null;
    pullRequestUrl: string;
  }) => {
    if (!activeProject) {
      throw new Error(m(msg("No active project is available for this pull request.")));
    }
    // The draft carries the pull request until its first send makes it a thread, which links it.
    await startThread({
      mode: "code",
      code: {
        projectRef: scopeProjectRef(activeProject.environmentId, activeProject.id),
        pullRequest: {
          activeDraftId: routeKind === "draft" ? draftId : null,
          reusesActiveDraft: !isServerThread,
          logicalProjectKey: deriveLogicalProjectKeyFromSettings(
            activeProject,
            projectGroupingSettings,
          ),
          runtimeMode: resolveProjectSettings(settings, activeProject.id, activeProject).settings
            .defaultRuntimeMode,
          branch: input.branch,
          worktreePath: input.worktreePath,
          envMode: input.worktreePath ? "worktree" : "local",
          checkoutPullRequest: { url: input.pullRequestUrl, branch: input.branch },
        },
      },
    });
  };
  const handlePreparedPullRequestThreadStable = useStableCallback(handlePreparedPullRequestThread);
  return {
    handlePreparedPullRequestThreadStable,
    openPullRequestDialogStable,
  };
}
