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
import { ConnectRegistryStatus, RevisionFileList } from "./ConnectRegistryParts";

export function RegistryPublish(props: {
  readonly environmentId: EnvironmentId;
  readonly revision: LibraryRevisionSummary;
  readonly connected: boolean;
}) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const allowed = useAtomValue(library.exportRevision.permissionAtom(props.environmentId));
  const [workflow, state] = useConnectRegistryWorkflow();
  if (!supportsLibraryPortable(config)) return null;
  const ready = state.availability.status === "ready";
  const review = state.publish;
  const limits =
    state.availability.status === "ready" ? state.availability.capabilities.limits : null;
  return (
    <View className="gap-3 border-t border-border-subtle pt-3">
      <Text className="text-sm font-t3-semibold text-foreground">
        {gt("Publish to Connect registry")}
      </Text>
      <ConnectRegistryStatus
        state={state}
        onRefresh={() => void workflow.refresh({ packages: false, projects: false })}
      />
      {ready ? (
        <Button
          tone="secondary"
          disabled={!allowed || !props.connected || state.busy}
          onPress={() =>
            void workflow.previewPublish({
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
            {gt("Files")}: {review.view.files.length} ·{" "}
            {review.view.files.reduce((sum, file) => sum + file.size, 0)} B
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
                "Publishing uploads exactly these files to your T3 Connect account. Credential-like file names are rejected; review file contents for accidental secrets.",
              )}
            </Text>
          )}
          <Button
            tone="secondary"
            disabled={review.tooLarge || !allowed || !props.connected || state.busy}
            onPress={() => void workflow.confirmPublish()}
            label={gt("Publish reviewed revision")}
          />
          <Button
            tone="secondary"
            disabled={state.busy}
            onPress={workflow.cancelPublish}
            label={gt("Cancel publish")}
          />
        </View>
      ) : null}
      {state.published ? (
        <Text selectable className="text-xs text-foreground-muted">
          {state.published.created
            ? gt("Published to the registry")
            : gt("Already in the registry")}{" "}
          · {state.published.summary.revisionId}
        </Text>
      ) : null}
    </View>
  );
}
