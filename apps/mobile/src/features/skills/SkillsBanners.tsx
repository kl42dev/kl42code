import type {
  SkillsConnectToolsLaunch,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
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
