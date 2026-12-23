import type { EnvironmentId } from "@t3tools/contracts";
import type { SkillsResolvedLaunch } from "../skillsManager.ts";
import type { Authorization } from "./skillsAuthority.ts";
import type { SkillsOwner, SkillsRowView } from "./skillsManager.ts";
import type { SkillsDetail } from "./skillsManagerTypes.ts";
import type { SkillsFileOpenEvidence } from "./skillsFileActions.ts";

export type PanelDetail =
  | Exclude<SkillsDetail, { kind: "inventory" | "package" | "checkout" | "pull" | "publish" }>
  | (Omit<Extract<SkillsDetail, { kind: "inventory" }>, "openFile"> & {
      readonly fileOpenEvidence?: SkillsFileOpenEvidence;
    })
  | Omit<Extract<SkillsDetail, { kind: "package" }>, "tools">
  | Omit<Extract<SkillsDetail, { kind: "checkout" }>, "lockAction" | "lockDiagnostic">
  | Omit<Extract<SkillsDetail, { kind: "pull" }>, "spaceLabel">
  | Omit<Extract<SkillsDetail, { kind: "publish" }>, "spaceLabel">;
export type Detail<K> = Extract<PanelDetail, { kind: K }>;

type StaleCause = "source" | "identity" | "conflict";
type PanelState =
  | { readonly kind: "current" | "checking" }
  | { readonly kind: "stale"; readonly cause: StaleCause };

type PanelLifecycle = {
  state: PanelState;
  controller: AbortController;
  verifying?: AbortController;
  consumed?: true;
  destination?: {
    readonly id: EnvironmentId;
    readonly command: "importRevision" | "previewExport";
    readonly socket: Authorization["socket"];
  };
  stop?: () => void;
};

export type ActionPanel = Readonly<PanelLifecycle> & {
  readonly owners: readonly SkillsOwner[];
  readonly launch: SkillsResolvedLaunch;
  detail: PanelDetail;
  row: SkillsRowView | undefined;
};

export function createSkillsPanel(
  owners: readonly SkillsOwner[],
  launch: SkillsResolvedLaunch,
  detail: PanelDetail,
  row: SkillsRowView | undefined,
): ActionPanel {
  return {
    owners,
    launch,
    detail,
    row,
    state: { kind: "current" },
    controller: new AbortController(),
  };
}

type PanelEvent =
  | { readonly kind: "suspend" | "resume" | "invalidate" | "close" | "restore" | "verify" }
  | { readonly kind: "result"; readonly state: PanelState }
  | { readonly kind: "conflict" | "recovered" | "consume" };

const recheck = (state: PanelState) => state.kind !== "stale" || state.cause === "source";

export function transitionSkillsPanel(panel: PanelLifecycle, event: PanelEvent) {
  switch (event.kind) {
    case "suspend":
    case "close":
    case "invalidate": {
      if (event.kind === "invalidate" && recheck(panel.state)) panel.state = { kind: "checking" };
      const previous = panel.controller;
      if (event.kind !== "close") panel.controller = new AbortController();
      delete panel.verifying;
      if (event.kind !== "invalidate") {
        panel.stop?.();
        delete panel.stop;
      }
      previous.abort();
      break;
    }
    case "restore":
    case "resume":
      if (event.kind === "restore" && panel.controller.signal.aborted)
        panel.controller = new AbortController();
      if (recheck(panel.state)) panel.state = { kind: "checking" };
      break;
    case "verify":
      panel.verifying = panel.controller;
      break;
    case "result":
      delete panel.verifying;
      panel.state = event.state;
      break;
    case "conflict":
      panel.state = { kind: "stale", cause: "conflict" };
      break;
    case "recovered":
      panel.state = { kind: "current" };
      break;
    case "consume":
      panel.consumed = true;
      break;
  }
}

export function bindSkillsDestination(
  panel: PanelLifecycle,
  destination: NonNullable<PanelLifecycle["destination"]>,
) {
  panel.destination = destination;
}

export function watchSkillsDestination(
  panel: PanelLifecycle,
  observe: (destination: NonNullable<PanelLifecycle["destination"]>) => () => void,
) {
  if (panel.stop || !panel.destination || panel.controller.signal.aborted) return;
  const controller = panel.controller;
  const stop = observe(panel.destination);
  if (panel.controller !== controller || controller.signal.aborted) stop();
  else panel.stop = stop;
}

export function sameSkillsTarget(a: SkillsResolvedLaunch, b: SkillsResolvedLaunch) {
  return (
    a.kind === b.kind &&
    a.checkout === b.checkout &&
    a.cwd === b.cwd &&
    a.instanceId === b.instanceId &&
    a.thread?.threadId === b.thread?.threadId &&
    a.project?.projectId === b.project?.projectId &&
    a.project?.workspaceRoot === b.project?.workspaceRoot
  );
}
