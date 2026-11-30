import { checkoutLockAction } from "@t3tools/client-runtime/state/libraryCheckout";
import type {
  SkillsDetail,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SkillsActionButton } from "./SkillsControlPrimitives";
import {
  blockedMcpReasonLabel,
  checkoutAppliesLabel,
  checkoutStatusLabel,
} from "./skillsLibraryLabels";
import { checkoutPinUnavailableLabel, formatSkillsError } from "./skillsReasonLabels";

export function SkillsCheckoutDetail(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail: Extract<SkillsDetail, { readonly kind: "checkout" }>;
}) {
  const { adapter, snapshot, detail } = props;
  const gt = useGT();
  const [error, setError] = useState<string | null>(null);
  const action = checkoutLockAction(detail.pin);

  return (
    <View className="gap-3">
      <View className="gap-1">
        <Text className="text-xs font-t3-semibold text-foreground">
          {detail.registered ? gt("Registered checkout") : gt("Active checkout (read-only)")}
        </Text>
        <Text selectable className="text-xs text-foreground-muted">
          {detail.path}
        </Text>
      </View>
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      {detail.pin ? (
        <View className="gap-1.5 rounded-xl border border-border bg-card p-3">
          <Text className="text-sm font-t3-medium text-foreground">
            {checkoutAppliesLabel(detail.pin.applies, gt)}
          </Text>
          <Text
            {...(detail.pin.status === "valid" || detail.pin.status === "absent"
              ? {}
              : { accessibilityRole: "alert" as const })}
            className={
              detail.pin.status === "valid" || detail.pin.status === "absent"
                ? "text-xs text-foreground-muted"
                : "text-xs text-danger-foreground"
            }
          >
            {checkoutStatusLabel(detail.pin, gt)}
          </Text>
          {(detail.pin.blockedMcp ?? []).map((blocked) => (
            <Text
              key={`${blocked.packageId}:${blocked.revisionId}:${blocked.componentId}`}
              accessibilityRole="alert"
              selectable
              className="text-xs text-danger-foreground"
            >
              {gt("Blocked MCP")} · {blocked.packageId}/{blocked.componentId} ·{" "}
              {blockedMcpReasonLabel(blocked.reason, gt)}
            </Text>
          ))}
          {detail.pin.selectionDigest ? (
            <Text selectable className="text-xs text-foreground-muted">
              {detail.pin.selectionDigest}
            </Text>
          ) : null}
        </View>
      ) : (
        <Text className="text-sm text-foreground-muted">
          {detail.pinUnavailableReason
            ? checkoutPinUnavailableLabel(detail.pinUnavailableReason, gt)
            : gt("Checkout lock status is unknown.")}
        </Text>
      )}
      <View className="flex-row flex-wrap gap-2">
        <SkillsActionButton
          capability={snapshot.controls.writeLock}
          tone="primary"
          label={action === "regenerate" ? gt("Regenerate lock") : gt("Generate lock")}
          onPress={async () => {
            setError(null);
            const res = await adapter.writeLock();
            if (!res.ok) setError(formatSkillsError(res.error, gt));
          }}
        />
        {!detail.registered ? (
          <SkillsActionButton
            capability={snapshot.controls.openLocalTools}
            label={gt("Open Package tools")}
            onPress={() => adapter.openLocalTools()}
          />
        ) : null}
      </View>
    </View>
  );
}
