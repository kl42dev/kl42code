import type { ActionPanel, Detail, PanelDetail } from "./skillsActionPanel.ts";
import { checkoutInput, type SkillsAuthority } from "./skillsAuthority.ts";
import type { SkillsView } from "./skillsManager.ts";
import type { SkillsSources } from "./skillsSources.ts";
import type { createSkillsFileActions } from "./skillsFileActions.ts";
import type { createSkillsPinEdits } from "./skillsPinEdits.ts";
import { reuseUnchanged } from "./serverConfigProjection.ts";

type Result =
  | { readonly kind: "checking" }
  | { readonly kind: "revoked" }
  | { readonly kind: "stale"; readonly cause: "source" | "identity" }
  | { readonly kind: "current"; readonly detail?: PanelDetail; readonly row?: ActionPanel["row"] };

const identityChanged = { kind: "stale", cause: "identity" } as const;
const sourceFailed = { kind: "stale", cause: "source" } as const;
const checking = { kind: "checking" } as const;
const current = (detail?: PanelDetail, row?: ActionPanel["row"]): Result => ({
  kind: "current",
  ...(detail && { detail }),
  ...(row && { row }),
});

function verifyInventoryDetail(detail: Detail<"inventory">, latest: Detail<"inventory">): Result {
  const { fileOpenEvidence: previousRead } = detail;
  const { fileOpenEvidence: currentRead } = latest;
  if (
    detail.status !== latest.status ||
    detail.content !== latest.content ||
    detail.truncated !== latest.truncated ||
    (previousRead && currentRead && previousRead.fileId !== currentRead.fileId) ||
    reuseUnchanged(detail.binding, latest.binding) !== detail.binding
  )
    return identityChanged;
  return current(
    {
      ...latest,
      ...(!latest.fileOpenEvidence &&
        detail.displayPath && {
          displayPath: detail.displayPath,
          copyIdentity: { ...latest.copyIdentity, path: detail.displayPath },
        }),
    },
    latest.createdCopyRef ? undefined : latest.row,
  );
}

export function revalidateSkillsDetail(
  panel: ActionPanel,
  read: () => SkillsView,
  auth: SkillsAuthority,
  sources: SkillsSources,
  files: ReturnType<typeof createSkillsFileActions>,
  pins: ReturnType<typeof createSkillsPinEdits>,
): Result | Promise<Result> {
  const { detail, owners, controller, destination } = panel;
  const launch = read().launch;
  if (panel.consumed) return identityChanged;
  if (detail.kind === "inventory" && detail.createdCopyRef) {
    const { waiting, restricted, authorization } = auth.value();
    if (waiting) return checking;
    if (restricted || authorization?.session.teamHost) return { kind: "revoked" };
    if (files.createdCopyReadReason(detail.createdCopyRef)) return sourceFailed;
    return files
      .readCreatedInventory(detail.createdCopyRef, controller.signal)
      .then((latest) => verifyInventoryDetail(detail, latest));
  }
  if (owners.some((id) => id === "inventory" || id === "local")) {
    if (!launch.inventoryTarget) return sourceFailed;
    const { authorization, restricted } = auth.value();
    if (restricted || authorization?.session.teamHost) return { kind: "revoked" };
    if (authorization) {
      switch (detail.kind) {
        case "pins":
          if (detail.scope === "driver" && !auth.allows("getProjectHarnessPins"))
            return { kind: "revoked" };
          break;
        case "instructions":
          if (!auth.allows("readThreadInstructions")) return { kind: "revoked" };
          break;
        case "checkout":
          if (
            detail.pin &&
            !auth.allows("inspectCheckout", checkoutInput(launch, detail.registered))
          )
            return { kind: "revoked" };
          break;
        case "local":
          if (!auth.allows("readRevision")) return { kind: "revoked" };
          break;
        case "package":
          if (detail.target.kind === "local" && !auth.packageAvailable())
            return { kind: "revoked" };
          break;
      }
    }
  }
  if (destination) {
    const value = auth.value(destination.id);
    if (value.waiting) return checking;
    if (
      value.authorization?.socket !== destination.socket ||
      !auth.allows(destination.command, undefined, destination.id)
    )
      return { kind: "revoked" };
  }
  const health = sources.health(owners);
  if (health === "checking") return checking;
  if (health === "stale") return sourceFailed;
  const row = panel.row && sources.rebound(panel.row);
  if (panel.row && !row) return sources.paging(owners) ? checking : identityChanged;
  if (
    row?.view.ref.kind === "inventory" &&
    (detail.kind === "inventory" || detail.kind === "loading")
  ) {
    return files.readInventory(row, controller.signal).then((latest) => {
      if (detail.kind === "loading") return current(latest, latest.row);
      return verifyInventoryDetail(detail, latest);
    });
  }
  switch (detail.kind) {
    case "loading":
      return identityChanged;
    case "inventory":
      return identityChanged;
    case "error":
      return row && detail.operation?.kind === "row"
        ? current({ ...detail, operation: { kind: "row", ref: row.view.ref } }, row.view)
        : current();
    case "connect": {
      if (!row) return identityChanged;
      const action =
        detail.action &&
        row.view.chips.find((chip) => chip.ref.source === detail.action?.source)?.ref;
      if (detail.action && (!action || !sources.exact(action.source))) return sourceFailed;
      return current(
        {
          ...detail,
          row: row.view,
          action: action ?? null,
          ...(row.package && { spaceLabel: row.package.spaceLabel }),
        },
        row.view,
      );
    }
    case "local":
      return row?.view.ref.kind === "local"
        ? current({ ...detail, ref: row.view.ref }, row.view)
        : identityChanged;
    case "package":
      if (
        detail.target.kind === "connect" &&
        detail.target.source &&
        !sources.exact(detail.target.source)
      )
        return sourceFailed;
      if (detail.target.kind === "local" && row?.view.ref.kind === "local")
        return current({ ...detail, target: { kind: "local", ref: row.view.ref } }, row.view);
      return current();
    case "pins":
      return detail.scope === "driver" && detail.driver
        ? pins
            .readDriver(launch.project?.projectId, detail.driver, controller.signal)
            .then((value) => current(value))
        : current();
    case "checkout": {
      const input = checkoutInput(launch, detail.registered);
      const pinUnavailableReason = auth.checkoutPinReason(input);
      return input && !pinUnavailableReason
        ? auth
            .call("inspectCheckout", input, controller.signal)
            .then((pin) =>
              current({ ...detail, pin, pinUnavailableReason } satisfies Detail<"checkout">),
            )
        : current({ ...detail, pinUnavailableReason });
    }
    case "pull":
      return sources.exact(detail.review.ref.source) ? current() : sourceFailed;
    case "publish":
      return sources.exact(detail.review.destination) ? current() : sourceFailed;
    default:
      return current();
  }
}
