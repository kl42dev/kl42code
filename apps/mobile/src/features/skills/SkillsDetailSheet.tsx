import type {
  SkillsDetail,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
  SkillsPackageTarget,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Sheet } from "../../components/ui/Sheet";
import { useHardwareBack } from "../../lib/backHandler";
import { SkillsCheckoutDetail } from "./SkillsCheckoutDetail";
import { SkillsConnectDetail } from "./SkillsConnectDetail";
import { SkillsConnectPackageTools } from "./SkillsConnectPackageTools";
import { SkillsActionButton } from "./SkillsControlPrimitives";
import { SkillsInstructionsDetail } from "./SkillsInstructionsDetail";
import { SkillsInventoryDetail } from "./SkillsInventoryDetail";
import { SkillsLocalDetail } from "./SkillsLocalDetail";
import { SkillsLocalPackageTools } from "./SkillsLocalPackageTools";
import { SkillsPinsDetail } from "./SkillsPinsDetail";
import { SkillsPublishReviewDetail, SkillsPullReviewDetail } from "./SkillsReviewDetail";
import type { SkillsDetailLeaveGuard } from "./skillsDetailTypes";
import type { SkillsDraftStore } from "./skillsDrafts";
import { confirmSkillsDiscard, useDetailDraftGuard } from "./skillsLeaveGuard";
import {
  detailOperationLabel,
  detailStatusBannerText,
  pinScopeLabel,
  type GtFn,
} from "./skillsLabels";
import { formatSkillsError } from "./skillsReasonLabels";

function detailTitle(detail: SkillsDetail, gt: GtFn): string {
  switch (detail.kind) {
    case "loading":
      return gt("Loading");
    case "error":
      return gt("Unavailable");
    case "inventory":
      return detail.copyIdentity.name;
    case "pins":
      return pinScopeLabel(detail.scope, detail.driver, gt);
    case "connect":
      return detail.row.name;
    case "instructions":
      return gt("T3 instructions");
    case "local":
      return detail.revision.summary.name ?? detail.ref.packageId;
    case "checkout":
      return detail.registered ? gt("Registered checkout") : gt("Checkout pin");
    case "package":
      return gt("Package tools");
    case "pull":
      return gt("Review pull");
    case "publish":
      return gt("Review publish");
  }
}

function toolsParentKey(
  toolsTarget: SkillsPackageTarget | null,
  snapshot: SkillsManagerSnapshot,
): string | null {
  if (!toolsTarget) return null;
  if (toolsTarget.kind === "local") {
    return `tools:local:${snapshot.target.environmentId}:${snapshot.target.project?.projectId ?? "env"}`;
  }
  return `tools:connect:${toolsTarget.scope ?? "account"}:${toolsTarget.packageId ?? ""}`;
}

function detailIdentityKey(
  detail: SkillsDetail | null,
  toolsTarget: SkillsPackageTarget | null,
  snapshot: SkillsManagerSnapshot,
): string | null {
  if (detail === null) return toolsParentKey(toolsTarget, snapshot);
  switch (detail.kind) {
    case "inventory":
      return `inventory:${detail.copyIdentity.copyId}`;
    case "pins":
      return `pins:${detail.scope}:${detail.driver ?? ""}`;
    case "connect":
      return `connect:${detail.row.id}:${detail.action?.source.scope ?? "pick"}`;
    case "instructions":
      return `instructions:${detail.value.source}`;
    case "local":
      return `local:${detail.ref.packageId}:${detail.ref.revisionId}`;
    case "checkout":
      return `checkout:${detail.registered ? "reg" : "wt"}:${detail.path}`;
    case "package":
      return toolsParentKey(detail.target, snapshot);
    case "pull":
    case "publish":
      return `${detail.kind}:${detail.review.reviewId}`;
    default:
      return detail.kind;
  }
}

