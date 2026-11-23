import type {
  EnvironmentId,
  ProjectId,
  ScopedProjectRef,
  ScopedThreadRef,
  ServerConfig,
  ServerSettings,
  SidebarMode,
} from "@t3tools/contracts";
import { isListedThreadLineage } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "../environment/scoped.ts";
import { availableScratchWorkspaceRoot } from "../operations/projects.ts";
import type { EnvironmentCatalogState } from "./connections.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import type { OlderSettledScope } from "./olderSettledThreads.ts";
import { isScratchProject } from "./projects.ts";
import type { ThreadSearchScope } from "./threadSearch.ts";
import { resolveListedAncestorThreadRef } from "./threadShell.ts";
import { resolveThreadActivityTimestamp, toSortableTimestamp } from "./threadSort.ts";

export interface ChatEnvironmentCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connectionPhase: EnvironmentConnectionPhase;
  /** False for disabled connections on mobile; defaults to enabled when omitted. */
  readonly isEnabled?: boolean;
  readonly lastKnownOfferChat?: boolean | undefined;
  readonly serverConfig:
    | (Pick<ServerConfig, "scratchWorkspaceRoot" | "settings"> & {
        readonly environment?: {
          readonly capabilities?: {
            readonly offerChatSetting?: boolean | undefined;
          };
        };
      })
    | null;
}

export type PrimaryChatEnvironmentResolution<
  T extends ChatEnvironmentCandidate = ChatEnvironmentCandidate,
> =
  | {
      readonly status: "ready";
      readonly primary: T;
      readonly alternatives: readonly T[];
      readonly isExplicit: boolean;
    }
  | {
      readonly status: "primary-offline";
      readonly primary: T;
      readonly alternatives: readonly T[];
      readonly isExplicit: boolean;
    }
  | {
      readonly status: "primary-chat-disabled";
      readonly primary: T;
      readonly alternatives: readonly T[];
      readonly isExplicit: boolean;
    }
  | {
      readonly status: "primary-unavailable";
      readonly reason: "connecting" | "loading-config" | "missing-scratch";
      readonly primary: T;
      readonly alternatives: readonly T[];
      readonly isExplicit: boolean;
    }
  | {
      readonly status: "client-primary-registering";
      readonly primary: null;
      readonly alternatives: readonly T[];
      readonly isExplicit: false;
    }
  | {
      readonly status: "none";
      readonly primary: null;
      readonly alternatives: readonly T[];
      readonly isExplicit: false;
    };

/** Older servers without `offerChat` are treated as offering Chat. */
export function environmentOffersChatSetting(
  settings: Partial<Pick<ServerSettings, "offerChat">> | null | undefined,
): boolean {
  return settings?.offerChat !== false;
}

export function serverSupportsOfferChatSetting(
  serverConfig:
    | {
        readonly environment?: {
          readonly capabilities?: {
            readonly offerChatSetting?: boolean | undefined;
          };
        };
      }
    | null
    | undefined,
): boolean {
  return serverConfig?.environment?.capabilities?.offerChatSetting === true;
}

export function serverConfigOffersChat(
  serverConfig:
    | (Partial<Pick<ServerConfig, "settings">> & {
        readonly environment?: {
          readonly capabilities?: {
            readonly offerChatSetting?: boolean | undefined;
          };
        };
      })
    | null
    | undefined,
): boolean {
  if (serverConfig?.environment !== undefined && !serverSupportsOfferChatSetting(serverConfig)) {
    return true;
  }
  return environmentOffersChatSetting(serverConfig?.settings);
}

export function createLastKnownOfferChatByEnvironmentAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  return Atom.make((get) => {
    const previous = Option.getOrNull(get.self<ReadonlyMap<EnvironmentId, boolean>>());
    const next = new Map<EnvironmentId, boolean>();
    for (const [id, entry] of get(input.catalogValueAtom).entries) {
      const config = entry.enabled ? get(input.serverConfigValueAtom(id)) : null;
      const offerChat = config === null ? previous?.get(id) : serverConfigOffersChat(config);
      if (offerChat !== undefined) next.set(id, offerChat);
    }
    return previous?.size === next.size &&
      [...next].every(([id, value]) => previous.get(id) === value)
      ? previous
      : next;
  }).pipe(Atom.keepAlive, Atom.withLabel("last-known-offer-chat-by-environment"));
}

