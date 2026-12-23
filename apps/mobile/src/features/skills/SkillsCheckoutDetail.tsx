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
  checkoutLockDiagnosticLabel,
} from "./skillsLibraryLabels";
import { formatSkillsError } from "./skillsReasonLabels";

const NEUTRAL_DIAGNOSTICS = new Set(["absent", "valid", "denied", "unsupported", "unknown"]);

export function SkillsCheckoutDetail(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail: Extract<SkillsDetail, { readonly kind: "checkout" }>;
}) {
  const { adapter, snapshot, detail } = props;
  const gt = useGT();
  const [error, setError] = useState<string | null>(null);
  const neutralDiagnostic = NEUTRAL_DIAGNOSTICS.has(detail.lockDiagnostic);
  const diagnosticText = checkoutLockDiagnosticLabel(detail.lockDiagnostic, gt);

  return (
    <View className="gap-3">
      <View className="gap-1">
        <Text className="text-xs font-t3-semibold text-foreground">
          {detail.checkoutKind === "registered"
            ? gt("Registered checkout")
            : gt("Worktree checkout")}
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
            {...(neutralDiagnostic ? {} : { accessibilityRole: "alert" as const })}
            className={
              neutralDiagnostic ? "text-xs text-foreground-muted" : "text-xs text-danger-foreground"
            }
          >
            {diagnosticText}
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
        <Text
          {...(neutralDiagnostic ? {} : { accessibilityRole: "alert" as const })}
          className={
            neutralDiagnostic ? "text-sm text-foreground-muted" : "text-sm text-danger-foreground"
          }
        >
          {diagnosticText}
        </Text>
      )}
      <View className="flex-row flex-wrap gap-2">
        {detail.lockAction ? (
          <SkillsActionButton
            capability={detail.lockAction.capability}
            tone="primary"
            label={
              detail.lockAction.kind === "generate" ? gt("Generate lock") : gt("Regenerate lock")
            }
            onPress={async () => {
              setError(null);
              const res = await adapter.writeLock();
              if (!res.ok) setError(formatSkillsError(res.error, gt));
            }}
          />
        ) : null}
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
