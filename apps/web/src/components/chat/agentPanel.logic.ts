import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { LinkedThreadTarget } from "@t3tools/client-runtime/linked-thread";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  createDirectThreadToolsAtoms,
  selectLinkedThreadToolsState,
  selectThreadToolkitPolicySummary,
  type ThreadToolsReadState,
} from "@t3tools/client-runtime/state/thread-tools";
import {
  classifyContextPolicyCommandError,
  quietLinkedAgentPanelProjectionAtom,
  selectAgentPanel,
  selectAgentPanelThreadCosts,
  type AgentPanelConfig,
} from "@t3tools/client-runtime/state/threads";
import {
  canSwitchThreadTools,
  threadMcpServerPatch,
  threadMcpServers,
  threadMcpServersOffReason,
  type ThreadMcpServer,
} from "@t3tools/client-runtime/tools-settings";
import { CommandId, type ScopedThreadRef, type ThreadContextPolicy } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { getCommandPaletteOpener } from "../../commandPaletteStore";
import {
  canReturnFocusTo,
  requestWorkspaceContentFocus,
  requestWorkspaceFocus,
} from "../../lib/workspaceFocus";
import {
  agentTasksHeadingSelector,
  rightPanelHostRef,
  useRightPanelStore,
} from "../../rightPanelStore";
import { randomUUID } from "../../lib/utils";
import { connectionAtomRuntime } from "../../connection/runtime";
import { m } from "../../i18n/messages";
import {
  useQuietThreadProjection,
  useQuietThreadShell,
  useThreadSynchronized,
} from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useIsTeamShare } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { environmentShell } from "../../state/shell";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

const CONTEXT_POLICY_PERMISSION_PROBE = { type: "thread.context-policy.set" } as const;

const EMPTY_LINKED_PROJECTION_ATOM = Atom.make(null).pipe(
  Atom.withLabel("web-agent-tools:linked-collapsed"),
);

const webThreadTools = createDirectThreadToolsAtoms(connectionAtomRuntime, {
  labelPrefix: "web-agent-tools",
  serverConfigAtom: serverEnvironment.configValueAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  shellStateValueAtom: environmentShell.stateValueAtom,
  threadShellAtom: environmentThreadShells.quietThreadShellAtom,
  threadDetails: environmentThreadDetails,
});

const agentPanelOpeners = new Map<string, WeakRef<HTMLElement>>();

export function rememberAgentPanelOpener(ref: ScopedThreadRef, opener: HTMLElement | null) {
  const key = scopedThreadKey(rightPanelHostRef(ref));
  if (opener === null || opener === document.body) {
    agentPanelOpeners.delete(key);
    return;
  }
  agentPanelOpeners.set(key, new WeakRef(opener));
}

export function restoreAgentPanelOpener(ref: ScopedThreadRef) {
  const key = scopedThreadKey(rightPanelHostRef(ref));
  const opener = agentPanelOpeners.get(key)?.deref() ?? null;
  agentPanelOpeners.delete(key);
  if (opener !== null && canReturnFocusTo(opener)) {
    opener.focus({ preventScroll: true });
    return;
  }
  requestWorkspaceContentFocus();
}

export function openAgentTasks(
  ref: ScopedThreadRef,
  options?: { readonly opener?: HTMLElement | null },
) {
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const candidate =
    options !== undefined && "opener" in options
      ? (options.opener ?? null)
      : (getCommandPaletteOpener() ?? active);
  if (
    candidate !== null &&
    candidate.closest('[data-workspace-area="panel"]') === null &&
    candidate.closest("[data-command-palette]") === null
  ) {
    rememberAgentPanelOpener(ref, candidate);
  } else if (options !== undefined && "opener" in options && candidate === null) {
    rememberAgentPanelOpener(ref, null);
  }
  useRightPanelStore.getState().openAgentSection(ref, "tasks");
  // Overrides the generic panel-area focus request queued by rightPanelStore subscribers
  // using the thread-scoped selector so another panel's Tasks heading cannot satisfy it.
  requestWorkspaceFocus({ area: "panel", selector: agentTasksHeadingSelector(ref) });
}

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
  return selectAgentPanel({
    connection: "linked",
    projection,
    environmentLabel: label,
  });
}

export function useWebAgentPanel(input: {
  readonly threadRef: ScopedThreadRef;
  readonly config: AgentPanelConfig | null;
  readonly projectPath: string | null;
  readonly environmentLabel: string;
}) {
  const projection = useQuietThreadProjection(input.threadRef)?.projection ?? null;
  const shell = useQuietThreadShell(input.threadRef);
  const evidenceCurrent = useThreadSynchronized(input.threadRef);
  return selectAgentPanel({
    projection,
    shell,
    config: input.config,
    projectPath: input.projectPath,
    environmentLabel: input.environmentLabel,
    evidenceCurrent,
  });
}

