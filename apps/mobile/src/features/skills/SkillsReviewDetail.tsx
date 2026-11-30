import type {
  SkillsDetail,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { formatSkillsError } from "./skillsLabels";
import { connectSpaceLabel } from "./skillsLibraryLabels";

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
  const canConfirm = snapshot.permissions.confirmPull && !snapshot.busy;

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
          {gt("Destination: {destination}", { destination: detail.destination })}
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
        <Button
          size="compact"
          tone="primary"
          disabled={!canConfirm}
          accessibilityHint={
            !snapshot.permissions.confirmPull
              ? gt("Destination environment cannot import this revision.")
              : snapshot.busy
                ? gt("Busy confirming action.")
                : undefined
          }
          label={gt("Confirm pull")}
          onPress={async () => {
            setError(null);
            const res = await adapter.confirmRelayReview();
            if (!res.ok) setError(formatSkillsError(res.error, gt));
          }}
        />
        <Button size="compact" tone="text" label={gt("Dismiss")} onPress={onCancel} />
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
  const canConfirm = snapshot.permissions.confirmPublish && !review.tooLarge && !snapshot.busy;
  const spaceLabel = connectSpaceLabel(review.destination.scope, snapshot.teams, gt);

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
            source: review.environmentId,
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
      {review.tooLarge ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {gt("This revision is too large to publish to Connect.")}
        </Text>
      ) : (
        <Text className="text-xs text-foreground-muted">
          {gt("Review files before publishing this exact revision to Connect.")}
        </Text>
      )}
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <ReviewFilePaths files={review.files} />
      <View className="flex-row flex-wrap gap-2">
        <Button
          size="compact"
          tone="primary"
          disabled={!canConfirm}
          accessibilityHint={
            review.tooLarge
              ? gt("Revision exceeds Connect registry size limits.")
              : !snapshot.permissions.confirmPublish
                ? gt("This connection cannot export and publish this revision.")
                : undefined
          }
          label={gt("Confirm publish")}
          onPress={async () => {
            setError(null);
            const res = await adapter.confirmRelayReview();
            if (!res.ok) setError(formatSkillsError(res.error, gt));
          }}
        />
        <Button size="compact" tone="text" label={gt("Dismiss")} onPress={onCancel} />
      </View>
    </View>
  );
}
