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
import { formatConnectSpaceLabel } from "./skillsLibraryLabels";
import { formatSkillsError } from "./skillsReasonLabels";

function ReviewFilePaths(props: { readonly files: readonly { readonly path: string }[] }) {
  if (props.files.length === 0) return null;
  return (
    <View className="gap-1 rounded-xl border border-border bg-card p-3">
      {props.files.map((file) => (
        <Text key={file.path} selectable className="font-mono text-xs text-foreground-muted">
          {file.path}
        </Text>
      ))}
    </View>
  );
}

export function SkillsPullReviewDetail(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail: Extract<SkillsDetail, { readonly kind: "pull" }>;
  readonly onCancel: () => void;
}) {
  const { adapter, snapshot, detail, onCancel } = props;
  const gt = useGT();
  const [error, setError] = useState<string | null>(null);
  const { review } = detail;

  return (
    <View className="gap-3">
      <View className="gap-1">
        <Text className="text-sm font-t3-semibold text-foreground">
          {review.summary.name ?? review.summary.packageId}
          {review.summary.version ? ` · ${review.summary.version}` : ""}
        </Text>
        <Text selectable className="text-xs text-foreground-muted">
          {review.summary.packageId} · {review.summary.revisionId}
        </Text>
        <Text selectable className="text-xs text-foreground-muted">
          {gt("Space: {space} · Destination: {destination}", {
            space: formatConnectSpaceLabel(detail.spaceLabel, gt),
            destination: detail.destinationLabel,
          })}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {gt("{files} files · {bytes} B", {
            files: String(review.files.length),
            bytes: String(review.totalBytes),
          })}
        </Text>
      </View>
      <Text className="text-xs text-foreground-muted">
        {gt(
          "Confirming verifies relay access and imports this exact revision into the destination environment's Local Library.",
        )}
      </Text>
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <ReviewFilePaths files={review.files} />
      <View className="flex-row flex-wrap gap-2">
        <SkillsActionButton
          capability={snapshot.controls.confirmRelayReview}
          tone="primary"
          label={gt("Confirm pull")}
          onPress={async () => {
            setError(null);
            const res = await adapter.confirmRelayReview();
            if (!res.ok) setError(formatSkillsError(res.error, gt));
          }}
        />
        <SkillsActionButton
          capability={snapshot.controls.closeDetail}
          tone="text"
          label={gt("Dismiss")}
          onPress={onCancel}
        />
      </View>
    </View>
  );
}

export function SkillsPublishReviewDetail(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail: Extract<SkillsDetail, { readonly kind: "publish" }>;
  readonly onCancel: () => void;
}) {
  const { adapter, snapshot, detail, onCancel } = props;
  const gt = useGT();
  const [error, setError] = useState<string | null>(null);
  const { review } = detail;
  const spaceLabel = formatConnectSpaceLabel(detail.spaceLabel, gt);

  return (
    <View className="gap-3">
      <View className="gap-1">
        <Text selectable className="text-sm font-t3-semibold text-foreground">
          {review.packageId}
        </Text>
        <Text selectable className="text-xs text-foreground-muted">
          {review.revisionId}
        </Text>
        <Text selectable className="text-xs text-foreground-muted">
          {gt("Source: {source} · Space: {space}", {
            source: detail.sourceEnvironmentLabel,
            space: spaceLabel,
          })}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {gt("{files} files · {bytes} B", {
            files: String(review.files.length),
            bytes: String(review.totalBytes),
          })}
        </Text>
      </View>
      <Text className="text-xs text-foreground-muted">
        {gt("Review files before publishing this exact revision to Connect.")}
      </Text>
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <ReviewFilePaths files={review.files} />
      <View className="flex-row flex-wrap gap-2">
        <SkillsActionButton
          capability={snapshot.controls.confirmRelayReview}
          tone="primary"
          label={gt("Confirm publish")}
          onPress={async () => {
            setError(null);
            const res = await adapter.confirmRelayReview();
            if (!res.ok) setError(formatSkillsError(res.error, gt));
          }}
        />
        <SkillsActionButton
          capability={snapshot.controls.closeDetail}
          tone="text"
          label={gt("Dismiss")}
          onPress={onCancel}
        />
      </View>
    </View>
  );
}
