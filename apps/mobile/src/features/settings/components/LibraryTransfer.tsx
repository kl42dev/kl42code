import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import type { LibraryRevisionSummary } from "@t3tools/contracts/library";
import {
  createLibraryTransferWorkflow,
  supportsLibraryPortable,
} from "@t3tools/client-runtime/state/libraryWorkflow";
import { useContext, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { useGT } from "gt-react-native";
import { library } from "../../../state/library";
import { useLinkedEnvironments } from "../../../state/peerLinks";
import { serverEnvironment } from "../../../state/server";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";

export function LibraryTransfer(props: {
  readonly environmentId: EnvironmentId;
  readonly revision: LibraryRevisionSummary;
  readonly connected: boolean;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const allowed = useAtomValue(library.transfer.permissionAtom(props.environmentId));
  const links = useLinkedEnvironments(supportsLibraryPortable(config) ? props.environmentId : null);
  const [workflow] = useState(() =>
    createLibraryTransferWorkflow({
      commands: library,
      registry,
      environmentId: props.environmentId,
      available: () =>
        supportsLibraryPortable(
          registry.get(serverEnvironment.configValueAtom(props.environmentId)),
        ),
    }),
  );
  const state = useSyncExternalStore(workflow.subscribe, workflow.getSnapshot);
  if (!supportsLibraryPortable(config)) return null;
  const disabled = !allowed || !props.connected || state.busy;
  return (
    <View className="gap-3 border-t border-border-subtle pt-3">
      <Text className="text-sm font-t3-semibold text-foreground">
        {gt("Transfer exact revision")}
      </Text>
      {[...links].map(([destinationEnvironmentId, label]) => (
        <Button
          key={destinationEnvironmentId}
          tone="secondary"
          disabled={disabled}
          onPress={() =>
            void workflow.preview({
              packageId: props.revision.packageId,
              revisionId: props.revision.revisionId,
              destinationEnvironmentId,
            })
          }
          label={gt("Review transfer to {environment}", { environment: label })}
        />
      ))}
      {links.size === 0 ? (
        <Text className="text-xs text-foreground-muted">
          {gt("Link a destination in Connections before transferring.")}
        </Text>
      ) : null}
      {state.review ? (
        <View className="gap-3">
          <Text selectable className="text-xs text-foreground-muted">
            {state.review.destination.destinationEnvironmentId} ·{" "}
            {state.review.source.summary.packageId} · {state.review.source.summary.revisionId}
          </Text>
          <Text className="text-xs text-foreground-muted">
            {gt(
              "Review every file before sending. Credential-like file names are rejected; review file contents for accidental secrets. Transfer only adds this revision to the destination Library.",
            )}
          </Text>
          <Text selectable className="text-xs text-foreground-muted">
            {gt("Destination revisions")}: {state.review.destination.revisions.join(", ") || "∅"}
          </Text>
          <Text selectable className="text-xs text-foreground-muted">
            {state.review.source.files
              .map(
                (file) =>
                  `${file.path} · ${file.size} B · ${file.executable ? "x" : "-"} · ${file.sha256}`,
              )
              .join("\n")}
          </Text>
          <Button
            tone="secondary"
            disabled={disabled}
            onPress={() => void workflow.confirm()}
            label={gt("Send reviewed revision")}
          />
          <Button
            tone="secondary"
            disabled={state.busy}
            onPress={workflow.cancel}
            label={gt("Cancel transfer")}
          />
        </View>
      ) : null}
      {state.error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {gt(
            "Transfer failed. Check permissions, connection and server support, then review again.",
          )}
        </Text>
      ) : null}
      {state.result ? (
        <Text selectable className="text-xs text-foreground-muted">
          {gt("Revision available in destination Library")} · {state.result.summary.revisionId}
        </Text>
      ) : null}
    </View>
  );
}