export function useWebAgentPanelThreadCosts(
  threadRef: ScopedThreadRef,
  config: Pick<AgentPanelConfig, "environment"> | null,
) {
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const shell = useQuietThreadShell(threadRef);
  return selectAgentPanelThreadCosts(config, projection, shell);
}

export function useWebAgentTools(
  threadRef: ScopedThreadRef,
  expanded: boolean,
): {
  readonly state: ThreadToolsReadState;
  readonly refresh: () => void;
} {
  const atom = webThreadTools.directAtom({
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
    expanded,
  });
  const state = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  return { state, refresh };
}

export type SaveThreadContextPolicyResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly message: string;
      readonly outcome?: "rejected" | "unknown" | "unavailable";
      readonly cancelled?: true;
    };

export function useWebContextPolicyActions(
  threadRef: ScopedThreadRef,
  enabled: boolean,
): {
  readonly canEdit: boolean;
  readonly savePolicy: (
    contextPolicy: ThreadContextPolicy | null,
    commandId: CommandId,
  ) => Promise<SaveThreadContextPolicyResult>;
} {
  // Passing null when disabled skips subscribing to sessionStateAtom on older servers and idle views.
  const permitted = useAtomValue(
    orchestrationEnvironment.v2.dispatchCommand.permissionAtom(
      enabled ? threadRef.environmentId : null,
      CONTEXT_POLICY_PERMISSION_PROBE,
    ),
  );
  const dispatchCommand = useAtomCommand(orchestrationEnvironment.v2.dispatchCommand);
  const canEdit = enabled && permitted;
  const savePolicy = async (
    contextPolicy: ThreadContextPolicy | null,
    commandId: CommandId,
  ): Promise<SaveThreadContextPolicyResult> => {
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

const TOOL_OVERRIDES_PERMISSION_PROBE = { type: "thread.tool-overrides.set" } as const;

export type ThreadMcpServersView =
  | { readonly kind: "disabled"; readonly reason: string }
  | {
      readonly kind: "servers";
      readonly servers: ReadonlyArray<ThreadMcpServer>;
      readonly canEdit: boolean;
      /** The thread is working, so a switch has to wait. */
      readonly busy: boolean;
      /** Resolves to what went wrong, or null once saved. */
      readonly switchServer: (server: ThreadMcpServer, enabled: boolean) => Promise<string | null>;
    };

/** The MCP servers this thread's sessions get, or null where there is nothing to show. */
export function useThreadMcpServers(
  threadRef: ScopedThreadRef,
  supported: boolean,
): ThreadMcpServersView | null {
  const { environmentId, threadId } = threadRef;
  const isTeamShare = useIsTeamShare(environmentId);
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const enabled = supported && !isTeamShare && projection !== null;
  const permitted = useAtomValue(
    orchestrationEnvironment.v2.dispatchCommand.permissionAtom(
      enabled ? environmentId : null,
      TOOL_OVERRIDES_PERMISSION_PROBE,
    ),
  );
  const list = useEnvironmentQuery(
    enabled ? serverEnvironment.agentTools({ environmentId, input: { threadId } }) : null,
  );
  const dispatchCommand = useAtomCommand(orchestrationEnvironment.v2.dispatchCommand, {
    reportFailure: false,
  });
  if (!supported) return null;
  const offReason = threadMcpServersOffReason(isTeamShare, list.data);
  if (offReason !== undefined) return { kind: "disabled", reason: offReason };
  if (!enabled || list.data === null) return null;
  const servers = threadMcpServers(list.data, projection.thread.toolOverrides);
  if (servers.length === 0) return null;
  return {
    kind: "servers",
    servers,
    canEdit: permitted,
    busy: !canSwitchThreadTools(projection),
    switchServer: async (server, next) => {
      const result = await dispatchCommand({
        environmentId,
        input: {
          type: "thread.tool-overrides.set",
          commandId: CommandId.make(randomUUID()),
          threadId,
          toolOverridesPatch: threadMcpServerPatch(server, next),
        },
      });
      if (result._tag === "Success") {
        list.refresh();
        return null;
      }
      return isAtomCommandInterrupted(result)
        ? null
        : (thrownErrorMessage(squashAtomCommandFailure(result), m) ??
            m(msg("Could not switch the MCP server.")));
    },
  };
}

export function useLinkedAgentTools(
  target: LinkedThreadTarget,
  expanded: boolean,
): ThreadToolsReadState {
  const view = expanded
    ? peerLinkEnvironment.lastThreadView({
        environmentId: target.viaEnvironmentId,
        input: { environmentId: target.environmentId, threadId: target.threadId },
      })
    : null;
  const projection = useAtomValue(
    view === null ? EMPTY_LINKED_PROJECTION_ATOM : quietLinkedAgentPanelProjectionAtom(view),
  );
  return selectLinkedThreadToolsState({
    expanded,
    summary: selectThreadToolkitPolicySummary(projection?.thread),
  });
}
