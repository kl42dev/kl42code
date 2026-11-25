import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { LinkedThreadTarget } from "@t3tools/client-runtime/linked-thread";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  createDirectThreadToolsAtoms,
  selectThreadToolkitPolicySummary,
  type ThreadToolsDirectReadRequest,
} from "@t3tools/client-runtime/state/thread-tools";
import {
  classifyContextPolicyCommandError,
  quietLinkedAgentPanelProjectionAtom,
  selectAgentPanel,
} from "@t3tools/client-runtime/state/threads";
import type { CommandId, ScopedThreadRef, ThreadContextPolicy } from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { connectionAtomRuntime } from "../../connection/runtime";
import { m } from "../../i18n/messages";
import { useQuietThreadShell } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { environmentShell } from "../../state/shell";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  useRemoteEnvironmentRuntime,
  useSavedRemoteConnection,
} from "../../state/use-remote-environment-registry";
import { useQuietThreadStructure, useThreadSynchronized } from "../../state/use-thread-detail";
import type { ThreadToolsReadBinding } from "./agentTools.logic";

const CONTEXT_POLICY_PERMISSION_PROBE = { type: "thread.context-policy.set" } as const;

const mobileThreadTools = createDirectThreadToolsAtoms(connectionAtomRuntime, {
  labelPrefix: "mobile-agent-tools",
  serverConfigAtom: serverEnvironment.configValueAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  shellStateValueAtom: environmentShell.stateValueAtom,
  threadShellAtom: environmentThreadShells.quietThreadShellAtom,
  threadDetails: environmentThreadDetails,
});

export function useLinkedAgentPanel({
  viaEnvironmentId,
  environmentId,
  threadId,
  label,
}: LinkedThreadTarget) {
  const target = {
    environmentId: viaEnvironmentId,
    input: { environmentId, threadId },
  };
  const view = peerLinkEnvironment.lastThreadView(target);
  const projection = useAtomValue(quietLinkedAgentPanelProjectionAtom(view));
  const evidenceCurrent = useAtomValue(peerLinkEnvironment.threadViewFresh(target));
  return {
    panel: selectAgentPanel({
      connection: "linked",
      projection,
      evidenceCurrent,
      environmentLabel: label,
    }),
    toolkitPolicySummary: selectThreadToolkitPolicySummary(projection?.thread),
  };
}

export function useMobileAgentPanel(threadRef: ScopedThreadRef, projectPath: string | null) {
  const shell = useQuietThreadShell(threadRef);
  const projection = useQuietThreadStructure(threadRef)?.projection ?? null;
  const evidenceCurrent = useThreadSynchronized(threadRef);
  const environment = useRemoteEnvironmentRuntime(threadRef.environmentId);
  const connection = useSavedRemoteConnection(threadRef.environmentId);
  const config = environment?.serverConfig ?? null;
  const environmentLabel =
    connection?.environmentLabel ?? config?.environment.label ?? threadRef.environmentId;
  const panel = selectAgentPanel({
    shell,
    projection,
    config,
    projectPath,
    environmentLabel,
    evidenceCurrent,
  });
  // Share the controller's owner target and policy-summary observer with expanded reads
  // without opening cold owner detail streams.
  const toolsTarget = useAtomValue(mobileThreadTools.targetAtom(threadRef));
  const collapsedToolsSummary = useAtomValue(mobileThreadTools.summaryAtom(threadRef)).summary;
  return {
    panel,
    compactTarget: shell?.modelSelection ?? null,
    environmentLabel,
    collapsedToolsSummary,
    toolsTarget,
  };
}

export type SaveMobileContextPolicyResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly message: string;
      readonly outcome?: "rejected" | "unknown" | "unavailable";
      readonly cancelled?: true;
    };

export function useMobileContextPolicyActions(
  threadRef: ScopedThreadRef,
  enabled: boolean,
): {
  readonly canEdit: boolean;
  readonly savePolicy: (
    contextPolicy: ThreadContextPolicy | null,
    commandId: CommandId,
  ) => Promise<SaveMobileContextPolicyResult>;
} {
  const permitted = useAtomValue(
    orchestrationEnvironment.v2.dispatchCommand.permissionAtom(
      enabled ? threadRef.environmentId : null,
      CONTEXT_POLICY_PERMISSION_PROBE,
    ),
  );
  const dispatchCommand = useAtomCommand(orchestrationEnvironment.v2.dispatchCommand, {
    reportFailure: false,
  });
  const canEdit = enabled && permitted;
  const savePolicy = async (
    contextPolicy: ThreadContextPolicy | null,
    commandId: CommandId,
  ): Promise<SaveMobileContextPolicyResult> => {
    const result = await dispatchCommand({
      environmentId: threadRef.environmentId,
      input: {
        type: "thread.context-policy.set",
        commandId,
        threadId: threadRef.threadId,
        contextPolicy,
      },
    });
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) {
        return { ok: false, message: "", cancelled: true };
      }
      const error = squashAtomCommandFailure(result);
      return {
        ok: false,
        outcome: classifyContextPolicyCommandError(error),
        message: thrownErrorMessage(error, m) ?? m(msg("Could not save context policy.")),
      };
    }
    return { ok: true };
  };
  return { canEdit, savePolicy };
}

export function useDirectThreadTools(
  request: ThreadToolsDirectReadRequest,
): ThreadToolsReadBinding {
  const atom = mobileThreadTools.directAtom(request);
  const state = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  return { state, refresh };
}
