import type { EnvironmentId } from "@t3tools/contracts";
import type { SkillsResolvedLaunch } from "../skillsManager.ts";
import type { Authorization } from "./skillsAuthority.ts";
import type { SkillsOwner, SkillsRowView } from "./skillsManager.ts";
import type { SkillsDetail } from "./skillsManagerTypes.ts";

export type Detail<K> = Extract<SkillsDetail, { kind: K }>;

type StaleCause = "source" | "identity" | "conflict";
type PanelState =
  | { readonly kind: "current" | "checking" }
  | { readonly kind: "stale"; readonly cause: StaleCause };

export type ActionPanel = {
  owners: readonly SkillsOwner[];
  readonly launch: SkillsResolvedLaunch;
  state: PanelState;
  controller: AbortController;
  verifying?: AbortController;
  detail: SkillsDetail;
  row: SkillsRowView | undefined;
  consumed?: true;
  destination?: {
    readonly id: EnvironmentId;
    readonly command: "importRevision" | "previewExport";
    readonly socket: Authorization["socket"];
  };
  stop?: () => void;
};

type PanelEvent =
  | { readonly kind: "suspend" | "resume" | "invalidate" }
  | { readonly kind: "result"; readonly state: PanelState }
  | { readonly kind: "conflict" | "recovered" };

export function transitionSkillsPanel(panel: ActionPanel, event: PanelEvent) {
  switch (event.kind) {
    case "suspend":
    case "invalidate": {
      if (
        event.kind === "invalidate" &&
        (panel.state.kind !== "stale" || panel.state.cause === "source")
      )
        panel.state = { kind: "checking" };
      const previous = panel.controller;
      panel.controller = new AbortController();
      delete panel.verifying;
      previous.abort();
      break;
    }
    case "resume":
      if (panel.state.kind === "current") panel.state = { kind: "checking" };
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
  }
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