type ChatEnvironmentState = Pick<
  ChatEnvironmentCandidate,
  "connectionPhase" | "serverConfig" | "isEnabled" | "lastKnownOfferChat"
>;

function environmentOffersChat(environment: ChatEnvironmentState): boolean {
  return environment.serverConfig === null
    ? environment.lastKnownOfferChat !== false
    : serverConfigOffersChat(environment.serverConfig);
}

type ChatEnvironmentUnavailableReason =
  | "offer-chat-off"
  | "offline"
  | "connecting"
  | "loading-config"
  | "missing-scratch";

function chatEnvironmentUnavailableReason(
  environment: ChatEnvironmentState,
): ChatEnvironmentUnavailableReason | null {
  if (!environmentOffersChat(environment)) return "offer-chat-off";
  if (environment.isEnabled === false) return "offline";
  if (
    environment.connectionPhase === "connecting" ||
    environment.connectionPhase === "reconnecting"
  ) {
    return "connecting";
  }
  if (environment.connectionPhase !== "connected") return "offline";
  if (environment.serverConfig === null) return "loading-config";
  return availableScratchWorkspaceRoot(environment.connectionPhase, environment.serverConfig) ===
    null
    ? "missing-scratch"
    : null;
}

export function canStartChatOnEnvironment(environment: ChatEnvironmentState): boolean {
  return chatEnvironmentUnavailableReason(environment) === null;
}

export function selectablePrimaryChatEnvironments<T extends ChatEnvironmentCandidate>(
  environments: ReadonlyArray<T>,
): T[] {
  return environments.filter(
    (environment) => environment.isEnabled !== false && environmentOffersChat(environment),
  );
}

export function shouldShowChatEnvironmentBadge(
  environments: ReadonlyArray<ChatEnvironmentState>,
): boolean {
  return (
    environments.filter(
      (environment) =>
        environment.isEnabled !== false &&
        environment.connectionPhase === "connected" &&
        environmentOffersChat(environment),
    ).length > 1
  );
}

export function resolvePrimaryChatEnvironment<T extends ChatEnvironmentCandidate>(input: {
  readonly environments: ReadonlyArray<T>;
  readonly configuredPrimaryChatEnvironmentId: EnvironmentId | null;
  readonly clientPrimaryEnvironmentId: EnvironmentId | null;
  readonly clientPrimaryEnvironmentRegistering?: boolean;
  readonly chosenPrimary?: T | null;
}): PrimaryChatEnvironmentResolution<T> {
  const configured = input.environments.find(
    (candidate) => candidate.environmentId === input.configuredPrimaryChatEnvironmentId,
  );
  const eligible = input.environments.filter(environmentOffersChat);
  const clientPrimary = eligible.find(
    (candidate) => candidate.environmentId === input.clientPrimaryEnvironmentId,
  );
  const chosenPrimary = input.chosenPrimary;
  const chosen = chosenPrimary
    ? (input.environments.find(
        (candidate) => candidate.environmentId === chosenPrimary.environmentId,
      ) ?? { ...chosenPrimary, connectionPhase: "offline" as const, serverConfig: null })
    : null;
  if (
    chosen === null &&
    configured === undefined &&
    input.clientPrimaryEnvironmentId === null &&
    input.clientPrimaryEnvironmentRegistering
  ) {
    return {
      status: "client-primary-registering",
      primary: null,
      alternatives: input.environments.filter(canStartChatOnEnvironment),
      isExplicit: false,
    };
  }
  const primary = chosen ?? configured ?? clientPrimary ?? eligible[0];
  if (!primary) return { status: "none", primary: null, alternatives: [], isExplicit: false };

  const result = {
    primary,
    isExplicit: primary.environmentId === input.configuredPrimaryChatEnvironmentId,
    alternatives: input.environments.filter(
      (candidate) =>
        candidate.environmentId !== primary.environmentId && canStartChatOnEnvironment(candidate),
    ),
  };
  const reason = chatEnvironmentUnavailableReason(primary);
  switch (reason) {
    case null:
      return { ...result, status: "ready" };
    case "offer-chat-off":
      return { ...result, status: "primary-chat-disabled" };
    case "offline":
      return { ...result, status: "primary-offline" };
    default:
      return { ...result, reason, status: "primary-unavailable" };
  }
}

