import type {
  SkillsConnectToolsLaunch,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useAccessibilityAnnouncement } from "../../components/ui/useAccessibilityAnnouncement";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { SkillsActionButton } from "./SkillsControlPrimitives";
import { formatConnectSpaceLabel } from "./skillsLibraryLabels";
import { unavailableReasonLabel, type GtFn } from "./skillsReasonLabels";
import { fileReceiptMessage } from "./skillsReceiptLabels";

function connectLaunchBannerText(launch: SkillsConnectToolsLaunch, gt: GtFn): string {
  const space = formatConnectSpaceLabel(launch.spaceLabel, gt);
  if (launch.kind === "pending") {
    switch (launch.reason) {
      case "signed-out":
        return gt("Sign in to Connect to open {space}.", { space });
      case "checking":
        return gt("Checking access to {space}…", { space });
      case "unavailable":
        return gt("Could not load Team spaces to open {space}.", { space });
    }
  }
  return gt("Could not open {space}: {reason}", {
    space,
    reason: unavailableReasonLabel(launch.reason, gt),
  });
}

export function SkillsConnectLaunchBanner(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
}) {
  const { adapter, snapshot } = props;
  const gt = useGT();
  const launch = snapshot.connectToolsLaunch;
  if (!launch) return null;
  const isError = launch.kind === "rejected";
  const isWarning = launch.kind === "pending" && launch.reason === "unavailable";

  return (
    <View className="flex-row flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5">
      <Text
        accessibilityRole={isError || isWarning ? "alert" : undefined}
        accessibilityLiveRegion="polite"
        className={
          isError
            ? "min-w-0 flex-1 text-xs text-danger-foreground"
            : isWarning
              ? "min-w-0 flex-1 text-xs text-warning-foreground"
              : "min-w-0 flex-1 text-xs text-foreground"
        }
      >
        {connectLaunchBannerText(launch, gt)}
      </Text>
      <SkillsActionButton
        capability={snapshot.controls.closePackageTools}
        tone="text"
        label={gt("Dismiss")}
        onPress={() => adapter.closePackageTools()}
      />
    </View>
  );
}

export function SkillsFileReceiptBanner(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
}) {
  const { adapter, snapshot } = props;
  const gt = useGT();
  const receipt = snapshot.fileReceipt;
  const receiptBanner = receipt ? fileReceiptMessage(receipt, gt) : null;
  if (!receiptBanner) return null;
  const discoveredCopy =
    receipt?.kind === "created" && receipt.createdCopy.kind === "discovered"
      ? receipt.createdCopy
      : null;

  return (
    <View className="flex-row flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5">
      <Text
        accessibilityRole={receiptBanner.tone === "info" ? undefined : "alert"}
        accessibilityLiveRegion="polite"
        className={
          receiptBanner.tone === "error"
            ? "min-w-0 flex-1 text-xs text-danger-foreground"
            : receiptBanner.tone === "warning"
              ? "min-w-0 flex-1 text-xs text-warning-foreground"
              : "min-w-0 flex-1 text-xs text-foreground"
        }
      >
        {receiptBanner.text}
      </Text>
      <View className="flex-row flex-wrap items-center gap-2">
        {discoveredCopy ? (
          <SkillsActionButton
            capability={discoveredCopy.open}
            tone="secondary"
            label={gt("Open")}
            onPress={() => void adapter.openCreatedSkill(discoveredCopy.ref)}
          />
        ) : null}
        <SkillsActionButton
          capability={snapshot.controls.dismissFileReceipt}
          tone="text"
          label={gt("Dismiss")}
          onPress={() => adapter.dismissFileReceipt()}
        />
      </View>
    </View>
  );
}

/** In-sheet confirmation for leaving a dirty File or Create draft (Ruling 8). */
export function SkillsDiscardConfirmBanner(props: {
  readonly title: string;
  readonly message: string;
  readonly onKeepEditing: () => void;
  readonly onDiscard: () => void;
}) {
  const gt = useGT();
  const topOverlap = useBarOverlap();
  useAccessibilityAnnouncement(`${props.title} ${props.message}`);
  return (
    <View
      accessibilityRole="alert"
      accessibilityLiveRegion="assertive"
      className="mx-5 mb-3 gap-2 rounded-xl border border-border bg-card p-3"
      style={{ marginTop: topOverlap + 12 }}
    >
      <Text className="text-sm font-t3-semibold text-warning-foreground">{props.title}</Text>
      <Text className="text-xs text-foreground-muted">{props.message}</Text>
      <View className="flex-row flex-wrap gap-2">
        <Button
          size="compact"
          tone="secondary"
          label={gt("Keep editing")}
          onPress={props.onKeepEditing}
        />
        <Button size="compact" tone="danger" label={gt("Discard")} onPress={props.onDiscard} />
      </View>
    </View>
  );
}