export function SkillsDetailSheet(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly drafts: SkillsDraftStore;
  readonly snapshot: SkillsManagerSnapshot;
  readonly onOpenLabs?: (() => void) | undefined;
}) {
  const { adapter, drafts, snapshot, onOpenLabs } = props;
  const draftState = useSyncExternalStore(drafts.subscribe, drafts.getSnapshot, drafts.getSnapshot);
  const detail = snapshot.detail;
  const resolvedToolsTarget = detail?.kind === "package" ? detail.target : snapshot.toolsTarget;
  const open = detail !== null || resolvedToolsTarget !== null;
  const gt = useGT();
  const insets = useSafeAreaInsets();

  const rawKey = detailIdentityKey(detail, resolvedToolsTarget, snapshot);
  const [slot, setSlot] = useState<{ readonly key: string | null; readonly seq: number }>({
    key: rawKey,
    seq: 0,
  });
  const activeSlot = slot.key === rawKey ? slot : { key: rawKey, seq: slot.seq + 1 };
  if (activeSlot !== slot) setSlot(activeSlot);
  const instanceKey = rawKey === null ? null : `${rawKey}#${activeSlot.seq}`;

  const [guardEntry, setGuardEntry] = useState<{
    readonly instanceKey: string;
    readonly guard: SkillsDetailLeaveGuard;
  } | null>(null);
  const childGuard =
    guardEntry !== null && guardEntry.instanceKey === instanceKey ? guardEntry.guard : null;

  const close = () =>
    detail === null || detail.kind === "package"
      ? adapter.closePackageTools()
      : adapter.closeDetail();

  const draftGuard = useDetailDraftGuard({
    detail,
    draftState,
    drafts,
    snapshot,
    instanceKey,
    close,
  });

  const showingNestedOverTools =
    resolvedToolsTarget !== null && detail !== null && detail.kind !== "package";
  const effectiveGuard: SkillsDetailLeaveGuard | null =
    draftGuard ??
    childGuard ??
    (showingNestedOverTools
      ? { kind: "step-back", onStepBack: () => adapter.closeDetail() }
      : null);

  const currentKeyRef = useRef<string | null>(instanceKey);
  const handlingTickRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks latest detail identity for async Alert discard callbacks
  useEffect(() => {
    currentKeyRef.current = instanceKey;
  }, [instanceKey]);

  const requestClose = () => {
    if (handlingTickRef.current) return;
    if (effectiveGuard?.kind === "in-flight") return;
    if (effectiveGuard?.kind === "step-back") {
      handlingTickRef.current = true;
      queueMicrotask(() => {
        handlingTickRef.current = false;
      });
      effectiveGuard.onStepBack();
      return;
    }
    if (effectiveGuard?.kind === "dirty") {
      const askedIdentity = effectiveGuard.identity;
      const onDiscard = effectiveGuard.onDiscard;
      confirmSkillsDiscard(drafts, {
        title: effectiveGuard.title,
        message: effectiveGuard.message,
        keepLabel: gt("Keep editing"),
        discardLabel: gt("Discard"),
        onDiscard: () => {
          if (currentKeyRef.current === askedIdentity) onDiscard();
        },
      });
      return;
    }
    handlingTickRef.current = true;
    queueMicrotask(() => {
      handlingTickRef.current = false;
    });
    close();
  };

  useHardwareBack(open, () => {
    requestClose();
    return true;
  });

  if (!open || instanceKey === null) return null;

  const setChildGuard = (guard: SkillsDetailLeaveGuard | null) => {
    if (currentKeyRef.current !== instanceKey) return;
    setGuardEntry((prev) =>
      guard === null ? (prev?.instanceKey === instanceKey ? null : prev) : { instanceKey, guard },
    );
  };
  const activeToolsKey = toolsParentKey(resolvedToolsTarget, snapshot);
  const showLocalTools = resolvedToolsTarget?.kind === "local";
  const nonInventoryStatusBanner =
    detail && detail.kind !== "inventory"
      ? detailStatusBannerText(snapshot.detailStatus, undefined, gt)
      : null;

  return (
    <Sheet
      title={detail ? detailTitle(detail, gt) : gt("Package tools")}
      dismissDisabled={effectiveGuard?.kind === "in-flight"}
      onRequestClose={
        effectiveGuard && effectiveGuard.kind !== "in-flight" ? requestClose : undefined
      }
      onClose={close}
    >
      <ScrollView
        automaticallyAdjustKeyboardInsets
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerClassName="gap-3.5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) + 20 }}
      >
        {snapshot.suspended ? (
          <View className="rounded-xl border border-border bg-card px-3 py-2">
            <Text className="text-xs text-foreground-muted">
              {gt("Paused while this screen is in the background.")}
            </Text>
          </View>
        ) : null}
        {nonInventoryStatusBanner ? (
          <View className="rounded-xl border border-border bg-card px-3 py-2">
            <Text accessibilityRole="alert" className="text-xs text-warning-foreground">
              {nonInventoryStatusBanner}
            </Text>
          </View>
        ) : null}
        {resolvedToolsTarget && activeToolsKey ? (
          <View
            key={activeToolsKey}
            accessibilityElementsHidden={showingNestedOverTools}
            importantForAccessibility={showingNestedOverTools ? "no-hide-descendants" : "auto"}
            style={showingNestedOverTools ? { display: "none" } : undefined}
          >
            {showLocalTools ? (
              <SkillsLocalPackageTools
                adapter={adapter}
                snapshot={snapshot}
                detail={detail?.kind === "package" ? detail : undefined}
                active={!showingNestedOverTools}
              />
            ) : (
              <SkillsConnectPackageTools
                adapter={adapter}
                snapshot={snapshot}
                detail={detail?.kind === "package" ? detail : undefined}
                active={!showingNestedOverTools}
              />
            )}
          </View>
        ) : null}
        {detail === null || detail.kind === "package" ? null : detail.kind === "loading" ? (
          <View className="items-center gap-3 py-8">
            <AppActivityIndicator />
            <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
              {gt("Loading details…")}
            </Text>
          </View>
        ) : detail.kind === "error" ? (
          <View className="gap-3">
            <Text className="text-xs font-t3-medium text-foreground-muted">
              {detailOperationLabel(detail.operation, gt)}
            </Text>
            <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
              {formatSkillsError(detail.reason, gt)}
            </Text>
            <View className="flex-row flex-wrap gap-2">
              <SkillsActionButton
                capability={snapshot.controls.retryDetail}
                label={gt("Retry")}
                onPress={() => void adapter.retryDetail()}
              />
              <SkillsActionButton
                capability={snapshot.controls.closeDetail}
                label={gt("Close")}
                onPress={close}
              />
            </View>
          </View>
        ) : detail.kind === "inventory" ? (
          <SkillsInventoryDetail
            key={instanceKey}
            adapter={adapter}
            drafts={drafts}
            snapshot={snapshot}
            detail={detail}
          />
        ) : detail.kind === "pins" ? (
          <SkillsPinsDetail
            key={instanceKey}
            adapter={adapter}
            drafts={drafts}
            snapshot={snapshot}
            detail={detail}
            onOpenLabs={onOpenLabs}
          />
        ) : detail.kind === "connect" ? (
          <SkillsConnectDetail
            key={instanceKey}
            adapter={adapter}
            snapshot={snapshot}
            detail={detail}
          />
        ) : detail.kind === "instructions" ? (
          <SkillsInstructionsDetail
            key={instanceKey}
            adapter={adapter}
            snapshot={snapshot}
            detail={detail}
            onLeaveGuardChange={setChildGuard}
          />
        ) : detail.kind === "local" ? (
          <SkillsLocalDetail
            key={instanceKey}
            adapter={adapter}
            snapshot={snapshot}
            detail={detail}
          />
        ) : detail.kind === "checkout" ? (
          <SkillsCheckoutDetail
            key={instanceKey}
            adapter={adapter}
            snapshot={snapshot}
            detail={detail}
          />
        ) : detail.kind === "pull" ? (
          <SkillsPullReviewDetail
            key={instanceKey}
            adapter={adapter}
            snapshot={snapshot}
            detail={detail}
            onCancel={close}
          />
        ) : (
          <SkillsPublishReviewDetail
            key={instanceKey}
            adapter={adapter}
            snapshot={snapshot}
            detail={detail}
            onCancel={close}
          />
        )}
      </ScrollView>
    </Sheet>
  );
}