export function unavailableSavedPrimaryChatEnvironment<T extends ChatEnvironmentCandidate>(
  resolution: PrimaryChatEnvironmentResolution<T>,
  selectableEnvironments: readonly T[],
): Extract<
  PrimaryChatEnvironmentResolution<T>,
  { status: "primary-offline" | "primary-chat-disabled" }
> | null {
  if (
    !resolution.isExplicit ||
    (resolution.status !== "primary-offline" && resolution.status !== "primary-chat-disabled")
  ) {
    return null;
  }
  return selectableEnvironments.some(
    (environment) => environment.environmentId === resolution.primary.environmentId,
  )
    ? null
    : resolution;
}

export function chatDestinationUnavailableTitle(
  resolution: Exclude<PrimaryChatEnvironmentResolution, { status: "ready" }>,
  resolve: MFunctionType = mFallback,
): string {
  const environment = resolution.primary?.label ?? "";
  switch (resolution.status) {
    case "none":
      return resolve(msg("No environment offers Chat"));
    case "client-primary-registering":
      return resolve(
        msg("{environment} is still connecting", {
          environment: resolve(msg("Primary chat environment")),
        }),
      );
    case "primary-chat-disabled":
      return resolve(msg("{environment} no longer offers Chat", { environment }));
    case "primary-offline":
      return resolve(msg("{environment} is offline", { environment }));
    case "primary-unavailable":
      switch (resolution.reason) {
        case "connecting":
          return resolve(msg("{environment} is still connecting", { environment }));
        case "loading-config":
          return resolve(msg("{environment} is still loading its configuration", { environment }));
        case "missing-scratch":
          return resolve(msg("{environment} has no available chat folder", { environment }));
      }
  }
}

export function chatDestinationNoAlternativeDescription(
  resolution: Exclude<PrimaryChatEnvironmentResolution, { status: "ready" }>,
  resolve: MFunctionType = mFallback,
): string {
  if (resolution.status === "none") {
    return resolve(
      msg("Connect an environment with Offer Chat enabled in Settings to start a chat."),
    );
  }
  return resolve(msg("No other environment offering Chat is connected."));
}

export interface ChatThreadClassificationContext {
  readonly projectByKey: ReadonlyMap<
    string,
    Pick<EnvironmentProject, "workspaceRoot" | "isScratch">
  >;
  readonly serverConfigByEnvironmentId: ReadonlyMap<
    EnvironmentId,
    Pick<ServerConfig, "scratchWorkspaceRoot" | "settings"> & {
      readonly environment?: {
        readonly capabilities?: {
          readonly offerChatSetting?: boolean | undefined;
        };
      };
    }
  >;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly lastKnownOfferChatByEnvironmentId?: ReadonlyMap<EnvironmentId, boolean>;
}

function isProjectlessThread(
  thread: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
  context: Pick<ChatThreadClassificationContext, "projectByKey" | "serverConfigByEnvironmentId">,
): boolean {
  const project = context.projectByKey.get(
    scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)),
  );
  if (!project) return false;
  return isScratchProject(
    project,
    context.serverConfigByEnvironmentId.get(thread.environmentId)?.scratchWorkspaceRoot,
  );
}

/**
 * A project-less thread lives in Chat while its environment is connected and offers Chat.
 * Otherwise it stays reachable in Code so no thread disappears when an environment turns Chat off
 * or goes offline.
 */
