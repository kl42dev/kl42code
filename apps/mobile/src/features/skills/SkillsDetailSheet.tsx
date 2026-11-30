import type {
  SkillsDetail,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Alert, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { useHardwareBack } from "../../lib/backHandler";
import { SkillsCheckoutDetail } from "./SkillsCheckoutDetail";
import { SkillsConnectDetail } from "./SkillsConnectDetail";
import { SkillsConnectPackageTools } from "./SkillsConnectPackageTools";
import { SkillsInstructionsDetail } from "./SkillsInstructionsDetail";
import { SkillsInventoryDetail } from "./SkillsInventoryDetail";
import { SkillsLocalDetail } from "./SkillsLocalDetail";
import { SkillsLocalPackageTools } from "./SkillsLocalPackageTools";
import { SkillsPinsDetail } from "./SkillsPinsDetail";
import { SkillsPublishReviewDetail, SkillsPullReviewDetail } from "./SkillsReviewDetail";
import type { SkillsDetailLeaveGuard, SkillsMutationReceipt } from "./skillsDetailTypes";
import { formatSkillsError, pinScopeLabel, type GtFn } from "./skillsLabels";

function detailTitle(detail: SkillsDetail, gt: GtFn): string {
  switch (detail.kind) {
    case "loading":
      return gt("Loading");
    case "error":
      return gt("Unavailable");
    case "inventory":
      return detail.row.name;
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

function detailIdentityKey(detail: SkillsDetail | null, packageTools: boolean): string | null {
  if (detail === null) return packageTools ? "package-tools" : null;
  switch (detail.kind) {
    case "inventory":
      return `inventory:${detail.row.id}:${detail.binding?.revision ?? ""}`;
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
      return `package:${detail.target.kind}:${detail.target.kind === "connect" ? `${detail.target.source.scope}:${detail.target.packageId ?? ""}` : (detail.target.ref?.revisionId ?? "")}`;
    case "pull":
    case "publish":
      return `${detail.kind}:${detail.review.reviewId}`;
    default:
      return detail.kind;
  }
}

export function SkillsDetailSheet(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly onOpenLabs?: (() => void) | undefined;
  readonly onReceipt: (receipt: SkillsMutationReceipt) => void;
  readonly onRetryError?: (() => void) | undefined;
}) {
  const { adapter, snapshot, onOpenLabs, onReceipt, onRetryError } = props;
  const detail = snapshot.detail;
  const open = detail !== null || snapshot.packageTools;
  const gt = useGT();
  const insets = useSafeAreaInsets();

  const rawKey = detailIdentityKey(detail, snapshot.packageTools);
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

  const hasUnderlyingPackageTools =
    snapshot.packageTools && detail !== null && detail.kind !== "package";
  const effectiveGuard: SkillsDetailLeaveGuard | null =
    childGuard ??
    (hasUnderlyingPackageTools
      ? { kind: "step-back", onStepBack: () => adapter.closeDetail() }
      : null);

  const currentKeyRef = useRef<string | null>(instanceKey);
  const confirmPendingRef = useRef(false);
  const handlingTickRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks latest detail identity for async Alert discard callbacks
  useEffect(() => {
    currentKeyRef.current = instanceKey;
    confirmPendingRef.current = false;
  }, [instanceKey]);

  const close = () =>
    detail === null || detail.kind === "package"
      ? adapter.closePackageTools()
      : adapter.closeDetail();

  const requestClose = () => {
    if (handlingTickRef.current || confirmPendingRef.current) return;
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
      confirmPendingRef.current = true;
      Alert.alert(
        effectiveGuard.title,
        effectiveGuard.message,
        [
          {
            text: gt("Keep editing"),
            style: "cancel",
            onPress: () => {
              confirmPendingRef.current = false;
            },
          },
          {
            text: gt("Discard"),
            style: "destructive",
            onPress: () => {
              confirmPendingRef.current = false;
              if (currentKeyRef.current === askedIdentity) onDiscard();
            },
          },
        ],
        {
          cancelable: true,
          onDismiss: () => {
            confirmPendingRef.current = false;
          },
        },
      );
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
  const showLocalTools =
    detail === null
      ? snapshot.tab !== "connect"
      : detail.kind === "package" && detail.target.kind === "local";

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
        {detail === null || detail.kind === "package" ? (
          showLocalTools ? (
            <SkillsLocalPackageTools
              adapter={adapter}
              snapshot={snapshot}
              detail={detail?.kind === "package" ? detail : undefined}
            />
          ) : (
            <SkillsConnectPackageTools
              adapter={adapter}
              snapshot={snapshot}
              detail={detail?.kind === "package" ? detail : undefined}
            />
          )
        ) : detail.kind === "loading" ? (
          <View className="items-center gap-3 py-8">
            <AppActivityIndicator />
            <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
              {gt("Loading details…")}
            </Text>
          </View>
        ) : detail.kind === "error" ? (
          <View className="gap-3">
            <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
              {formatSkillsError(detail.reason, gt)}
            </Text>
            <View className="flex-row flex-wrap gap-2">
              {onRetryError ? (
                <Button
                  size="compact"
                  tone="secondary"
                  disabled={snapshot.busy}
                  label={gt("Retry")}
                  onPress={onRetryError}
                />
              ) : null}
              <Button size="compact" tone="secondary" label={gt("Close")} onPress={close} />
            </View>
          </View>
        ) : detail.kind === "inventory" ? (
          <SkillsInventoryDetail
            key={instanceKey}
            adapter={adapter}
            snapshot={snapshot}
            detail={detail}
            identity={instanceKey}
            onLeaveGuardChange={setChildGuard}
            onReceipt={onReceipt}
            onCloseAfterDiscard={close}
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
