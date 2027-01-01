import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { EnvironmentShellStatus } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentThreadStatus } from "@t3tools/client-runtime/state/threads";
import type { SidebarMode } from "@t3tools/contracts";
import * as Option from "effect/Option";

export function threadRouteIsHydrating(input: {
  readonly isLoadingConnections: boolean;
  readonly environmentRegistered: boolean;
  readonly localCacheRead: boolean;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly shellStatus: EnvironmentShellStatus;
  readonly shellHasError: boolean;
  readonly detailStatus: EnvironmentThreadStatus;
  readonly detailHasError: boolean;
}): boolean {
  if (input.detailStatus === "deleted" || input.shellHasError || input.detailHasError) {
    return false;
  }
  if (input.isLoadingConnections) {
    return true;
  }
  if (!input.environmentRegistered) {
    return false;
  }
  if (!input.localCacheRead) {
    return true;
  }
  // Only a first attempt is worth waiting out; a reconnecting environment has already failed.
  if (
    input.connectionState === "available" ||
    input.connectionState === "offline" ||
    input.connectionState === "reconnecting" ||
    input.connectionState === "error"
  ) {
    return false;
  }
  return (
    input.connectionState === "connecting" ||
    input.shellStatus === "synchronizing" ||
    (input.connectionState === "connected" && input.shellStatus === "empty") ||
    input.detailStatus === "synchronizing" ||
    (input.connectionState === "connected" && input.detailStatus === "empty")
  );
}

/**
 * Replacing the route with a draft can't be undone, so a thread that may still arrive keeps its
 * route: a reconnecting environment often delivers it moments later, and Reconnect starts a
 * fresh connecting attempt.
 */
export function threadRouteOpensDraft(input: {
  readonly connectionState: EnvironmentConnectionPhase;
  readonly detailStatus: EnvironmentThreadStatus;
}): boolean {
  if (input.detailStatus === "deleted") {
    return true;
  }
  return input.connectionState !== "reconnecting" && input.connectionState !== "connecting";
}

/**
 * A chat that went away leaves the user in the Chat list. A Code thread's route becomes a new task
 * in a real project of its environment, never in the hidden scratch project. It asks for the project
 * when the thread list does not cover that environment.
 */
export function unavailableThreadReplacement<
  Project extends { readonly environmentId: string },
>(input: {
  readonly mode: SidebarMode;
  readonly environmentId: string;
  readonly teamScope: {
    readonly settled: boolean;
    readonly includes: (environmentId: Project["environmentId"]) => boolean;
  };
  readonly projects: ReadonlyArray<Project>;
  readonly isScratch: (project: Project) => boolean;
}): { readonly kind: "home" } | { readonly kind: "draft"; readonly project: Project | undefined } {
  if (input.mode === "chat") return { kind: "home" };
  return {
    kind: "draft",
    project: input.projects.find(
      (project) =>
        project.environmentId === input.environmentId &&
        input.teamScope.settled &&
        input.teamScope.includes(project.environmentId) &&
        !input.isScratch(project),
    ),
  };
}

/**
 * A thread keeps its sync error until the new connection resubscribes, so the first renders after
 * a reconnect still show the old connection's error. Only an error the live connection reported
 * counts.
 */
export function threadDetailErrorIsCurrent<E>(input: {
  readonly connectionState: EnvironmentConnectionPhase;
  readonly error: Option.Option<E>;
  readonly errorBeforeConnected: Option.Option<E>;
}): boolean {
  return (
    Option.isSome(input.error) &&
    !(input.connectionState === "connected" && input.error === input.errorBeforeConnected)
  );
}