export function isChatViewThread(
  thread: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
  context: ChatThreadClassificationContext,
): boolean {
  if (!isProjectlessThread(thread, context)) return false;
  if (!context.connectedEnvironmentIds.has(thread.environmentId)) return false;
  return serverConfigOffersChat(context.serverConfigByEnvironmentId.get(thread.environmentId));
}

export function isCodeViewThread(
  thread: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
  context: ChatThreadClassificationContext,
): boolean {
  return !isChatViewThread(thread, context);
}

export function shouldHideScratchProjectInCodeView(
  project: Pick<EnvironmentProject, "environmentId" | "workspaceRoot" | "isScratch">,
  context: Pick<
    ChatThreadClassificationContext,
    "serverConfigByEnvironmentId" | "connectedEnvironmentIds"
  >,
): boolean {
  const serverConfig = context.serverConfigByEnvironmentId.get(project.environmentId);
  if (!isScratchProject(project, serverConfig?.scratchWorkspaceRoot)) return false;
  if (!context.connectedEnvironmentIds.has(project.environmentId)) return false;
  return serverConfigOffersChat(serverConfig);
}

export function filterChatViewThreads<
  TThread extends Pick<
    EnvironmentThreadShell,
    "id" | "environmentId" | "projectId" | "archivedAt" | "lineage"
  >,
>(
  threads: ReadonlyArray<TThread>,
  context: ChatThreadClassificationContext,
  delegatedUnderParent?: ReadonlySet<string>,
): TThread[] {
  return threads.filter((thread) => {
    if (thread.archivedAt !== null) return false;
    if (!isListedThreadLineage(thread.lineage)) return false;
    if (
      delegatedUnderParent?.has(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)))
    ) {
      return false;
    }
    return isChatViewThread(thread, context);
  });
}

export function resolveSidebarModeForThread(
  thread: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
  context: ChatThreadClassificationContext,
): SidebarMode {
  return isChatViewThread(thread, context) ? "chat" : "code";
}

/**
 * Classifies an open thread by its listed sidebar row (resolving hidden delegated children,
 * side chats, and subagents to their listed ancestor), returning null until that row and its
 * project are loaded.
 */
export function resolveSidebarModeForListedThread(
  ref: ScopedThreadRef,
  threads: ReadonlyArray<
    Pick<
      EnvironmentThreadShell,
      "id" | "environmentId" | "projectId" | "lineage" | "delegatedFrom" | "archivedAt"
    >
  >,
  context: ChatThreadClassificationContext,
): (SidebarRouteSyncState & { readonly listedThreadKey: string }) | null {
  const ancestorRef = resolveListedAncestorThreadRef(ref, threads);
  const ancestor = threads.find(
    (candidate) =>
      candidate.environmentId === ancestorRef.environmentId &&
      candidate.id === ancestorRef.threadId,
  );
  if (!ancestor) return null;
  if (
    !context.projectByKey.has(
      scopedProjectKey(scopeProjectRef(ancestor.environmentId, ancestor.projectId)),
    )
  ) {
    return null;
  }
  return {
    routeKey: scopedThreadKey(ref),
    listedThreadKey: scopedThreadKey(ancestorRef),
    expectedMode: resolveSidebarModeForThread(ancestor, context),
  };
}

export interface SidebarRouteSyncState {
  readonly routeKey: string;
  readonly expectedMode: SidebarMode;
}

export type SidebarRouteSyncDecision =
  | { readonly action: "reset"; readonly nextSynced: null }
  | { readonly action: "keep"; readonly nextSynced: SidebarRouteSyncState }
  | {
      readonly action: "switch-window";
      readonly mode: SidebarMode;
      readonly nextSynced: SidebarRouteSyncState;
    };

/**
 * Decides whether a route/partition update should switch this window's sidebar view.
 * Manual toggles stay intact while the open target and its partition are unchanged; when the
 * target changes or its partition moves (host connects, Turn into project, Offer Chat toggled),
 * the window follows the row without writing to persisted settings.
 */
