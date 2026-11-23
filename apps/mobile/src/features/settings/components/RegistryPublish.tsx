import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import type { LibraryRevisionSummary } from "@t3tools/contracts/library";
import { supportsLibraryPortable } from "@t3tools/client-runtime/state/libraryWorkflow";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { useConnectRegistryWorkflow } from "../../../state/connectRegistry";
import { library } from "../../../state/library";
import { serverEnvironment } from "../../../state/server";
import {
  ConnectRegistryStatus,
  RegistrySpacePicker,
  RevisionFileList,
  useRegistrySpaceLabel,
  useRevisionPublisherText,
} from "./ConnectRegistryParts";

const PUBLISH_LISTS = { packages: false, projects: false };

export function RegistryPublish(props: {
  readonly environmentId: EnvironmentId;
  readonly revision: LibraryRevisionSummary;
  readonly connected: boolean;
}) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const allowed = useAtomValue(library.exportRevision.permissionAtom(props.environmentId));
  const portable = supportsLibraryPortable(config);
  const [workflow, state] = useConnectRegistryWorkflow({
    include: PUBLISH_LISTS,
    enabled: portable,
  });
  const { scopeVersion } = state;
  const spaceLabel = useRegistrySpaceLabel();
  const publisherText = useRevisionPublisherText();
  const space = spaceLabel(state);
  if (!portable) return null;
  const ready = state.availability.status === "ready";
  const review = state.publish;
  const limits =
    state.availability.status === "ready" ? state.availability.capabilities.limits : null;
  return (
    <View className="gap-3 border-t border-border-subtle pt-3">
      <Text className="text-sm font-t3-semibold text-foreground">
        {gt("Publish to {space}", { space })}
      </Text>
      <ConnectRegistryStatus
        state={state}
        capabilitiesOnly
        onRefresh={() => void workflow.refresh(scopeVersion, PUBLISH_LISTS)}
      />
      <RegistrySpacePicker
        state={state}
        onSelect={(space) => void workflow.selectSpace(scopeVersion, space, PUBLISH_LISTS)}
        onRetryTeams={() => void workflow.retryTeams(scopeVersion)}
      />
      {ready ? (
        <Button
          tone="secondary"
          disabled={!allowed || !props.connected || state.busy}
          onPress={() =>
            void workflow.previewPublish(scopeVersion, {
              environmentId: props.environmentId,
              packageId: props.revision.packageId,
              revisionId: props.revision.revisionId,
            })
          }
          label={gt("Review publish")}
        />
      ) : null}
      {ready && !allowed ? (
        <Text className="text-xs text-foreground-muted">
          {gt("This connection cannot export revisions (filesystem.read required).")}
        </Text>
      ) : null}
      {review ? (
        <View className="gap-3">
          <Text selectable className="text-xs text-foreground-muted">
            {review.view.summary.packageId} · {review.view.summary.version ?? ""} ·{" "}
            {review.view.summary.revisionId}
          </Text>
          <Text className="text-xs text-foreground-muted">
            {gt("Files")}: {review.view.files.length} · {review.totalBytes} B
          </Text>
          <RevisionFileList files={review.view.files} />
          {review.tooLarge && limits ? (
            <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
              {gt(
                "Too large for the registry. The limit is {bytes} B and {files} files per revision.",
                {
                  bytes: String(limits.revisionDecodedBytes),
                  files: String(limits.revisionFiles),
                },
              )}
            </Text>
          ) : (
            <Text className="text-xs text-foreground-muted">
              {gt(
                "Publishing uploads exactly these files to {space}. Review their contents for accidental secrets.",
                { space },
              )}
            </Text>
          )}
          <Button
            tone="secondary"
            disabled={review.tooLarge || !ready || !allowed || !props.connected || state.busy}
            onPress={() => void workflow.confirmPublish(scopeVersion, review)}
            label={gt("Publish to {space}", { space })}
          />
          <Button
            tone="secondary"
            disabled={state.busy}
            onPress={() => workflow.cancelPublish(scopeVersion)}
            label={gt("Cancel publish")}
          />
        </View>
      ) : null}
      {state.published ? (
        <Text selectable className="text-xs text-foreground-muted">
          {state.published.created
            ? gt("Published to {space}", { space })
            : gt("Already in {space}", { space })}{" "}
          · {publisherText(state.published.summary.publisher)} ·{" "}
          {state.published.summary.revisionId}
        </Text>
      ) : null}
    </View>
  );
}
