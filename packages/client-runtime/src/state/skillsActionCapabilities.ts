import type { ProviderDriverKind } from "@t3tools/contracts";
import type { Detail } from "./skillsActionPanel.ts";
import { checkoutInput, type SkillsAuthority } from "./skillsAuthority.ts";
import type { SkillsRowRef, SkillsView } from "./skillsManager.ts";
import {
  skillCapability,
  type PinScope,
  type SkillsConnectActions,
  type SkillsDetail,
  type SkillsManagerAdapter,
  type SkillsPackageTarget,
  type SkillsUnavailable,
} from "./skillsManagerTypes.ts";
import type { SkillsSources } from "./skillsSources.ts";
import { checkoutLockAction } from "./libraryCheckout.ts";

export function skillActionCapabilities({
  read,
  auth,
  sources,
  blocked,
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
  surfaceReason: () => SkillsUnavailable | null;
  openingReason: () => SkillsUnavailable | null;
  toolsTarget: () => SkillsPackageTarget | null;
  detail: () => SkillsDetail | null;
  live: (ref: SkillsConnectActions["ref"]) => unknown;
  actionRow: (ref: SkillsRowRef) => ReturnType<SkillsSources["row"]>;
}) {
  const localToolsReason = (): SkillsUnavailable | null =>
    surfaceReason() ?? (auth.packageAvailable() ? null : "denied");
  const connectToolsReason = (
    source?: NonNullable<Extract<SkillsPackageTarget, { kind: "connect" }>["source"]>,
  ): SkillsUnavailable | null =>
    surfaceReason() ?? (source ? sources.scopeReason(source) : sources.connectReason());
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
        ? "unavailable"
        : registered
          ? auth.checkoutPinReason(checkoutInput(read().launch, true))
          : null);
  const fileEditReason = (p: SkillsDetail | null, kind: "save" | "delete") =>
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
  function lockReason(p: SkillsDetail | null): SkillsUnavailable | null {
    if (blocked()) return blocked();
    if (p?.kind !== "checkout") return "needs-detail";
    if (
      toolsTarget()?.kind !== "local" ||
      !p.registered ||
      !checkoutLockAction(p.pin) ||
      p.pin?.lockGeneration == null ||
      !p.pin.selectionDigest
    )
      return "read-only";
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
    blocked() ?? sources.scopeReason(ref.source) ?? (live(ref) ? null : "stale");
  const removeReason = (ref: SkillsConnectActions["ref"]) => {
    const role = sources.exact(ref.source)?.role;
    return relayReason(ref) ?? (role === "owner" || role === "admin" ? null : "denied");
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
  const remoteAffordance = () => {
    let destinations: ReturnType<typeof auth.pullDestinations> | undefined;
    return (ref: SkillsConnectActions["ref"]): SkillsConnectActions => {
      const reason = relayReason(ref);
      return {
        ref,
        open: skillCapability(surfaceReason()),
        tools: skillCapability(connectToolsReason(ref.source)),
        continueHead: skillCapability(sources.moreReason(ref.source.scope, ref)),
        remove: skillCapability(removeReason(ref)),
        pull: (destinations ??= auth.pullDestinations()).map(
          ({ environmentId, label, reason: grant }) => ({
            environmentId,
            label,
            capability: skillCapability(reason ?? grant),
          }),
        ),
      };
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
  const confirmReason = (p: SkillsDetail | null): SkillsUnavailable | null =>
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