export function nextSidebarRouteSyncDecision(
  lastSynced: SidebarRouteSyncState | null,
  current: {
    readonly routeKey: string | null;
    readonly expectedMode: SidebarMode | null;
  },
): SidebarRouteSyncDecision {
  if (current.routeKey === null || current.expectedMode === null) {
    return { action: "reset", nextSynced: null };
  }
  if (
    lastSynced !== null &&
    lastSynced.routeKey === current.routeKey &&
    lastSynced.expectedMode === current.expectedMode
  ) {
    return { action: "keep", nextSynced: lastSynced };
  }
  return {
    action: "switch-window",
    mode: current.expectedMode,
    nextSynced: {
      routeKey: current.routeKey,
      expectedMode: current.expectedMode,
    },
  };
}

export function isDraftInSidebarMode(
  draft: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
  mode: SidebarMode,
  context: ChatThreadClassificationContext,
): boolean {
  const config = context.serverConfigByEnvironmentId.get(draft.environmentId);
  const offersChat =
    config !== undefined
      ? serverConfigOffersChat(config)
      : context.lastKnownOfferChatByEnvironmentId?.get(draft.environmentId) !== false;
  // Local drafts must stay reachable while the environment reconnects.
  const draftMode = isProjectlessThread(draft, context) && offersChat ? "chat" : "code";
  return mode === draftMode;
}

/**
 * Builds older-settled history scopes that match the exact Code/Chat project partition, so Code
 * never counts or pages hidden Chat scratch projects and Chat pages only connected Chat projects.
 */
export function buildThreadListSearchInput(input: {
  readonly mode: SidebarMode;
  readonly query: string;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedProjectRefs: ReadonlyArray<ScopedProjectRef> | null;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly context: ChatThreadClassificationContext;
}): { readonly environmentIds: ReadonlyArray<EnvironmentId>; readonly scope: ThreadSearchScope } {
  if (input.query.trim().length === 0) return { environmentIds: [], scope: {} };
  const connected = [...input.context.connectedEnvironmentIds];
  if (input.mode === "chat") {
    const chatScopes = buildModeOlderSettledScopes({
      mode: "chat",
      environmentIds: connected,
      projects: input.projects,
      context: input.context,
    });
    return {
      environmentIds: chatScopes.map((entry) => entry.environmentId),
      scope: { projectIds: chatScopes.flatMap((entry) => entry.projectIds ?? []) },
    };
  }

  const environmentIds = connected.filter(
    (environmentId) =>
      (input.selectedEnvironmentId === null || input.selectedEnvironmentId === environmentId) &&
      (input.selectedProjectRefs === null ||
        input.selectedProjectRefs.some((ref) => ref.environmentId === environmentId)),
  );
  const projectIds = input.selectedProjectRefs?.map((ref) => ref.projectId);
  return { environmentIds, scope: projectIds?.length ? { projectIds } : {} };
}

