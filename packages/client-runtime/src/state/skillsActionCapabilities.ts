import type { ProviderDriverKind } from "@t3tools/contracts";
import type { Detail, PanelDetail } from "./skillsActionPanel.ts";
import { checkoutInput, type SkillsAuthority } from "./skillsAuthority.ts";
import type { SkillsRowRef, SkillsView } from "./skillsManager.ts";
import {
  skillCapability,
  type PinScope,
  type SkillsConnectActions,
  type SkillsManagerAdapter,
  type SkillsPackageTarget,
  type SkillsUnavailable,
} from "./skillsManagerTypes.ts";
import type { SkillsSources } from "./skillsSources.ts";
import { reuseProjectedArray } from "./skillsSourceRows.ts";
import { checkoutLockAction } from "./libraryCheckout.ts";

export function skillActionCapabilities({
  read,
  auth,
  sources,
  blocked,
  taskBlocked,
  surfaceReason,
  openingReason,
  toolsTarget,
  detail,
  live,
  actionRow,
}: {
  read: () => SkillsView;
  auth: SkillsAuthority;
  sources: SkillsSources;
  blocked: () => SkillsUnavailable | null;
  taskBlocked: () => SkillsUnavailable | null;
  surfaceReason: () => SkillsUnavailable | null;
  openingReason: () => SkillsUnavailable | null;
  toolsTarget: () => SkillsPackageTarget | null;
  detail: () => PanelDetail | null;
  live: (ref: SkillsConnectActions["ref"]) => unknown;
  actionRow: (ref: SkillsRowRef) => ReturnType<SkillsSources["row"]>;
}) {
  const localToolsReason = (): SkillsUnavailable | null =>
    surfaceReason() ?? (auth.packageAvailable() ? null : "denied");
  const connectToolsReason = (
    source?: NonNullable<Extract<SkillsPackageTarget, { kind: "connect" }>["source"]>,
  ): SkillsUnavailable | null =>
    surfaceReason() ?? (source ? sources.scopeReason(source) : sources.connectReason());
  function packageToolsReason(target: SkillsPackageTarget): SkillsUnavailable | null {
    if (target.kind === "local") return blocked() ?? localToolsReason();
    const reason = connectToolsReason();
    if (reason || !target.scope) return reason ?? blocked();
    const directory = sources.connectLaunchReason(target.scope);
    if (directory) return directory;
    if (!target.source) return "connect-loading";
    const scope = sources.scopeReason(target.source);
    const space = sources.space(target.scope);
    return scope === "unavailable" &&
      space?.ref === target.source &&
      (space.status === "idle" || space.status === "loading")
      ? "connect-loading"
      : (scope ?? blocked());
  }
  const pinsReason = (scope: PinScope, driver?: ProviderDriverKind): SkillsUnavailable | null => {
    const { launch } = read();
    return (
      openingReason() ??
      (scope === "thread" && !launch.thread
        ? "needs-thread"
        : (scope === "project" || scope === "driver") && !launch.project
          ? "needs-project"
          : !launch.inventoryTarget
            ? "unavailable"
            : scope === "driver" && (!driver || !auth.allows("getProjectHarnessPins"))
              ? "denied"
              : null)
    );
  };
  const instructionsReason = () =>
    openingReason() ??
    (!read().launch.thread
      ? "needs-thread"
      : auth.allows("readThreadInstructions")
        ? null
        : "denied");
  const checkoutReason = (registered: boolean) =>
    openingReason() ??
    (!read().launch.project
      ? "needs-project"
      : registered && toolsTarget()?.kind !== "local"
        ? "not-applicable"
        : registered
          ? auth.checkoutPinReason(checkoutInput(read().launch, true))
          : null);
  const fileEditReason = (p: PanelDetail | null, kind: "save" | "delete") =>
    blocked() ??
    (p?.kind !== "inventory"
      ? "needs-detail"
      : p.saveError
        ? "stale"
        : !(kind === "save" ? p.binding?.canEdit : p.binding?.canDelete)
          ? "read-only"
          : auth.allows(kind === "save" ? "writeActivePromptSkill" : "deleteActivePromptSkill")
            ? null
            : "denied");
  function lockReason(p: PanelDetail | null): SkillsUnavailable | null {
    if (blocked()) return blocked();
    if (p?.kind !== "checkout") return "needs-detail";
    if (!p.registered) return "read-only";
    if (toolsTarget()?.kind !== "local") return "not-applicable";
    if (p.pinUnavailableReason) return p.pinUnavailableReason;
    if (p.pin?.status === "valid") return "lock-current";
    if (p.pin?.lockGeneration == null || !p.pin.selectionDigest) return "lock-needs-inspection";
    if (!checkoutLockAction(p.pin)) return "lock-unwritable";
    return auth.allows("writeCheckoutLock") ? null : "denied";
  }
  const historyReason = (first = false): SkillsUnavailable | null => {
    const p = detail();
    return (
      blocked() ??
      (p?.kind !== "package" ||
      p.target.kind !== "connect" ||
      !p.target.packageId ||
      !p.target.source
        ? "needs-detail"
        : (sources.scopeReason(p.target.source) ??
          (!first && !p.nextCursor && !p.error ? "no-more" : null)))
    );
  };
  const relayReason = (ref: SkillsConnectActions["ref"]) =>
    taskBlocked() ?? sources.scopeReason(ref.source) ?? (live(ref) ? null : "stale");
  const removeReason = (ref: SkillsConnectActions["ref"], reason = relayReason(ref)) => {
    const role = sources.exact(ref.source)?.role;
    return reason ?? (role === "owner" || role === "admin" ? null : "denied");
  };
  const publishReason = (
    ref: NonNullable<Parameters<SkillsManagerAdapter["previewPublish"]>[0]>,
    destination: Parameters<SkillsManagerAdapter["previewPublish"]>[1],
  ) =>
    blocked() ??
    sources.scopeReason(destination) ??
    (!actionRow(ref)
      ? "stale"
      : auth.allows("previewExport", undefined, ref.environmentId)
        ? null
        : "denied");
  const remoteAffordance = (insideDetail = false) => {
    const detailReason = insideDetail ? blocked() : null;
    let destinations: ReturnType<typeof auth.pullDestinations> | undefined;
    return (
      ref: SkillsConnectActions["ref"],
      previous?: SkillsConnectActions,
    ): SkillsConnectActions => {
      const reason = detailReason ?? relayReason(ref);
      const open = skillCapability(detailReason ?? openingReason());
      const tools = skillCapability(detailReason ?? connectToolsReason(ref.source));
      const continueHead = skillCapability(
        detailReason ?? sources.moreReason(ref.source.scope, ref),
      );
      const remove = skillCapability(removeReason(ref, reason));
      const pull = reuseProjectedArray(
        (destinations ??= auth.pullDestinations()),
        previous?.pull,
        ({ environmentId, label, reason: grant }, prior) => {
          const capability = skillCapability(reason ?? grant);
          return prior?.environmentId === environmentId &&
            prior.label === label &&
            prior.capability === capability
            ? prior
            : { environmentId, label, capability };
        },
      );
      return previous?.ref === ref &&
        previous.open === open &&
        previous.tools === tools &&
        previous.continueHead === continueHead &&
        previous.remove === remove &&
        previous.pull === pull
        ? previous
        : { ref, open, tools, continueHead, remove, pull };
    };
  };
  function confirmable(p: Detail<"pull" | "publish">) {
    return p.kind === "pull"
      ? Boolean(
          sources.exact(p.review.ref.source) &&
          auth.allows("importRevision", undefined, p.destination),
        )
      : !p.review.tooLarge &&
          Boolean(
            sources.exact(p.review.destination) &&
            auth.allows("exportRevision", undefined, p.review.environmentId),
          );
  }
  const confirmReason = (p: PanelDetail | null): SkillsUnavailable | null =>
    blocked() ??
    (p?.kind !== "pull" && p?.kind !== "publish"
      ? "no-review"
      : p.kind === "publish" && p.review.tooLarge
        ? "too-large"
        : (sources.scopeReason(p.kind === "pull" ? p.review.ref.source : p.review.destination) ??
          (confirmable(p) ? null : "denied")));

  return {
    localToolsReason,
    connectToolsReason,
    packageToolsReason,
    pinsReason,
    instructionsReason,
    checkoutReason,
    fileEditReason,
    lockReason,
    historyReason,
    removeReason,
    publishReason,
    remoteAffordance,
    confirmReason,
  };
}
