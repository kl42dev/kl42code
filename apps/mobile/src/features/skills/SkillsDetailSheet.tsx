import type {
  SkillsDetail,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Sheet } from "../../components/ui/Sheet";
import { useHardwareBack } from "../../lib/backHandler";
import { SkillsDiscardConfirmBanner } from "./SkillsBanners";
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
import {
  detailIdentityKey,
  toolsParentKey,
  type SkillsDetailLeaveGuard,
  type SkillsDraftTargetChange,
  type SkillsLatchedLaunch,
} from "./skillsDetailTypes";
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
      return detail.checkoutKind === "registered" ? gt("Registered checkout") : gt("Checkout pin");
    case "package":
      return gt("Package tools");
    case "pull":
      return gt("Review pull");
    case "publish":
      return gt("Review publish");
  }
}

export function SkillsDetailSheet(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly activeLaunch?: SkillsLatchedLaunch | undefined;
  readonly onOpenLabs?: (() => void) | undefined;
  readonly onDraftTargetChange?: SkillsDraftTargetChange | undefined;
}) {
  const { adapter, snapshot, activeLaunch, onOpenLabs, onDraftTargetChange } = props;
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

  const showingNestedOverTools =
    resolvedToolsTarget !== null && detail !== null && detail.kind !== "package";
  const effectiveGuard: SkillsDetailLeaveGuard | null =
    childGuard ??
    (showingNestedOverTools
      ? { kind: "step-back", onStepBack: () => adapter.closeDetail() }
      : null);

  const [leavePrompt, setLeavePrompt] = useState<{
    readonly instanceKey: string;
    readonly mode: "close-sheet" | "cancel-edit";
  } | null>(null);

  const currentKeyRef = useRef<string | null>(instanceKey);
  const handlingTickRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks latest detail identity for child leave guards
  useEffect(() => {
    currentKeyRef.current = instanceKey;
  }, [instanceKey]);

  const setChildGuard = useCallback((guard: SkillsDetailLeaveGuard | null) => {
    const key = currentKeyRef.current;
    if (!key) return;
    setGuardEntry((prev) =>
      guard === null ? (prev?.instanceKey === key ? null : prev) : { instanceKey: key, guard },
    );
  }, []);

  const requestCancelEdit = useCallback(() => {
    const key = currentKeyRef.current;
    if (!key) return;
    setLeavePrompt((prev) =>
      prev !== null && prev.instanceKey === key ? prev : { instanceKey: key, mode: "cancel-edit" },
    );
  }, []);

  const requestClose = () => {
    if (effectiveGuard?.kind === "dirty") {
      if (instanceKey !== null) setLeavePrompt({ instanceKey, mode: "close-sheet" });
      return;
    }
    if (handlingTickRef.current) return;
    handlingTickRef.current = true;
    queueMicrotask(() => {
      handlingTickRef.current = false;
    });
    if (effectiveGuard?.kind === "step-back") {
      effectiveGuard.onStepBack();
      return;
    }
    close();
  };

  useHardwareBack(open, () => {
    requestClose();
    return true;
  });

  if (!open || instanceKey === null) return null;

  const activeToolsKey = toolsParentKey(resolvedToolsTarget, snapshot);
  const showLocalTools = resolvedToolsTarget?.kind === "local";
  const nonInventoryStatusBanner =
    detail && detail.kind !== "inventory"
      ? detailStatusBannerText(snapshot.detailStatus, undefined, gt)
      : null;
  const dirtyGuard =
    effectiveGuard !== null && effectiveGuard.kind === "dirty" ? effectiveGuard : null;
  const activeLeaveMode =
    leavePrompt !== null && leavePrompt.instanceKey === instanceKey && dirtyGuard !== null
      ? leavePrompt.mode
      : null;

  return (
    <Sheet
      title={detail ? detailTitle(detail, gt) : gt("Package tools")}
      onRequestClose={effectiveGuard ? requestClose : undefined}
      onClose={close}
    >
      {activeLeaveMode !== null && dirtyGuard !== null ? (
        <SkillsDiscardConfirmBanner
          title={dirtyGuard.title}
          message={dirtyGuard.message}
          onKeepEditing={() => {
            setLeavePrompt(null);
            dirtyGuard.onKeepEditing();
          }}
          onDiscard={() => {
            setLeavePrompt(null);
            if (activeLeaveMode === "cancel-edit") dirtyGuard.onDiscardEdit();
            else dirtyGuard.onDiscardAndClose();
          }}
        />
      ) : null}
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
        {detail === null || detail.kind === "package" ? (
          resolvedToolsTarget && activeToolsKey ? (
            showLocalTools ? (
              <SkillsLocalPackageTools
                key={activeToolsKey}
                adapter={adapter}
                snapshot={snapshot}
                detail={detail?.kind === "package" ? detail : undefined}
              />
            ) : (
              <SkillsConnectPackageTools
                key={activeToolsKey}
                adapter={adapter}
                snapshot={snapshot}
                detail={detail?.kind === "package" ? detail : undefined}
              />
            )
          ) : null
        ) : detail.kind === "loading" ? (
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
            snapshot={snapshot}
            detail={detail}
            activeLaunch={activeLaunch}
            onLeaveGuardChange={setChildGuard}
            onRequestCancelEdit={requestCancelEdit}
            onDraftTargetChange={onDraftTargetChange}
          />
        ) : detail.kind === "pins" ? (
          <SkillsPinsDetail
            key={instanceKey}
            adapter={adapter}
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