export function buildModeOlderSettledScopes(input: {
  readonly mode: SidebarMode;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly projects: ReadonlyArray<
    Pick<EnvironmentProject, "id" | "environmentId" | "workspaceRoot" | "isScratch">
  >;
  readonly selectedProjectKeys?: ReadonlySet<string> | null;
  readonly context: Pick<
    ChatThreadClassificationContext,
    "serverConfigByEnvironmentId" | "connectedEnvironmentIds"
  >;
}): ReadonlyArray<OlderSettledScope> {
  const projectsByEnv = new Map<
    EnvironmentId,
    Array<Pick<EnvironmentProject, "id" | "environmentId" | "workspaceRoot" | "isScratch">>
  >();
  for (const project of input.projects) {
    const list = projectsByEnv.get(project.environmentId);
    if (list) list.push(project);
    else projectsByEnv.set(project.environmentId, [project]);
  }

  return input.environmentIds.flatMap((environmentId): ReadonlyArray<OlderSettledScope> => {
    const envProjects = projectsByEnv.get(environmentId) ?? [];
    if (input.mode === "chat") {
      const chatProjectIds = envProjects
        .filter((project) => shouldHideScratchProjectInCodeView(project, input.context))
        .map((project) => project.id);
      return chatProjectIds.length === 0 ? [] : [{ environmentId, projectIds: chatProjectIds }];
    }

    const selectedKeys = input.selectedProjectKeys ?? null;
    if (selectedKeys !== null) {
      const codeProjectIds = envProjects
        .filter(
          (project) =>
            selectedKeys.has(scopedProjectKey(scopeProjectRef(environmentId, project.id))) &&
            !shouldHideScratchProjectInCodeView(project, input.context),
        )
        .map((project) => project.id);
      return codeProjectIds.length === 0 ? [] : [{ environmentId, projectIds: codeProjectIds }];
    }

    const hidesScratchOnEnv =
      input.context.connectedEnvironmentIds.has(environmentId) &&
      serverConfigOffersChat(input.context.serverConfigByEnvironmentId.get(environmentId));
    if (!hidesScratchOnEnv) {
      return [{ environmentId, projectIds: null }];
    }
    const codeProjectIds = envProjects
      .filter((project) => !shouldHideScratchProjectInCodeView(project, input.context))
      .map((project) => project.id);
    return codeProjectIds.length === 0 ? [] : [{ environmentId, projectIds: codeProjectIds }];
  });
}

export type ChatDateBucketKey = "today" | "yesterday" | "earlier-this-week" | `month:${string}`;

export interface ChatDateGroup<TThread> {
  readonly key: ChatDateBucketKey;
  readonly label: string;
  readonly threads: ReadonlyArray<TThread>;
}

const MS_PER_DAY = 86_400_000;

function resolveChatThreadTimestampMs(
  thread: Pick<
    EnvironmentThreadShell,
    "createdAt" | "updatedAt" | "latestUserMessageAt" | "latestRun"
  >,
): number {
  const activity = resolveThreadActivityTimestamp(thread);
  return toSortableTimestamp(activity ?? undefined) ?? toSortableTimestamp(thread.createdAt) ?? 0;
}

interface ClassifiedChatDateBucket {
  readonly key: ChatDateBucketKey;
  readonly year: number;
  readonly month: number;
}

type LocaleWithWeekInfo = Intl.Locale & {
  readonly weekInfo?: { readonly firstDay: number };
  getWeekInfo?: () => { readonly firstDay: number };
};

/**
 * First weekday of a locale as a `Date#getDay` index (0 = Sunday, 1 = Monday, ..., 6 = Saturday).
 * Falls back to Monday (ISO 8601) when the runtime lacks week info.
 */
function resolveLocaleWeekStartsOn(locale: string | undefined): number {
  try {
    const resolved: LocaleWithWeekInfo = new Intl.Locale(
      locale ?? Intl.DateTimeFormat().resolvedOptions().locale,
    );
    const firstDay = resolved.getWeekInfo?.().firstDay ?? resolved.weekInfo?.firstDay;
    if (
      typeof firstDay === "number" &&
      Number.isInteger(firstDay) &&
      firstDay >= 1 &&
      firstDay <= 7
    ) {
      return firstDay % 7;
    }
  } catch {
    // Fall through to ISO Monday default.
  }
  return 1;
}

export function classifyChatDateBucket(
  timestampMs: number,
  now: Date,
  options?: { readonly locale?: string; readonly weekStartsOn?: number },
): ClassifiedChatDateBucket {
  const date = DateTime.toDate(DateTime.makeUnsafe(timestampMs));
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const dateUtc = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const diffDays = Math.round((todayUtc - dateUtc) / MS_PER_DAY);
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  if (diffDays <= 0) {
    return { key: "today", year, month };
  }
  if (diffDays === 1) {
    return { key: "yesterday", year, month };
  }
  const weekStartsOn = options?.weekStartsOn ?? resolveLocaleWeekStartsOn(options?.locale);
  const daysSinceWeekStart = (now.getDay() - weekStartsOn + 7) % 7;
  if (diffDays <= daysSinceWeekStart) {
    return { key: "earlier-this-week", year, month };
  }
  return {
    key: `month:${year}-${String(month).padStart(2, "0")}`,
    year,
    month,
  };
}

