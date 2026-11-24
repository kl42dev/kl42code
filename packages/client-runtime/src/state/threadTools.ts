import {
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  ThreadToolsReadCapabilities,
  ThreadToolsReadError,
  ToolkitPolicySummary,
  WS_METHODS,
  isProviderNativeSubagentThread,
  type AuthSessionState,
  type ExecutionEnvironmentCapabilities,
  type OrchestrationV2AppThread,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadProjection,
  type ProjectId,
  type ScopedThreadRef,
  type ServerConfig,
  type ThreadId,
  type ThreadToolsGroupId,
  type ThreadToolsReadInput,
  type ThreadToolsSnapshot,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import type { RpcClientError } from "effect/rpc";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import {
  ConnectionBlockedError,
  type ConnectionAttemptError,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type {
  TeamHostConnection,
  TeamHostConnectionState,
} from "../connection/teamHostConnections.ts";
import {
  getInitialServerConfig,
  isAuthorizationFailure,
  isRpcClientError,
  requestThreadToolsRead,
  subscribe,
} from "../rpc/client.ts";
import type { EnvironmentThreadShell, ThreadStructure } from "./models.ts";
import {
  environmentSessionGenerationAtom,
  followStreamInEnvironment,
  provideAtomRuntime,
  provideSessionRpcPermissionGuard,
} from "./runtime.ts";
import {
  applyServerConfigProjection,
  type ServerConfigProjection,
} from "./serverConfigProjection.ts";
import { sessionDeniesScope } from "./session.ts";
import type {
  ThreadToolsCopyKey,
  ThreadToolsOwnerAttribution,
  ThreadToolsReadKey,
  ThreadToolsReadState,
} from "./threadToolsFixtures.ts";

export type {
  ThreadToolsCopyKey,
  ThreadToolsOwnerAttribution,
  ThreadToolsReadKey,
  ThreadToolsReadState,
} from "./threadToolsFixtures.ts";

export type ThreadToolsTargetResolution =
  | { readonly kind: "self"; readonly targetThreadId: ThreadId }
  | {
      readonly kind: "owning_thread";
      readonly targetThreadId: ThreadId;
      readonly ownerTitle?: string;
    }
  | { readonly kind: "unattributable" };

type ThreadToolsLineageLookupRow = {
  readonly title?: string | undefined;
  readonly lineage?: OrchestrationV2AppThread["lineage"] | undefined;
  readonly creationSource?: OrchestrationV2AppThread["creationSource"] | undefined;
};

const MAX_THREAD_TOOLS_ANCESTOR_DEPTH = 16;

function isNativeSubagentRow(row: ThreadToolsLineageLookupRow | null | undefined): boolean {
  if (row === null || row === undefined) return false;
  if (row.lineage === undefined || row.creationSource === undefined) return false;
  return isProviderNativeSubagentThread({
    lineage: row.lineage,
    creationSource: row.creationSource,
  });
}

/**
 * Resolves the thread whose T3 tool attachment and policy govern `threadId`.
 * Provider-native subagents run inside their owning ancestor's attachment, so
 * they resolve to that owning thread (or `unattributable` when no valid parent
 * exists). Delegated subagents and root threads resolve to themselves.
 */
export function resolveThreadToolsTarget(
  threadId: ThreadId,
  lookup: (id: ThreadId) => ThreadToolsLineageLookupRow | null | undefined,
): ThreadToolsTargetResolution {
  const current = lookup(threadId);
  if (!isNativeSubagentRow(current)) {
    return { kind: "self", targetThreadId: threadId };
  }
  const visited = new Set<ThreadId>([threadId]);
  let parentId = current?.lineage?.parentThreadId ?? null;
  for (let depth = 0; depth < MAX_THREAD_TOOLS_ANCESTOR_DEPTH && parentId !== null; depth += 1) {
    if (visited.has(parentId)) {
      return { kind: "unattributable" };
    }
    visited.add(parentId);
    const ancestor = lookup(parentId);
    if (ancestor === null || ancestor === undefined) {
      return { kind: "owning_thread", targetThreadId: parentId };
    }
    if (!isNativeSubagentRow(ancestor)) {
      const trimmedTitle = ancestor.title?.trim();
      return trimmedTitle !== undefined && trimmedTitle.length > 0
        ? { kind: "owning_thread", targetThreadId: parentId, ownerTitle: trimmedTitle }
        : { kind: "owning_thread", targetThreadId: parentId };
    }
    parentId = ancestor.lineage?.parentThreadId ?? null;
  }
  return { kind: "unattributable" };
}

export type ThreadToolsEnvironmentCapabilities = Partial<ExecutionEnvironmentCapabilities> &
  Partial<ThreadToolsReadCapabilities>;

export type ThreadWithToolkitPolicySummary = {
  readonly toolkitPolicySummary?: ToolkitPolicySummary | undefined;
};

export interface ThreadToolsDirectContext {
  readonly capability: "unknown" | "supported" | "unsupported" | "unavailable";
  readonly grant: "unknown" | "allowed" | "forbidden";
  readonly grantGeneration: number;
  readonly transportConnected?: boolean | undefined;
  readonly target?: ThreadToolsTargetResolution | undefined;
  readonly attachmentSignature: string;
  readonly attachmentGeneration?: number | undefined;
  readonly summary?: ToolkitPolicySummary | undefined;
  readonly settingsSignature: string;
  /** Hook for Package E.1: bump when a Set/Reset receipt commits for this thread. */
  readonly policyReceiptGeneration?: number | undefined;
}

export type ThreadToolsReadFailure =
  | ThreadToolsReadError
  | EnvironmentAuthorizationError
  | RpcClientError.RpcClientError
  | Error;

export type ThreadToolsReadFn<E = ThreadToolsReadFailure> = (
  target: {
    readonly environmentId: EnvironmentId;
    readonly input: ThreadToolsReadInput;
  },
  registry: AtomRegistry.AtomRegistry,
  key: ThreadToolsReadKey,
) => Effect.Effect<ThreadToolsSnapshot, E>;

const isToolkitPolicySummary = Schema.is(ToolkitPolicySummary);
const isThreadToolsReadError = Schema.is(ThreadToolsReadError);
const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isConnectionBlockedError = Schema.is(ConnectionBlockedError);

const COLLAPSED_STATE = Object.freeze({ status: "collapsed" as const });
const COLLAPSED_ATOM = Atom.make<ThreadToolsReadState>(COLLAPSED_STATE).pipe(
  Atom.withLabel("thread-tools:collapsed"),
);

export function supportsThreadToolsRead(
  capabilities: ThreadToolsEnvironmentCapabilities | null | undefined,
): boolean {
  return capabilities?.threadToolsReadVersion === 1;
}

export function selectThreadToolkitPolicySummary(
  thread:
    | (Pick<ThreadStructure["thread"], "id"> & ThreadWithToolkitPolicySummary)
    | (Pick<EnvironmentThreadShell["source"], "id"> & ThreadWithToolkitPolicySummary)
    | ThreadWithToolkitPolicySummary
    | null
    | undefined,
): ToolkitPolicySummary | undefined {
  const candidate = thread?.toolkitPolicySummary;
  return isToolkitPolicySummary(candidate) ? candidate : undefined;
}

function sameToolkitPolicySummary(
  left: ToolkitPolicySummary | undefined,
  right: ToolkitPolicySummary | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return summarySignature(left) === summarySignature(right);
}

/**
 * Stateless authoritative summary selection across detail and shell rows.
 * When both rows carry a summary, prefers the higher revision. When detail is
 * loaded without a summary, does not fall back to a stale shell summary; falls
 * back to shell only while detail is absent.
 */
export function selectAuthoritativeToolkitPolicySummary(input: {
  readonly projection:
    | {
        readonly thread:
          | (Pick<ThreadStructure["thread"], "id"> & ThreadWithToolkitPolicySummary)
          | ThreadWithToolkitPolicySummary;
      }
    | null
    | undefined;
  readonly shell:
    | (Pick<EnvironmentThreadShell["source"], "id"> & ThreadWithToolkitPolicySummary)
    | {
        readonly source: Pick<EnvironmentThreadShell["source"], "id"> &
          ThreadWithToolkitPolicySummary;
      }
    | ThreadWithToolkitPolicySummary
    | null
    | undefined;
}): ToolkitPolicySummary | undefined {
  const hasProjection = input.projection !== null && input.projection !== undefined;
  const projectionSummary = selectThreadToolkitPolicySummary(input.projection?.thread);
  const shellRecord =
    input.shell !== null && input.shell !== undefined && "source" in input.shell
      ? input.shell.source
      : input.shell;
  const shellSummary = selectThreadToolkitPolicySummary(shellRecord);
  if (hasProjection) {
    if (projectionSummary !== undefined && shellSummary !== undefined) {
      return projectionSummary.revision >= shellSummary.revision ? projectionSummary : shellSummary;
    }
    return projectionSummary;
  }
  return shellSummary;
}

/**
 * Tracks authoritative policy summary updates across independent detail and
 * shell streams so removal on either stream invalidates immediately regardless
 * of delivery order, without resurrecting a lagging stream's stale summary.
 */
function createAuthoritativeToolkitPolicySummaryTracker() {
  let initialized = false;
  let prevHasProjection = false;
  let prevHasShell = false;
  let prevDetail: ToolkitPolicySummary | undefined;
  let prevShell: ToolkitPolicySummary | undefined;
  let current: ToolkitPolicySummary | undefined;

  return (input: {
    readonly hasProjection: boolean;
    readonly detail: ToolkitPolicySummary | undefined;
    readonly hasShell: boolean;
    readonly shell: ToolkitPolicySummary | undefined;
  }): ToolkitPolicySummary | undefined => {
    const { hasProjection, detail, hasShell, shell } = input;
    if (!initialized) {
      initialized = true;
      prevHasProjection = hasProjection;
      prevHasShell = hasShell;
      prevDetail = detail;
      prevShell = shell;
      if (hasProjection) {
        current =
          detail !== undefined && shell !== undefined
            ? detail.revision >= shell.revision
              ? detail
              : shell
            : detail;
      } else {
        current = shell;
      }
      return current;
    }

    const detailSummaryChanged = !sameToolkitPolicySummary(detail, prevDetail);
    const shellSummaryChanged = !sameToolkitPolicySummary(shell, prevShell);
    const detailRemoved =
      hasProjection &&
      detail === undefined &&
      ((prevHasProjection && prevDetail !== undefined) ||
        (!prevHasProjection && prevShell !== undefined));
    const shellRemoved = prevHasShell && prevShell !== undefined && hasShell && shell === undefined;

    if (detailRemoved && shellRemoved) {
      current = undefined;
    } else if (detailRemoved && !shellSummaryChanged) {
      current = undefined;
    } else if (shellRemoved && !detailSummaryChanged) {
      current = undefined;
    } else if (detailSummaryChanged && !shellSummaryChanged) {
      if (detail === undefined) {
        current = hasProjection ? undefined : shell;
      } else if (current === undefined || detail.revision >= current.revision) {
        current = detail;
      }
    } else if (shellSummaryChanged && !detailSummaryChanged) {
      if (shell === undefined) {
        current = hasShell ? undefined : detail;
      } else if (current === undefined || shell.revision >= current.revision) {
        current = shell;
      }
    } else if (detailSummaryChanged && shellSummaryChanged) {
      if (detail !== undefined && shell !== undefined) {
        current = detail.revision >= shell.revision ? detail : shell;
      } else {
        current = detail ?? shell;
      }
    }

    prevHasProjection = hasProjection;
    prevHasShell = hasShell;
    prevDetail = detail;
    prevShell = shell;
    return current;
  };
}

export function selectLinkedThreadToolsState(input: {
  readonly expanded: boolean;
  readonly summary?: ToolkitPolicySummary | undefined;
}):
  | { readonly status: "collapsed" }
  | { readonly status: "linked"; readonly summary?: ToolkitPolicySummary } {
  if (!input.expanded) return COLLAPSED_STATE;
  return input.summary === undefined
    ? { status: "linked" }
    : { status: "linked", summary: input.summary };
}

type AttachmentProjectionSlice = {
  readonly thread: Pick<ThreadStructure["thread"], "activeProviderThreadId" | "providerInstanceId">;
  readonly providerThreads: ReadonlyArray<
    Pick<
      ThreadStructure["providerThreads"][number],
      "id" | "providerInstanceId" | "providerSessionId"
    >
  >;
  readonly providerSessions: ReadonlyArray<
    Pick<
      ThreadStructure["providerSessions"][number],
      "id" | "providerInstanceId" | "status" | "createdAt"
    >
  >;
};

type AttachmentShellSlice = Pick<
  EnvironmentThreadShell,
  "activeProviderThreadId" | "providerInstanceId"
>;

function sessionLifecyclePhase(
  status: ThreadStructure["providerSessions"][number]["status"],
): "starting" | "live" | "stopped" | "error" {
  switch (status) {
    case "starting":
      return "starting";
    case "ready":
    case "running":
    case "waiting":
      return "live";
    case "stopped":
      return "stopped";
    case "error":
      return "error";
  }
}

/**
 * Stable across per-turn `ready`/`running`/`waiting` ticks, but changes on attach, detach,
 * provider switch, or a fresh session incarnation even when the provider reuses a native ID.
 */
export function deriveThreadToolsAttachmentSignature(
  projection: AttachmentProjectionSlice | null,
  shell: AttachmentShellSlice | null,
): string {
  const activeThreadId =
    projection !== null
      ? projection.thread.activeProviderThreadId
      : (shell?.activeProviderThreadId ?? null);
  const activeProviderThread =
    projection === null || activeThreadId === null
      ? undefined
      : projection.providerThreads.find((candidate) => candidate.id === activeThreadId);
  const instanceId =
    activeProviderThread?.providerInstanceId ??
    (projection !== null ? projection.thread.providerInstanceId : shell?.providerInstanceId) ??
    "none";
  const sessions = (projection?.providerSessions ?? [])
    .map(
      (session) =>
        `${session.id}:${session.providerInstanceId}:${sessionLifecyclePhase(session.status)}:${DateTime.toEpochMillis(session.createdAt)}`,
    )
    .sort()
    .join(",");
  return `${instanceId}|${activeThreadId ?? "none"}|${activeProviderThread?.providerSessionId ?? "none"}|${sessions}`;
}

export function deriveThreadToolsSettingsSignature(
  config: {
    readonly capabilities: Pick<ExecutionEnvironmentCapabilities, "issues" | "pullRequests">;
    readonly settings: Pick<
      ServerConfig["settings"],
      | "enableAgentBrowserAccess"
      | "enableDeviceSupport"
      | "enableAgentDeviceAccess"
      | "linkedEnvironmentsEnabled"
      | "projectSettingsOverrides"
    >;
  } | null,
  projectId: ProjectId | null,
): string {
  if (config === null) return "none";
  const override =
    projectId === null ? undefined : config.settings.projectSettingsOverrides?.[projectId];
  const browser = override?.enableAgentBrowserAccess ?? config.settings.enableAgentBrowserAccess;
  const agentDevice = override?.enableAgentDeviceAccess ?? config.settings.enableAgentDeviceAccess;
  return [
    `browser:${browser ? 1 : 0}`,
    `deviceHub:${config.settings.enableDeviceSupport ? 1 : 0}`,
    `agentDevice:${agentDevice ? 1 : 0}`,
    `links:${config.settings.linkedEnvironmentsEnabled ? 1 : 0}`,
    `issues:${config.capabilities.issues === true ? 1 : 0}`,
    `prs:${config.capabilities.pullRequests === true ? 1 : 0}`,
  ].join("|");
}

function sameStringList(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function summarySignature(summary: ToolkitPolicySummary | undefined): string {
  if (summary === undefined) return "absent";
  return `${summary.version}:${summary.revision}:${summary.restrictedWork}:${summary.unknownOffCount}:${summary.off.join(",")}`;
}

function snapshotMatchesSummary(
  snapshot: ThreadToolsSnapshot | undefined,
  summary: ToolkitPolicySummary | undefined,
): boolean {
  if (snapshot === undefined || summary === undefined) return false;
  return (
    snapshot.policy.revision === summary.revision &&
    snapshot.policy.unknownOffCount === summary.unknownOffCount &&
    snapshot.policy.restrictedWork === summary.restrictedWork &&
    sameStringList(snapshot.policy.off, summary.off)
  );
}

function mapReadErrorReason(cause: Cause.Cause<unknown>): ThreadToolsReadError["reason"] {
  const error = Option.getOrNull(Cause.findErrorOption(cause));
  if (isThreadToolsReadError(error)) return error.reason;
  if (Cause.isTimeoutError(error)) return "timeout";
  if (
    isRpcClientError(error) &&
    error.reason._tag === "RpcClientDefect" &&
    /timeout/i.test(error.reason.message)
  ) {
    return "timeout";
  }
  return "unavailable";
}

function isAuthErrorCause(cause: Cause.Cause<unknown>): boolean {
  if (isAuthorizationFailure(cause)) return true;
  const error = Option.getOrNull(Cause.findErrorOption(cause));
  if (isEnvironmentAuthorizationError(error)) return true;
  return (
    isConnectionBlockedError(error) &&
    (error.reason === "permission" || error.reason === "authentication")
  );
}

interface DestinationSlot<E> {
  mounted: boolean;
  mountEpoch: number;
  requestGeneration: number;
  hasStartedFetch: boolean;
  grantGeneration: number;
  lastTargetThreadId: ThreadId | undefined;
  lastManualRefresh: number;
  lastAttachmentSignature: string;
  lastAttachmentGeneration: number | undefined;
  lastSettingsSignature: string;
  lastPolicyReceiptGeneration: number | undefined;
  lastSummaryPresent: boolean;
  lastSummarySignature: string;
  reconciledRevision: number | undefined;
  reconciledAttachmentGeneration: number | undefined;
  currentContext: ThreadToolsDirectContext | undefined;
  lastSnapshot: ThreadToolsSnapshot | undefined;
  state: ThreadToolsReadState;
  activeFiber: Fiber.Fiber<ThreadToolsSnapshot, E> | undefined;
}

function makeFreshSlot<E>(): DestinationSlot<E> {
  return {
    mounted: false,
    mountEpoch: 0,
    requestGeneration: 0,
    hasStartedFetch: false,
    grantGeneration: -1,
    lastTargetThreadId: undefined,
    lastManualRefresh: 0,
    lastAttachmentSignature: "",
    lastAttachmentGeneration: undefined,
    lastSettingsSignature: "",
    lastPolicyReceiptGeneration: undefined,
    lastSummaryPresent: false,
    lastSummarySignature: "absent",
    reconciledRevision: undefined,
    reconciledAttachmentGeneration: undefined,
    currentContext: undefined,
    lastSnapshot: undefined,
    state: COLLAPSED_STATE,
    activeFiber: undefined,
  };
}

function cancelActiveFiber<E>(slot: DestinationSlot<E>): void {
  const fiber = slot.activeFiber;
  slot.activeFiber = undefined;
  if (fiber !== undefined) {
    Effect.runFork(Fiber.interrupt(fiber));
  }
}

export function createThreadToolsAtoms<E = ThreadToolsReadFailure>(options: {
  readonly contextAtom: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Atom.Atom<ThreadToolsDirectContext>;
  readonly read: ThreadToolsReadFn<E>;
}) {
  const destinationFamily = Atom.family((destinationKey: string) => {
    const separator = destinationKey.indexOf("\u0000");
    const environmentId = destinationKey.slice(0, separator) as EnvironmentId;
    const threadId = destinationKey.slice(separator + 1) as ThreadId;
    const contextAtom = options.contextAtom(environmentId, threadId);
    let manualRefreshCounter = 0;
    const manualRefreshAtom = Atom.make(() => ++manualRefreshCounter).pipe(Atom.setIdleTTL(0));
    const versionAtom = Atom.make(0).pipe(Atom.setIdleTTL(0));
    const slot = makeFreshSlot<E>();

    const attributionFor = (
      context: ThreadToolsDirectContext | undefined,
    ): ThreadToolsOwnerAttribution | undefined =>
      context?.target?.kind === "owning_thread"
        ? {
            kind: "owning_thread",
            ownerThreadId: context.target.targetThreadId,
            ...(context.target.ownerTitle === undefined
              ? {}
              : { ownerTitle: context.target.ownerTitle }),
          }
        : undefined;

    const withAttribution = <T extends Record<string, unknown>>(
      state: T,
      attribution: ThreadToolsOwnerAttribution | undefined,
    ): T & { readonly attribution?: ThreadToolsOwnerAttribution } =>
      attribution === undefined ? state : { ...state, attribution };

    const targetThreadIdFor = (context: ThreadToolsDirectContext | undefined): ThreadId =>
      context?.target?.kind === "owning_thread" ? context.target.targetThreadId : threadId;

    const startFetch = (
      registry: AtomRegistry.AtomRegistry,
      context: ThreadToolsDirectContext,
      manualRefresh: number,
      notifyAsync: boolean,
    ) => {
      cancelActiveFiber(slot);
      const effectiveThreadId = targetThreadIdFor(context);
      const attribution = attributionFor(context);
      const nextRequestGeneration = slot.requestGeneration + 1;
      slot.requestGeneration = nextRequestGeneration;
      slot.hasStartedFetch = true;
      slot.grantGeneration = context.grantGeneration;
      slot.lastTargetThreadId = effectiveThreadId;
      slot.lastManualRefresh = manualRefresh;
      slot.lastAttachmentSignature = context.attachmentSignature;
      slot.lastAttachmentGeneration = context.attachmentGeneration;
      slot.lastSettingsSignature = context.settingsSignature;
      slot.lastPolicyReceiptGeneration = context.policyReceiptGeneration;
      slot.lastSummaryPresent = context.summary !== undefined;
      slot.lastSummarySignature = summarySignature(context.summary);

      const capturedMountEpoch = slot.mountEpoch;
      const capturedGrantGeneration = context.grantGeneration;
      const capturedSummaryPresent = context.summary !== undefined;
      const requestKey: ThreadToolsReadKey = {
        environmentId,
        threadId: effectiveThreadId,
        grantGeneration: context.grantGeneration,
        ...(context.attachmentGeneration === undefined
          ? {}
          : { attachmentGeneration: context.attachmentGeneration }),
        ...(context.summary === undefined ? {} : { revision: context.summary.revision }),
        requestGeneration: nextRequestGeneration,
      };
      slot.state = withAttribution(
        slot.lastSnapshot !== undefined
          ? { status: "loading" as const, previous: slot.lastSnapshot }
          : { status: "loading" as const },
        attribution,
      );

      let settlingSynchronously = !notifyAsync;
      const fiber = Effect.runFork(
        options.read(
          { environmentId, input: { threadId: effectiveThreadId } },
          registry,
          requestKey,
        ),
      );
      slot.activeFiber = fiber;
      fiber.addObserver((exit) => {
        if (slot.activeFiber === fiber) slot.activeFiber = undefined;
        if (
          !slot.mounted ||
          slot.mountEpoch !== capturedMountEpoch ||
          slot.requestGeneration !== nextRequestGeneration ||
          slot.grantGeneration !== capturedGrantGeneration
        ) {
          return;
        }
        const liveContext = slot.currentContext ?? context;
        const liveAttribution = attributionFor(liveContext);
        const bumpVersion = () => {
          if (!settlingSynchronously) {
            registry.update(versionAtom, (count) => count + 1);
          }
        };
        if (Exit.isFailure(exit)) {
          if (Cause.hasInterruptsOnly(exit.cause)) return;
          if (isAuthErrorCause(exit.cause)) {
            slot.lastSnapshot = undefined;
            slot.state = { status: "forbidden" };
            bumpVersion();
            return;
          }
          const reason = mapReadErrorReason(exit.cause);
          slot.state = withAttribution(
            slot.lastSnapshot !== undefined
              ? { status: "error" as const, reason, previous: slot.lastSnapshot }
              : { status: "error" as const, reason },
            liveAttribution,
          );
          bumpVersion();
          return;
        }

        const snapshot = exit.value;
        if (snapshot.threadId !== effectiveThreadId) {
          slot.state = withAttribution(
            slot.lastSnapshot !== undefined
              ? {
                  status: "error" as const,
                  reason: "unavailable" as const,
                  previous: slot.lastSnapshot,
                }
              : { status: "error" as const, reason: "unavailable" as const },
            liveAttribution,
          );
          bumpVersion();
          return;
        }

        const expectedAttachmentGeneration = liveContext.attachmentGeneration;
        if (
          expectedAttachmentGeneration !== undefined &&
          snapshot.attachmentGeneration !== expectedAttachmentGeneration
        ) {
          if (slot.reconciledAttachmentGeneration !== expectedAttachmentGeneration) {
            slot.reconciledAttachmentGeneration = expectedAttachmentGeneration;
            startFetch(registry, liveContext, slot.lastManualRefresh, true);
            bumpVersion();
            return;
          }
          slot.lastSnapshot = snapshot;
          slot.state = withAttribution({ status: "stale" as const, snapshot }, liveAttribution);
          bumpVersion();
          return;
        }

        const committedRevision = liveContext.summary?.revision;
        if (committedRevision !== undefined && snapshot.policy.revision < committedRevision) {
          if (slot.reconciledRevision !== committedRevision) {
            slot.reconciledRevision = committedRevision;
            startFetch(registry, liveContext, slot.lastManualRefresh, true);
            bumpVersion();
            return;
          }
          const retained =
            slot.lastSnapshot !== undefined &&
            slot.lastSnapshot.policy.revision > snapshot.policy.revision
              ? slot.lastSnapshot
              : snapshot;
          slot.lastSnapshot = retained;
          slot.state = withAttribution(
            { status: "stale" as const, snapshot: retained },
            liveAttribution,
          );
          bumpVersion();
          return;
        }

        if (
          capturedSummaryPresent &&
          liveContext.summary !== undefined &&
          slot.lastSnapshot !== undefined &&
          snapshot.policy.revision < slot.lastSnapshot.policy.revision
        ) {
          slot.state = withAttribution(
            { status: "stale" as const, snapshot: slot.lastSnapshot },
            liveAttribution,
          );
          bumpVersion();
          return;
        }

        slot.reconciledRevision = undefined;
        slot.reconciledAttachmentGeneration = undefined;
        slot.lastSnapshot = snapshot;
        slot.state = withAttribution({ status: "ready" as const, snapshot }, liveAttribution);
        bumpVersion();
      });
      settlingSynchronously = false;
    };

    const lifecycleAtom = Atom.make((get) => {
      slot.mounted = true;
      slot.mountEpoch += 1;
      get.addFinalizer(() => {
        slot.mounted = false;
        slot.mountEpoch += 1;
        cancelActiveFiber(slot);
        slot.hasStartedFetch = false;
        slot.grantGeneration = -1;
        slot.lastTargetThreadId = undefined;
        slot.lastManualRefresh = 0;
        slot.lastAttachmentSignature = "";
        slot.lastAttachmentGeneration = undefined;
        slot.lastSettingsSignature = "";
        slot.lastPolicyReceiptGeneration = undefined;
        slot.lastSummaryPresent = false;
        slot.lastSummarySignature = "absent";
        slot.reconciledRevision = undefined;
        slot.reconciledAttachmentGeneration = undefined;
        slot.currentContext = undefined;
        slot.lastSnapshot = undefined;
        slot.state = COLLAPSED_STATE;
      });
      return slot.mountEpoch;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tools:lifecycle:${destinationKey}`));

    const driverAtom = Atom.make((get): ThreadToolsReadState => {
      get(lifecycleAtom);
      get(versionAtom);
      const context = get(contextAtom);
      const manualRefresh = get(manualRefreshAtom);
      slot.currentContext = context;

      if (context.target?.kind === "unattributable") {
        cancelActiveFiber(slot);
        slot.lastSnapshot = undefined;
        slot.reconciledRevision = undefined;
        slot.reconciledAttachmentGeneration = undefined;
        slot.hasStartedFetch = false;
        slot.lastTargetThreadId = undefined;
        slot.state = { status: "unattributable" };
        return slot.state;
      }

      const effectiveThreadId = targetThreadIdFor(context);
      const attribution = attributionFor(context);
      const targetChanged =
        slot.lastTargetThreadId !== undefined && slot.lastTargetThreadId !== effectiveThreadId;
      if (targetChanged) {
        cancelActiveFiber(slot);
        slot.lastSnapshot = undefined;
        slot.reconciledRevision = undefined;
        slot.reconciledAttachmentGeneration = undefined;
        slot.hasStartedFetch = false;
        slot.lastTargetThreadId = effectiveThreadId;
      }

      const grantChanged =
        slot.grantGeneration !== -1 && context.grantGeneration !== slot.grantGeneration;
      if (grantChanged) {
        cancelActiveFiber(slot);
        slot.lastSnapshot = undefined;
        slot.reconciledRevision = undefined;
        slot.reconciledAttachmentGeneration = undefined;
        slot.hasStartedFetch = false;
        slot.grantGeneration = context.grantGeneration;
      }

      if (context.capability === "unsupported") {
        cancelActiveFiber(slot);
        slot.lastSnapshot = undefined;
        slot.hasStartedFetch = false;
        slot.state = { status: "unsupported" };
        return slot.state;
      }
      if (context.grant === "forbidden") {
        cancelActiveFiber(slot);
        slot.lastSnapshot = undefined;
        slot.hasStartedFetch = false;
        slot.state = { status: "forbidden" };
        return slot.state;
      }
      if (context.transportConnected === false || context.capability === "unavailable") {
        cancelActiveFiber(slot);
        slot.hasStartedFetch = false;
        slot.state = withAttribution(
          slot.lastSnapshot !== undefined
            ? {
                status: "error" as const,
                reason: "unavailable" as const,
                previous: slot.lastSnapshot,
              }
            : { status: "error" as const, reason: "unavailable" as const },
          attribution,
        );
        return slot.state;
      }
      if (context.capability === "unknown") {
        cancelActiveFiber(slot);
        slot.lastSnapshot = undefined;
        slot.hasStartedFetch = false;
        slot.state = withAttribution({ status: "loading" as const }, attribution);
        return slot.state;
      }
      if (context.grant === "unknown") {
        cancelActiveFiber(slot);
        slot.hasStartedFetch = false;
        slot.state = withAttribution(
          slot.lastSnapshot !== undefined
            ? { status: "loading" as const, previous: slot.lastSnapshot }
            : { status: "loading" as const },
          attribution,
        );
        return slot.state;
      }

      const nextSummaryPresent = context.summary !== undefined;
      const nextSummarySig = summarySignature(context.summary);
      const summaryRemoved = slot.hasStartedFetch && slot.lastSummaryPresent && !nextSummaryPresent;
      const summaryChanged =
        slot.hasStartedFetch &&
        nextSummarySig !== slot.lastSummarySignature &&
        (summaryRemoved || !snapshotMatchesSummary(slot.lastSnapshot, context.summary));

      const needFetch =
        !slot.hasStartedFetch ||
        grantChanged ||
        targetChanged ||
        manualRefresh !== slot.lastManualRefresh ||
        context.attachmentSignature !== slot.lastAttachmentSignature ||
        context.attachmentGeneration !== slot.lastAttachmentGeneration ||
        context.settingsSignature !== slot.lastSettingsSignature ||
        context.policyReceiptGeneration !== slot.lastPolicyReceiptGeneration ||
        summaryChanged;

      if (needFetch) {
        if (manualRefresh !== slot.lastManualRefresh || summaryChanged || grantChanged) {
          slot.reconciledRevision = undefined;
        }
        if (
          manualRefresh !== slot.lastManualRefresh ||
          grantChanged ||
          context.attachmentSignature !== slot.lastAttachmentSignature ||
          context.attachmentGeneration !== slot.lastAttachmentGeneration
        ) {
          slot.reconciledAttachmentGeneration = undefined;
        }
        startFetch(get.registry, context, manualRefresh, false);
      } else {
        slot.lastSummaryPresent = nextSummaryPresent;
        slot.lastSummarySignature = nextSummarySig;
        if (
          (slot.state.status === "ready" ||
            slot.state.status === "stale" ||
            slot.state.status === "loading" ||
            slot.state.status === "error") &&
          (slot.state.attribution?.ownerThreadId !== attribution?.ownerThreadId ||
            slot.state.attribution?.ownerTitle !== attribution?.ownerTitle)
        ) {
          const { attribution: _prev, ...rest } = slot.state;
          slot.state = withAttribution(rest, attribution) as ThreadToolsReadState;
        }
      }

      return slot.state;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tools:direct:${destinationKey}`));

    return Atom.readable(
      (get) => get(driverAtom),
      (refresh) => {
        refresh(manualRefreshAtom);
      },
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tools:read:${destinationKey}`));
  });

  return {
    directAtom: (target: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly expanded: boolean;
    }): Atom.Atom<ThreadToolsReadState> =>
      target.expanded
        ? destinationFamily(`${target.environmentId}\u0000${target.threadId}`)
        : COLLAPSED_ATOM,
  };
}

function sessionGrantFingerprint(
  result: AsyncResult.AsyncResult<AuthSessionState, unknown>,
): string {
  if (result._tag === "Initial") return "initial";
  if (result._tag === "Failure") {
    return sessionDeniesScope(result, AuthOrchestrationReadScope) ? "denied" : "transient-failure";
  }
  const session = result.value;
  const permissions = [...(session.permissions ?? session.scopes ?? [])].sort().join(",");
  const team = session.teamHost
    ? `${session.teamHost.teamId}:${session.teamHost.profile}`
    : "direct";
  return `${session.authenticated ? 1 : 0}:${session.sessionMethod ?? "none"}:${team}:${permissions}`;
}

export function createEnvironmentThreadToolsAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  options: {
    readonly serverConfigAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
    readonly sessionStateAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
    readonly threadStructureAtom: (ref: ScopedThreadRef) => Atom.Atom<ThreadStructure | null>;
    readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
    readonly read?: ThreadToolsReadFn;
  },
) {
  const transportConnectedAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom(
        followStreamInEnvironment(
          environmentId,
          Stream.unwrap(
            EnvironmentSupervisor.EnvironmentSupervisor.pipe(
              Effect.map((supervisor) => {
                const stateStream =
                  supervisor.state !== undefined
                    ? SubscriptionRef.changes(supervisor.state).pipe(
                        Stream.map((state) => state.phase === "connected"),
                      )
                    : Stream.succeed(true);
                const sessionStream =
                  supervisor.session !== undefined
                    ? SubscriptionRef.changes(supervisor.session).pipe(Stream.map(Option.isSome))
                    : Stream.succeed(true);
                return Stream.zipLatest(stateStream, sessionStream).pipe(
                  Stream.map(([connected, hasSession]) =>
                    connected && hasSession ? ("connected" as const) : ("disconnected" as const),
                  ),
                  Stream.changes,
                );
              }),
            ),
          ),
        ),
        { initialValue: "unknown" as "unknown" | "connected" | "disconnected" },
      )
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tools:transport:${environmentId}`)),
  );

  const preparedConnectionAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom(
        followStreamInEnvironment(
          environmentId,
          Stream.unwrap(
            EnvironmentSupervisor.EnvironmentSupervisor.pipe(
              Effect.map((supervisor) => SubscriptionRef.changes(supervisor.prepared)),
            ),
          ),
        ),
        { initialValue: Option.none<PreparedConnection>() },
      )
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tools:prepared:${environmentId}`)),
  );

  const grantStateAtom = Atom.family((environmentId: EnvironmentId) => {
    const sessionGenAtom = environmentSessionGenerationAtom(runtime, environmentId);
    const preparedAtom = preparedConnectionAtom(environmentId);
    const sessionAtom = options.sessionStateAtom(environmentId);
    let generation = 0;
    let lastFingerprint: string | null = null;
    return Atom.make((get) => {
      const sessionGeneration = get(sessionGenAtom);
      const prepared = Option.getOrNull(
        AsyncResult.getOrElse(get(preparedAtom), () => Option.none<PreparedConnection>()),
      );
      let grant: ThreadToolsDirectContext["grant"];
      let fingerprint: string;
      if (prepared?.target._tag === "TeamHostConnectionTarget") {
        const auth = prepared.httpAuthorization;
        const permissions = auth?._tag === "TeamHost" ? auth.permissions : [];
        grant = permissions.includes(AuthOrchestrationReadScope) ? "allowed" : "forbidden";
        fingerprint = `team:${sessionGeneration}:${[...permissions].sort().join(",")}`;
      } else {
        const sessionResult = get(sessionAtom);
        if (sessionDeniesScope(sessionResult, AuthOrchestrationReadScope)) {
          grant = "forbidden";
        } else if (sessionResult._tag === "Initial") {
          grant = "unknown";
        } else {
          grant = "allowed";
        }
        fingerprint = `direct:${sessionGeneration}:${sessionGrantFingerprint(sessionResult)}`;
      }
      if (fingerprint !== lastFingerprint) {
        lastFingerprint = fingerprint;
        generation += 1;
      }
      return { grant, grantGeneration: generation };
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tools:grant:${environmentId}`));
  });

  const receiptGenerationAtom = Atom.family((key: string) =>
    Atom.make(0).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tools:receipt:${key}`)),
  );

  const contextAtom = Atom.family((key: string) => {
    const separator = key.indexOf("\u0000");
    const environmentId = key.slice(0, separator) as EnvironmentId;
    const threadId = key.slice(separator + 1) as ThreadId;
    const configAtom = options.serverConfigAtom(environmentId);
    const grantAtom = grantStateAtom(environmentId);
    const transportAtom = transportConnectedAtom(environmentId);
    const summaryTrackerAtom = Atom.make(() =>
      createAuthoritativeToolkitPolicySummaryTracker(),
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tools:summary-tracker:${key}`));
    return Atom.make((get): ThreadToolsDirectContext => {
      const serverConfig = get(configAtom);
      const { grant, grantGeneration } = get(grantAtom);
      const transport = AsyncResult.getOrElse(get(transportAtom), () => "unknown" as const);
      const lookupRow = (id: ThreadId) => {
        const ref: ScopedThreadRef = { environmentId, threadId: id };
        const structure = get(options.threadStructureAtom(ref));
        const shell = get(options.threadShellAtom(ref));
        return structure?.thread ?? shell?.source ?? null;
      };
      const target = resolveThreadToolsTarget(threadId, lookupRow);
      const targetThreadId = target.kind === "owning_thread" ? target.targetThreadId : threadId;
      const targetRef: ScopedThreadRef = { environmentId, threadId: targetThreadId };
      const projection =
        target.kind === "unattributable" ? null : get(options.threadStructureAtom(targetRef));
      const shell =
        target.kind === "unattributable" ? null : get(options.threadShellAtom(targetRef));
      const policyReceiptGeneration = get(
        receiptGenerationAtom(`${environmentId}\u0000${targetThreadId}`),
      );
      const selectSummary = get(summaryTrackerAtom);
      const capability: ThreadToolsDirectContext["capability"] =
        serverConfig === null
          ? "unknown"
          : supportsThreadToolsRead(serverConfig.environment.capabilities)
            ? "supported"
            : "unsupported";
      const projectId = projection?.thread.projectId ?? shell?.projectId ?? null;
      return {
        capability,
        grant,
        grantGeneration,
        transportConnected: transport !== "disconnected",
        target,
        attachmentSignature: deriveThreadToolsAttachmentSignature(projection, shell),
        summary: selectSummary({
          hasProjection: projection !== null,
          detail: selectThreadToolkitPolicySummary(projection?.thread),
          hasShell: shell !== null,
          shell: selectThreadToolkitPolicySummary(shell?.source),
        }),
        settingsSignature: deriveThreadToolsSettingsSignature(
          serverConfig === null
            ? null
            : {
                capabilities: serverConfig.environment.capabilities,
                settings: serverConfig.settings,
              },
          projectId,
        ),
        policyReceiptGeneration,
      };
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tools:context:${key}`));
  });

  const defaultRead: ThreadToolsReadFn<
    ThreadToolsReadFailure | EnvironmentRegistry.EnvironmentNotRegisteredError | E
  > = ({ environmentId, input }, registry) =>
    EnvironmentRegistry.EnvironmentRegistry.pipe(
      Effect.flatMap((environmentRegistry) =>
        environmentRegistry.run(environmentId, requestThreadToolsRead(input)),
      ),
      provideSessionRpcPermissionGuard(registry, options.sessionStateAtom),
      provideAtomRuntime(registry, runtime),
    );

  const atoms = createThreadToolsAtoms({
    contextAtom: (environmentId, threadId) => contextAtom(`${environmentId}\u0000${threadId}`),
    read: options.read ?? defaultRead,
  });

  return {
    directAtom: atoms.directAtom,
    /** Hook for Package E.1: invalidate an expanded Tools read after a Set/Reset receipt commits. */
    invalidateThread: (registry: AtomRegistry.AtomRegistry, ref: ScopedThreadRef) => {
      registry.update(
        receiptGenerationAtom(`${ref.environmentId}\u0000${ref.threadId}`),
        (count) => count + 1,
      );
    },
  };
}

const teamHostServerConfigStream = subscribe(WS_METHODS.subscribeServerConfig, {}).pipe(
  Stream.scan(
    (): Option.Option<ServerConfigProjection> => Option.none(),
    (projection, event) => applyServerConfigProjection(projection, event),
  ),
  Stream.map(Option.getOrNull),
  Stream.changes,
);

export function createTeamHostThreadToolsAtoms<R, E>(
  runtime: Atom.AtomRuntime<R, E>,
  options: {
    readonly workspaceKey: number;
    readonly handle: TeamHostConnection;
    readonly connectionStateAtom: Atom.Atom<TeamHostConnectionState | null>;
    readonly shellAtom: Atom.Atom<
      AsyncResult.AsyncResult<OrchestrationV2ShellSnapshot | null, unknown>
    >;
    readonly threadAtom: (
      threadId: ThreadId,
    ) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ThreadProjection | null, unknown>>;
    readonly read?: ThreadToolsReadFn<ThreadToolsReadFailure | ConnectionAttemptError | E>;
  },
) {
  const destinationId = EnvironmentId.make(`team-host:${options.workspaceKey}`);

  const initialConfigByGenerationAtom = Atom.family((generation: number) =>
    runtime
      .atom(options.handle.run(getInitialServerConfig()))
      .pipe(
        Atom.setIdleTTL(0),
        Atom.withLabel(`thread-tools:team-host-config:${options.workspaceKey}:${generation}`),
      ),
  );

  const liveServerConfigAtom = runtime
    .atom(options.handle.follow(teamHostServerConfigStream))
    .pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`thread-tools:team-host-config-stream:${options.workspaceKey}`),
    );

  let grantGeneration = 0;
  let lastGrantFingerprint: string | null = null;
  const grantStateAtom = Atom.make((get) => {
    const state = get(options.connectionStateAtom);
    if (state === null) {
      return {
        grant: "unknown" as const,
        grantGeneration,
        transportConnected: true,
        connectionGeneration: null as number | null,
      };
    }
    if (state.closed) {
      const fingerprint = "closed";
      if (fingerprint !== lastGrantFingerprint) {
        lastGrantFingerprint = fingerprint;
        grantGeneration += 1;
      }
      return {
        grant: "forbidden" as const,
        grantGeneration,
        transportConnected: false,
        connectionGeneration: null as number | null,
      };
    }
    const lastFailure = state.connection.lastFailure;
    const permissionDenied =
      lastFailure?.reason === "permission" || lastFailure?.reason === "authentication";
    if (state.access === null) {
      if (permissionDenied) {
        const fingerprint = "denied";
        if (fingerprint !== lastGrantFingerprint) {
          lastGrantFingerprint = fingerprint;
          grantGeneration += 1;
        }
        return {
          grant: "forbidden" as const,
          grantGeneration,
          transportConnected: false,
          connectionGeneration: null as number | null,
        };
      }
      return {
        grant: "allowed" as const,
        grantGeneration,
        transportConnected: false,
        connectionGeneration: null as number | null,
      };
    }
    const permissions = state.access.permissions;
    const hasRead = permissions.includes(AuthOrchestrationReadScope);
    const fingerprint = `${state.connection.generation}:${state.access.profile}:${state.access.expiresAtEpochMs}:${[...permissions].sort().join(",")}`;
    if (fingerprint !== lastGrantFingerprint) {
      lastGrantFingerprint = fingerprint;
      grantGeneration += 1;
    }
    return {
      grant: (hasRead ? "allowed" : "forbidden") as ThreadToolsDirectContext["grant"],
      grantGeneration,
      transportConnected: state.connection.phase === "connected",
      connectionGeneration: state.connection.generation,
    };
  }).pipe(
    Atom.setIdleTTL(0),
    Atom.withLabel(`thread-tools:team-host-grant:${options.workspaceKey}`),
  );

  const contextAtom = Atom.family((threadId: ThreadId) => {
    const summaryTrackerAtom = Atom.make(() =>
      createAuthoritativeToolkitPolicySummaryTracker(),
    ).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`thread-tools:team-host-summary-tracker:${options.workspaceKey}:${threadId}`),
    );
    return Atom.make((get): ThreadToolsDirectContext => {
      const { grant, grantGeneration, transportConnected, connectionGeneration } =
        get(grantStateAtom);
      const shellSnapshot = AsyncResult.getOrElse(get(options.shellAtom), () => null);
      const lookupRow = (id: ThreadId) => {
        const proj = AsyncResult.getOrElse(get(options.threadAtom(id)), () => null);
        const shellRow = shellSnapshot?.threads.find((candidate) => candidate.id === id) ?? null;
        return proj?.thread ?? shellRow ?? null;
      };
      const target = resolveThreadToolsTarget(threadId, lookupRow);
      const targetThreadId = target.kind === "owning_thread" ? target.targetThreadId : threadId;
      const projection =
        target.kind === "unattributable"
          ? null
          : AsyncResult.getOrElse(get(options.threadAtom(targetThreadId)), () => null);
      const shellThread =
        target.kind === "unattributable"
          ? null
          : (shellSnapshot?.threads.find((candidate) => candidate.id === targetThreadId) ?? null);
      const selectSummary = get(summaryTrackerAtom);

      let capability: ThreadToolsDirectContext["capability"] = "unknown";
      let effectiveGrant = grant;
      let serverConfig: ServerConfig | null = null;

      if (
        target.kind !== "unattributable" &&
        grant === "allowed" &&
        transportConnected &&
        connectionGeneration !== null
      ) {
        const streamConfig = AsyncResult.getOrElse(get(liveServerConfigAtom), () => null)?.config;
        if (streamConfig !== undefined) {
          serverConfig = streamConfig;
        } else {
          const initialResult = get(initialConfigByGenerationAtom(connectionGeneration));
          if (initialResult._tag === "Success") {
            serverConfig = initialResult.value;
          } else if (initialResult._tag === "Failure") {
            if (isAuthErrorCause(initialResult.cause)) {
              effectiveGrant = "forbidden";
            } else {
              capability = "unavailable";
            }
          }
        }
        if (serverConfig !== null) {
          capability = supportsThreadToolsRead(serverConfig.environment.capabilities)
            ? "supported"
            : "unsupported";
        }
      }

      const projectId = projection?.thread.projectId ?? shellThread?.projectId ?? null;
      return {
        capability,
        grant: effectiveGrant,
        grantGeneration,
        transportConnected,
        target,
        attachmentSignature: deriveThreadToolsAttachmentSignature(projection, shellThread),
        summary: selectSummary({
          hasProjection: projection !== null,
          detail: selectThreadToolkitPolicySummary(projection?.thread),
          hasShell: shellThread !== null,
          shell: selectThreadToolkitPolicySummary(shellThread),
        }),
        settingsSignature: deriveThreadToolsSettingsSignature(
          serverConfig === null
            ? null
            : {
                capabilities: serverConfig.environment.capabilities,
                settings: serverConfig.settings,
              },
          projectId,
        ),
      };
    }).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`thread-tools:team-host-context:${options.workspaceKey}:${threadId}`),
    );
  });

  const defaultRead: ThreadToolsReadFn<ThreadToolsReadFailure | ConnectionAttemptError | E> = (
    { input },
    registry,
  ) =>
    options.handle.run(requestThreadToolsRead(input)).pipe(provideAtomRuntime(registry, runtime));

  const atoms = createThreadToolsAtoms({
    contextAtom: (_envId, threadId) => contextAtom(threadId),
    read: options.read ?? defaultRead,
  });

  return {
    toolsAtom: (threadId: ThreadId, expanded: boolean): Atom.Atom<ThreadToolsReadState> =>
      atoms.directAtom({ environmentId: destinationId, threadId, expanded }),
  };
}

const COPY_MESSAGES: Readonly<Record<ThreadToolsCopyKey, string>> = {
  loading: msg("Loading tools…"),
  unsupported: msg("Update this environment's T3 Code server to inspect thread tools."),
  forbidden: msg("This connection does not have permission to inspect thread tools."),
  unattributable: msg(
    "Tool details are unavailable because this provider subagent is not linked to an owning thread.",
  ),
  read_only: msg("Tools are read-only in this release."),
  linked_summary: msg("Showing tool policy summary from the linked thread stream."),
  linked_unknown: msg("Tool settings are unknown from this linked preview."),
  no_attachment: msg("No active T3 tool connection"),
  attachment_unknown: msg("Connection unknown"),
  policy_unavailable: msg(
    "Tool settings could not be verified. Registered groups and connection details are still shown.",
  ),
  provider_unknown: msg("Provider details unavailable"),
  provider_empty: msg("None observed"),
  device_unavailable: msg("Device host is unavailable."),
  catalog_unconfirmed: msg(
    "The setting applies to new calls. The agent may still show an older list.",
  ),
  read_error: msg("Could not read thread tools."),
  stale: msg("Showing an earlier sample. Refresh for the latest tools."),
};

const ERROR_MESSAGES: Readonly<Record<ThreadToolsReadError["reason"], string>> = {
  not_found: msg("This thread is no longer available."),
  unavailable: msg("Thread tools are temporarily unavailable."),
  timeout: msg("Reading thread tools timed out."),
};

const GROUP_LABELS: Readonly<Record<ThreadToolsGroupId, string>> = {
  core: msg("Core"),
  delegation: msg("T3 delegation & workflows"),
  threads: msg("Threads, queue & attachments"),
  scheduling: msg("Scheduled tasks"),
  projects: msg("Projects"),
  worktree: msg("Worktree status & handoff"),
  browser: msg("Browser preview"),
  visuals: msg("Inline HTML visuals"),
  devices: msg("Simulators & emulators"),
  pullRequests: msg("Pull requests & CI"),
  issues: msg("Issues"),
  library: msg("Library"),
  linkedEnvironments: msg("Linked environments"),
  environment: msg("Environment & themes"),
};

type SnapshotGroup = ThreadToolsSnapshot["groups"][number];
type SnapshotTool = SnapshotGroup["tools"][number];
type OwnerProvider = Extract<ThreadToolsSnapshot["provider"], { readonly visibility: "owner" }>;

const CALL_GATE_LABELS: Readonly<Record<NonNullable<SnapshotTool["callGate"]>, string>> = {
  toolkit_off: msg("Toolkit off"),
  outside_client: msg("Hidden from outside clients"),
  delegated_child: msg("Unavailable to delegated subagents"),
  links_off: msg("Linked environments off"),
  no_forge: msg("No forge connected"),
  missing_browser: msg("Browser access withheld"),
  missing_devices: msg("Device access withheld"),
  missing_background_wait: msg("Background wait unavailable"),
  policy_unavailable: msg("Policy unavailable"),
  action_blocked: msg("Action blocked"),
  conditional: msg("Conditional at call time"),
  unknown: msg("Unknown"),
};

const HIDDEN_REASON_LABELS: Readonly<Record<NonNullable<SnapshotTool["hiddenReason"]>, string>> = {
  ...CALL_GATE_LABELS,
  not_attached: msg("No active T3 tool connection"),
  regular_client_search: msg("Hidden unless deferred search is active"),
};

const REQUIREMENT_LABELS: Readonly<Record<SnapshotTool["requires"][number], string>> = {
  live_caller: msg("Active thread session"),
  runtime_mode: msg("Compatible runtime mode"),
  link_origin: msg("Matching link origin"),
  browser_host: msg("Browser host ready"),
  device_host: msg("Device host ready"),
  resource_owner: msg("Thread resource ownership"),
  forge_authority: msg("Forge write access"),
  issue_binding: msg("Project issue tracker"),
  action_input: msg("Action-specific arguments"),
  active_run: msg("Active run"),
};

const ACCESS_LABELS: Readonly<Record<SnapshotTool["access"], string>> = {
  read: msg("Read"),
  write: msg("Write"),
  mixed: msg("Read / write"),
};

const EFFECT_LABELS: Readonly<Record<SnapshotTool["effect"], string>> = {
  none: msg("No side effect"),
  passive_state: msg("Updates state"),
  own_run: msg("Affects current run"),
  resource: msg("Changes resource"),
  work: msg("Starts or alters work"),
  depends_on_action: msg("Depends on action"),
};

const PROTOCOL_LISTING_LABELS: Readonly<Record<SnapshotTool["protocolListing"], string>> = {
  listed: msg("Listed"),
  deferred: msg("Deferred"),
  hidden: msg("Hidden"),
  mixed: msg("Mixed"),
  unknown: msg("Unknown"),
};

const SERVER_LIST_EVIDENCE_LABELS: Readonly<Record<SnapshotTool["serverListEvidence"], string>> = {
  included: msg("In server list"),
  omitted: msg("Omitted from server list"),
  mixed: msg("Mixed server list"),
  unknown: msg("Server list unknown"),
};

const GROUP_CHOICE_LABELS: Readonly<Record<SnapshotGroup["choice"], string>> = {
  default: msg("Default"),
  off: msg("Off"),
  unknown: msg("Unknown"),
};

const GROUP_CONTROL_LABELS: Readonly<Record<SnapshotGroup["control"], string>> = {
  switch: msg("Read-only"),
  core: msg("Core"),
  device_upgrade: msg("Host-gated"),
};

const CAPABILITY_STATE_LABELS: Readonly<
  Record<ThreadToolsSnapshot["attachment"]["issued"]["browser"], string>
> = {
  granted: msg("Granted"),
  withheld: msg("Withheld"),
  unknown: msg("Unknown"),
};

const FORGE_STATE_LABELS: Readonly<Record<ThreadToolsSnapshot["forge"]["state"], string>> = {
  available: msg("Available"),
  unavailable: msg("Unavailable"),
  unknown: msg("Unknown"),
};

const DEVICE_READINESS_LABELS: Readonly<Record<ThreadToolsSnapshot["deviceReadiness"], string>> = {
  ready: msg("Ready"),
  needs_setup: msg("Needs setup"),
  unavailable: msg("Unavailable"),
  unknown: msg("Unknown"),
};

const CATALOG_MODE_LABELS: Readonly<Record<ThreadToolsSnapshot["catalog"]["mode"], string>> = {
  plain: msg("Standard list"),
  server_deferred: msg("Deferred (tool search)"),
  mixed: msg("Mixed"),
  unknown: msg("Unknown"),
};

const CATALOG_PROVENANCE_LABELS: Readonly<
  Record<ThreadToolsSnapshot["catalog"]["provenance"], string>
> = {
  server_list: msg("Observed from server list"),
  unknown: msg("Not yet observed"),
};

const POLICY_EDIT_MESSAGES: Readonly<Record<ThreadToolsSnapshot["policy"]["edit"], string>> = {
  read_only: COPY_MESSAGES.read_only,
  peer_origin: msg("Tool settings can only be changed on the owning environment."),
  unsupported: msg("Tool editing is not supported by this environment."),
  unavailable: COPY_MESSAGES.policy_unavailable,
};

const ATTACHMENT_CAPABILITY_LABELS: Readonly<
  Record<"browser" | "devices" | "backgroundWait", string>
> = {
  browser: msg("Browser"),
  devices: msg("Devices"),
  backgroundWait: msg("Background wait"),
};

const ATTACHMENT_CAPABILITY_KEYS = ["browser", "devices", "backgroundWait"] as const;

const COVERAGE_LABELS: Readonly<Record<OwnerProvider["mcp"]["coverage"], string>> = {
  unknown: msg("Unknown"),
  configured: msg("Configured"),
  partial: msg("Partial"),
  observed: msg("Observed"),
};

const DELIVERY_LABELS: Readonly<Record<OwnerProvider["delivery"], string>> = {
  codex_split: msg("Codex split HTTP"),
  claude_search: msg("Claude HTTP with tool search"),
  cursor_turn_config: msg("Cursor per-turn MCP"),
  opencode_managed: msg("OpenCode managed MCP"),
  pi_extension: msg("Pi injected extension"),
  omp_extension: msg("OMP injected extension"),
  acp_http: msg("ACP HTTP"),
  acp_over_acp: msg("MCP over ACP"),
  acp_stdio: msg("ACP stdio bridge"),
  acp_terminal: msg("ACP terminal fallback"),
  muse_config: msg("Muse session MCP"),
  unknown: msg("Unknown"),
};

const MCP_SERVER_STATE_LABELS: Readonly<
  Record<OwnerProvider["mcp"]["servers"][number]["state"], string>
> = {
  configured: msg("Configured"),
  ready: msg("Ready"),
  needs_sign_in: msg("Needs sign-in"),
  failed: msg("Failed"),
  unknown: msg("Unknown"),
};

const MCP_SERVER_SOURCE_LABELS: Readonly<
  Record<NonNullable<OwnerProvider["mcp"]["servers"][number]["source"]>, string>
> = {
  project: msg("Project"),
  user: msg("User"),
  managed: msg("Managed"),
  unknown: msg("Unknown"),
};

const PLUGIN_STATE_LABELS: Readonly<
  Record<OwnerProvider["extensions"]["plugins"][number]["state"], string>
> = {
  enabled: msg("Enabled"),
  disabled: msg("Disabled"),
  unknown: msg("Unknown"),
};

const RESTRICTED_WORK_LABELS: Readonly<
  Record<ThreadToolsSnapshot["policy"]["restrictedWork"], string>
> = {
  active: msg("Active"),
  inactive: msg("None"),
  unknown: msg("Unknown"),
};

const dateFormattersByLocale = new Map<string, Intl.DateTimeFormat>();

function formatTimestamp(epochMs: number, locale: string): string {
  let formatter = dateFormattersByLocale.get(locale);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
    dateFormattersByLocale.set(locale, formatter);
  }
  return formatter.format(epochMs);
}

function describeDriver(driver: OwnerProvider["driver"], resolve: MFunctionType): string {
  return driver === "unknown"
    ? resolve(msg("Unknown"))
    : (PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make(driver)] ?? driver);
}

function describeProviderCollectionEmpty(
  coverage: OwnerProvider["mcp"]["coverage"],
  itemCount: number,
  kind: "native" | "mcp" | "extensions",
  resolve: MFunctionType,
): string | null {
  if (coverage === "unknown") return resolve(COPY_MESSAGES.provider_unknown);
  if (itemCount > 0) return null;
  if (kind === "native") {
    return coverage === "observed"
      ? resolve(msg("No native tools observed."))
      : resolve(msg("No native tools reported."));
  }
  if (kind === "mcp") {
    return coverage === "configured"
      ? resolve(msg("No provider MCP servers configured."))
      : coverage === "observed"
        ? resolve(msg("No provider MCP servers observed."))
        : resolve(msg("No provider MCP servers reported."));
  }
  return coverage === "configured"
    ? resolve(msg("No extensions configured."))
    : coverage === "observed"
      ? resolve(msg("No extensions observed."))
      : resolve(msg("No extensions reported."));
}

function formatUnknownOffNotice(count: number, resolve: MFunctionType): string | null {
  if (count <= 0) return null;
  return resolve(
    msg(
      "{count, plural, one {{count} other saved group is off (newer server version).} other {{count} other saved groups are off (newer server version).}}",
      { count },
    ),
  );
}

export interface PresentedThreadToolsCapabilityDiff {
  readonly key: "browser" | "devices" | "backgroundWait";
  readonly label: string;
  readonly issuedLabel: string;
  readonly nextAttachmentLabel: string;
}

export interface PresentedThreadToolsTool {
  readonly name: SnapshotTool["name"];
  readonly access: SnapshotTool["access"];
  readonly accessLabel: string;
  readonly effect: SnapshotTool["effect"];
  readonly effectLabel: string;
  readonly destructiveHint: boolean;
  readonly destructiveLabel: string | null;
  readonly protocolListing: SnapshotTool["protocolListing"];
  readonly protocolListingLabel: string;
  readonly serverListEvidence: SnapshotTool["serverListEvidence"];
  readonly serverListEvidenceLabel: string;
  readonly callGate: SnapshotTool["callGate"];
  readonly callGateLabel: string | null;
  readonly hiddenReason: SnapshotTool["hiddenReason"];
  readonly hiddenReasonLabel: string | null;
  readonly requires: ReadonlyArray<{
    readonly key: SnapshotTool["requires"][number];
    readonly label: string;
  }>;
}

export interface PresentedThreadToolsGroup {
  readonly id: ThreadToolsGroupId;
  readonly label: string;
  readonly choice: SnapshotGroup["choice"];
  readonly choiceLabel: string;
  readonly control: SnapshotGroup["control"];
  readonly controlLabel: string;
  readonly toolCount: number;
  readonly tools: ReadonlyArray<PresentedThreadToolsTool>;
}

export interface PresentedThreadToolsOwnerProvider {
  readonly driverLabel: string;
  readonly deliveryLabel: string;
  readonly native: {
    readonly coverage: OwnerProvider["native"]["coverage"];
    readonly coverageLabel: string;
    readonly countNote: string | null;
    readonly truncatedNote: string | null;
    readonly knownNamesLabel: string;
    readonly knownNames: ReadonlyArray<string>;
    readonly emptyNotice: string | null;
  };
  readonly mcp: {
    readonly coverage: OwnerProvider["mcp"]["coverage"];
    readonly coverageLabel: string;
    readonly truncatedNote: string | null;
    readonly emptyNotice: string | null;
    readonly servers: ReadonlyArray<{
      readonly ordinal: number;
      readonly displayName: string;
      readonly state: OwnerProvider["mcp"]["servers"][number]["state"];
      readonly stateLabel: string;
      readonly sourceLabel: string | null;
      readonly toolCountLabel: string | null;
    }>;
  };
  readonly extensions: {
    readonly coverage: OwnerProvider["extensions"]["coverage"];
    readonly coverageLabel: string;
    readonly truncatedNote: string | null;
    readonly emptyNotice: string | null;
    readonly activityLineCountLabel: string | null;
    readonly plugins: ReadonlyArray<{
      readonly ordinal: number;
      readonly displayName: string;
      readonly state: OwnerProvider["extensions"]["plugins"][number]["state"];
      readonly stateLabel: string;
    }>;
  };
}

export interface PresentedThreadToolsSnapshot {
  readonly sampledAtLabel: string;
  readonly attachmentGeneration: number;
  readonly policy: {
    readonly revision: number;
    readonly offGroups: ReadonlyArray<{ readonly id: ThreadToolsGroupId; readonly label: string }>;
    readonly unknownOffCount: number;
    readonly unknownOffNotice: string | null;
    readonly restrictedWork: ThreadToolsSnapshot["policy"]["restrictedWork"];
    readonly restrictedWorkLabel: string;
    readonly edit: ThreadToolsSnapshot["policy"]["edit"];
    readonly editNotice: string;
  };
  readonly attachment: {
    readonly state: ThreadToolsSnapshot["attachment"]["state"];
    readonly label: string;
    readonly issued: ReadonlyArray<{
      readonly key: "browser" | "devices" | "backgroundWait";
      readonly label: string;
      readonly state: ThreadToolsSnapshot["attachment"]["issued"]["browser"];
      readonly stateLabel: string;
    }>;
    readonly nextAttachment: ReadonlyArray<{
      readonly key: "browser" | "devices" | "backgroundWait";
      readonly label: string;
      readonly state: ThreadToolsSnapshot["attachment"]["nextAttachment"]["browser"];
      readonly stateLabel: string;
    }>;
    readonly nextAttachmentDiffs: ReadonlyArray<PresentedThreadToolsCapabilityDiff>;
  };
  readonly forge: {
    readonly state: ThreadToolsSnapshot["forge"]["state"];
    readonly label: string;
  };
  readonly deviceReadiness: {
    readonly state: ThreadToolsSnapshot["deviceReadiness"];
    readonly label: string;
    readonly notice: string | null;
  };
  readonly catalog: {
    readonly mode: ThreadToolsSnapshot["catalog"]["mode"];
    readonly modeLabel: string;
    readonly provenance: ThreadToolsSnapshot["catalog"]["provenance"];
    readonly provenanceLabel: string;
    readonly listReturnedAtLabel: string | null;
    readonly caution: string;
  };
  readonly unknownDescriptorCount: number;
  readonly unknownDescriptorNotice: string | null;
  readonly groups: ReadonlyArray<PresentedThreadToolsGroup>;
  /** Null when `snapshot.provider.visibility === "restricted"` (non-owner roles). */
  readonly provider: PresentedThreadToolsOwnerProvider | null;
}

export interface PresentedLinkedThreadTools {
  readonly hasSummary: boolean;
  readonly notice: string;
  readonly destinationNote: string | null;
  readonly summary: {
    readonly revision: number;
    readonly offGroups: ReadonlyArray<{ readonly id: ThreadToolsGroupId; readonly label: string }>;
    readonly unknownOffCount: number;
    readonly unknownOffNotice: string | null;
    readonly restrictedWork: ToolkitPolicySummary["restrictedWork"];
    readonly restrictedWorkLabel: string;
  } | null;
}

export function describeThreadToolsCopy(
  key: ThreadToolsCopyKey,
  resolve: MFunctionType = mFallback,
): string {
  return resolve(COPY_MESSAGES[key]);
}

export function describeThreadToolsError(
  reason: ThreadToolsReadError["reason"],
  resolve: MFunctionType = mFallback,
): string {
  return resolve(ERROR_MESSAGES[reason]);
}

function presentOwnerProvider(
  provider: OwnerProvider,
  resolve: MFunctionType,
): PresentedThreadToolsOwnerProvider {
  const truncatedNoteText = resolve(msg("List truncated to fit snapshot limit."));
  const nativeCount = provider.native.count;
  const nativeCountNote =
    nativeCount === undefined
      ? null
      : provider.native.coverage === "observed"
        ? resolve(
            msg(
              "{count, plural, one {{count} native tool observed} other {{count} native tools observed}}",
              { count: nativeCount },
            ),
          )
        : resolve(
            msg(
              "{count, plural, one {{count} tool in partial provider listing} other {{count} tools in partial provider listing}}",
              { count: nativeCount },
            ),
          );
  const nativeItemCount = provider.native.knownNames.length + (nativeCount ?? 0);
  const extensionsItemCount =
    provider.extensions.plugins.length + (provider.extensions.activityLineCount ?? 0);

  return {
    driverLabel: describeDriver(provider.driver, resolve),
    deliveryLabel: resolve(DELIVERY_LABELS[provider.delivery]),
    native: {
      coverage: provider.native.coverage,
      coverageLabel: resolve(COVERAGE_LABELS[provider.native.coverage]),
      countNote: nativeCountNote,
      truncatedNote: provider.native.truncated === true ? truncatedNoteText : null,
      knownNamesLabel: resolve(msg("Reported familiar names")),
      knownNames: provider.native.knownNames,
      emptyNotice: describeProviderCollectionEmpty(
        provider.native.coverage,
        nativeItemCount,
        "native",
        resolve,
      ),
    },
    mcp: {
      coverage: provider.mcp.coverage,
      coverageLabel: resolve(COVERAGE_LABELS[provider.mcp.coverage]),
      truncatedNote: provider.mcp.truncated === true ? truncatedNoteText : null,
      emptyNotice: describeProviderCollectionEmpty(
        provider.mcp.coverage,
        provider.mcp.servers.length,
        "mcp",
        resolve,
      ),
      servers: provider.mcp.servers.map((server) => ({
        ordinal: server.ordinal,
        displayName: server.name ?? resolve(msg("Server {ordinal}", { ordinal: server.ordinal })),
        state: server.state,
        stateLabel: resolve(MCP_SERVER_STATE_LABELS[server.state]),
        sourceLabel:
          server.source === undefined ? null : resolve(MCP_SERVER_SOURCE_LABELS[server.source]),
        toolCountLabel:
          server.toolCount === undefined
            ? null
            : resolve(
                msg("{count, plural, one {{count} observed tool} other {{count} observed tools}}", {
                  count: server.toolCount,
                }),
              ),
      })),
    },
    extensions: {
      coverage: provider.extensions.coverage,
      coverageLabel: resolve(COVERAGE_LABELS[provider.extensions.coverage]),
      truncatedNote: provider.extensions.truncated === true ? truncatedNoteText : null,
      emptyNotice: describeProviderCollectionEmpty(
        provider.extensions.coverage,
        extensionsItemCount,
        "extensions",
        resolve,
      ),
      activityLineCountLabel:
        provider.extensions.activityLineCount === undefined
          ? null
          : resolve(
              msg(
                "{count, plural, one {{count} extension activity line} other {{count} extension activity lines}}",
                { count: provider.extensions.activityLineCount },
              ),
            ),
      plugins: provider.extensions.plugins.map((plugin) => ({
        ordinal: plugin.ordinal,
        displayName: plugin.name ?? resolve(msg("Plugin {ordinal}", { ordinal: plugin.ordinal })),
        state: plugin.state,
        stateLabel: resolve(PLUGIN_STATE_LABELS[plugin.state]),
      })),
    },
  };
}

export function presentThreadToolsSnapshot(
  snapshot: ThreadToolsSnapshot,
  locale: string,
  resolve: MFunctionType = mFallback,
): PresentedThreadToolsSnapshot {
  const attachmentLabel =
    snapshot.attachment.state === "attached"
      ? resolve(msg("Connected"))
      : snapshot.attachment.state === "unattached"
        ? resolve(COPY_MESSAGES.no_attachment)
        : resolve(COPY_MESSAGES.attachment_unknown);

  const issued = ATTACHMENT_CAPABILITY_KEYS.map((key) => {
    const state = snapshot.attachment.issued[key];
    return {
      key,
      label: resolve(ATTACHMENT_CAPABILITY_LABELS[key]),
      state,
      stateLabel: resolve(CAPABILITY_STATE_LABELS[state]),
    };
  });
  const nextAttachment = ATTACHMENT_CAPABILITY_KEYS.map((key) => {
    const state = snapshot.attachment.nextAttachment[key];
    return {
      key,
      label: resolve(ATTACHMENT_CAPABILITY_LABELS[key]),
      state,
      stateLabel: resolve(CAPABILITY_STATE_LABELS[state]),
    };
  });
  // Compare issued against nextAttachment only when both sides are known.
  const nextAttachmentDiffs: Array<PresentedThreadToolsCapabilityDiff> = [];
  for (const key of ATTACHMENT_CAPABILITY_KEYS) {
    const issuedState = snapshot.attachment.issued[key];
    const nextState = snapshot.attachment.nextAttachment[key];
    if (issuedState !== "unknown" && nextState !== "unknown" && issuedState !== nextState) {
      nextAttachmentDiffs.push({
        key,
        label: resolve(ATTACHMENT_CAPABILITY_LABELS[key]),
        issuedLabel: resolve(CAPABILITY_STATE_LABELS[issuedState]),
        nextAttachmentLabel: resolve(CAPABILITY_STATE_LABELS[nextState]),
      });
    }
  }

  return {
    sampledAtLabel: formatTimestamp(snapshot.sampledAt, locale),
    attachmentGeneration: snapshot.attachmentGeneration,
    policy: {
      revision: snapshot.policy.revision,
      offGroups: snapshot.policy.off.map((id) => ({ id, label: resolve(GROUP_LABELS[id]) })),
      unknownOffCount: snapshot.policy.unknownOffCount,
      unknownOffNotice: formatUnknownOffNotice(snapshot.policy.unknownOffCount, resolve),
      restrictedWork: snapshot.policy.restrictedWork,
      restrictedWorkLabel: resolve(RESTRICTED_WORK_LABELS[snapshot.policy.restrictedWork]),
      edit: snapshot.policy.edit,
      editNotice: resolve(POLICY_EDIT_MESSAGES[snapshot.policy.edit]),
    },
    attachment: {
      state: snapshot.attachment.state,
      label: attachmentLabel,
      issued,
      nextAttachment,
      nextAttachmentDiffs,
    },
    forge: {
      state: snapshot.forge.state,
      label: resolve(FORGE_STATE_LABELS[snapshot.forge.state]),
    },
    deviceReadiness: {
      state: snapshot.deviceReadiness,
      label: resolve(DEVICE_READINESS_LABELS[snapshot.deviceReadiness]),
      notice:
        snapshot.deviceReadiness === "unavailable"
          ? resolve(COPY_MESSAGES.device_unavailable)
          : null,
    },
    catalog: {
      mode: snapshot.catalog.mode,
      modeLabel: resolve(CATALOG_MODE_LABELS[snapshot.catalog.mode]),
      provenance: snapshot.catalog.provenance,
      provenanceLabel: resolve(CATALOG_PROVENANCE_LABELS[snapshot.catalog.provenance]),
      listReturnedAtLabel:
        snapshot.catalog.listReturnedAt === undefined
          ? null
          : formatTimestamp(snapshot.catalog.listReturnedAt, locale),
      caution: resolve(COPY_MESSAGES.catalog_unconfirmed),
    },
    unknownDescriptorCount: snapshot.unknownDescriptorCount,
    unknownDescriptorNotice:
      snapshot.unknownDescriptorCount > 0
        ? resolve(
            msg(
              "{count, plural, one {{count} newer tool or group was omitted by this client.} other {{count} newer tools or groups were omitted by this client.}}",
              { count: snapshot.unknownDescriptorCount },
            ),
          )
        : null,
    groups: snapshot.groups.map((group) => ({
      id: group.id,
      label: resolve(GROUP_LABELS[group.id]),
      choice: group.choice,
      choiceLabel: resolve(GROUP_CHOICE_LABELS[group.choice]),
      control: group.control,
      controlLabel: resolve(GROUP_CONTROL_LABELS[group.control]),
      toolCount: group.tools.length,
      tools: group.tools.map((tool) => ({
        name: tool.name,
        access: tool.access,
        accessLabel: resolve(ACCESS_LABELS[tool.access]),
        effect: tool.effect,
        effectLabel: resolve(EFFECT_LABELS[tool.effect]),
        destructiveHint: tool.destructiveHint,
        destructiveLabel: tool.destructiveHint ? resolve(msg("Destructive")) : null,
        protocolListing: tool.protocolListing,
        protocolListingLabel: resolve(PROTOCOL_LISTING_LABELS[tool.protocolListing]),
        serverListEvidence: tool.serverListEvidence,
        serverListEvidenceLabel: resolve(SERVER_LIST_EVIDENCE_LABELS[tool.serverListEvidence]),
        callGate: tool.callGate,
        callGateLabel:
          tool.callGate === undefined ? null : resolve(CALL_GATE_LABELS[tool.callGate]),
        hiddenReason: tool.hiddenReason,
        hiddenReasonLabel:
          tool.hiddenReason === undefined ? null : resolve(HIDDEN_REASON_LABELS[tool.hiddenReason]),
        requires: tool.requires.map((requirement) => ({
          key: requirement,
          label: resolve(REQUIREMENT_LABELS[requirement]),
        })),
      })),
    })),
    provider:
      snapshot.provider.visibility === "owner"
        ? presentOwnerProvider(snapshot.provider, resolve)
        : null,
  };
}

export function presentLinkedThreadTools(
  summary: ToolkitPolicySummary | undefined,
  destinationLabel: string | undefined,
  resolve: MFunctionType = mFallback,
): PresentedLinkedThreadTools {
  const trimmedLabel = destinationLabel?.trim();
  const destinationNote =
    trimmedLabel !== undefined && trimmedLabel.length > 0
      ? resolve(
          msg("Open this thread on {label} to inspect full tool details.", {
            label: trimmedLabel,
          }),
        )
      : null;

  if (summary === undefined) {
    return {
      hasSummary: false,
      notice: resolve(COPY_MESSAGES.linked_unknown),
      destinationNote,
      summary: null,
    };
  }

  return {
    hasSummary: true,
    notice: resolve(COPY_MESSAGES.linked_summary),
    destinationNote,
    summary: {
      revision: summary.revision,
      offGroups: summary.off.map((id) => ({ id, label: resolve(GROUP_LABELS[id]) })),
      unknownOffCount: summary.unknownOffCount,
      unknownOffNotice: formatUnknownOffNotice(summary.unknownOffCount, resolve),
      restrictedWork: summary.restrictedWork,
      restrictedWorkLabel: resolve(RESTRICTED_WORK_LABELS[summary.restrictedWork]),
    },
  };
}