function formatChatDateGroupLabel(
  bucket: ClassifiedChatDateBucket,
  now: Date,
  options?: { readonly locale?: string; readonly resolve?: MFunctionType },
): string {
  const resolve = options?.resolve ?? mFallback;
  switch (bucket.key) {
    case "today":
      return resolve(msg("Today"));
    case "yesterday":
      return resolve(msg("Yesterday"));
    case "earlier-this-week":
      return resolve(msg("Earlier this week"));
    default: {
      const sameYear = bucket.year === now.getFullYear();
      const monthDate = DateTime.toDate(
        DateTime.makeUnsafe(Date.UTC(bucket.year, bucket.month - 1, 15, 12, 0, 0)),
      );
      return new Intl.DateTimeFormat(options?.locale, {
        month: "long",
        ...(sameYear ? {} : { year: "numeric" }),
        timeZone: "UTC",
      }).format(monthDate);
    }
  }
}

export function localCalendarDayKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** Local noon for a `YYYY-MM-DD` key, keeping calendar-day bucketing invariant to minute ticks. */
export function dateFromLocalCalendarDayKey(dayKey: string): Date {
  const [yearRaw, monthRaw, dayRaw] = dayKey.split("-");
  const year = Number(yearRaw);
  const month = Number(monthRaw);
  const day = Number(dayRaw);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) {
    return DateTime.toDate(DateTime.makeUnsafe(0));
  }
  const iso = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T12:00:00`;
  return DateTime.toDate(DateTime.makeUnsafe(Date.parse(iso)));
}

export function filterChatDateGroups<TThread>(
  groups: ReadonlyArray<ChatDateGroup<TThread>>,
  predicate: (thread: TThread) => boolean,
): ReadonlyArray<ChatDateGroup<TThread>> {
  const filtered: ChatDateGroup<TThread>[] = [];
  for (const group of groups) {
    const threads = group.threads.filter(predicate);
    if (threads.length > 0) {
      filtered.push({
        key: group.key,
        label: group.label,
        threads,
      });
    }
  }
  return filtered;
}

export function groupChatThreadsByDate<
  TThread extends Pick<
    EnvironmentThreadShell,
    "id" | "environmentId" | "createdAt" | "updatedAt" | "latestUserMessageAt" | "latestRun"
  >,
>(
  threads: ReadonlyArray<TThread>,
  now: Date,
  options?: { readonly locale?: string; readonly resolve?: MFunctionType },
): ReadonlyArray<ChatDateGroup<TThread>> {
  if (threads.length === 0) return [];
  const stamped = threads.map((thread) => ({
    thread,
    timestampMs: resolveChatThreadTimestampMs(thread),
  }));
  stamped.sort(
    (left, right) =>
      right.timestampMs - left.timestampMs ||
      left.thread.environmentId.localeCompare(right.thread.environmentId) ||
      left.thread.id.localeCompare(right.thread.id),
  );
  const weekStartsOn = resolveLocaleWeekStartsOn(options?.locale);
  const groups: Array<{
    readonly key: ChatDateBucketKey;
    readonly label: string;
    readonly threads: TThread[];
  }> = [];
  const byKey = new Map<ChatDateBucketKey, (typeof groups)[number]>();
  for (const { thread, timestampMs } of stamped) {
    const bucket = classifyChatDateBucket(timestampMs, now, { weekStartsOn });
    let group = byKey.get(bucket.key);
    if (!group) {
      group = {
        key: bucket.key,
        label: formatChatDateGroupLabel(bucket, now, options),
        threads: [],
      };
      byKey.set(bucket.key, group);
      groups.push(group);
    }
    group.threads.push(thread);
  }
  return groups;
}
