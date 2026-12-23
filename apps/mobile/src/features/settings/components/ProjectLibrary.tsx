import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { LibraryGithubSource } from "./LibraryGithubSource";
import { LibraryMcpAuthor } from "./LibraryMcpAuthor";
import { LibraryTransfer } from "./LibraryTransfer";
import { ProjectRegistry } from "./ProjectRegistry";
import { RegistryPublish } from "./RegistryPublish";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { LibraryBlockedMcpReason, LibraryMcpDefinitionKind } from "@t3tools/contracts/library";
import {
  createLibraryWorkflow,
  mcpDefinitionKindForComponent,
  supportsLibraryManagement,
} from "@t3tools/client-runtime/state/libraryWorkflow";
import { useGT } from "gt-react-native";
import { useContext, useState, useSyncExternalStore } from "react";
import { useHasConnectRegistryPublicConfig } from "../../cloud/wsConnect";
import { library } from "../../../state/library";
import { serverEnvironment } from "../../../state/server";
import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { View } from "react-native";

export function ProjectLibrary(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly connected: boolean;
  readonly enabled?: boolean | undefined;
}) {
  const gt = useGT();
  const hostEnabled = props.enabled !== false;
  const activeConnected = props.connected && hostEnabled;
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const supported = supportsLibraryManagement(config);
  const registryConfigured = useHasConnectRegistryPublicConfig();
  const registryAccountId = useAtomValue(managedRelaySessionAtom)?.accountId;
  const registry = useContext(RegistryContext);
  const [workflow] = useState(() =>
    createLibraryWorkflow({
      commands: library,
      registry,
      environmentId: props.environmentId,
      projectId: props.projectId,
      available: () =>
        supportsLibraryManagement(
          registry.get(serverEnvironment.configValueAtom(props.environmentId)),
        ),
    }),
  );
  const state = useSyncExternalStore(workflow.subscribe, workflow.getSnapshot);
  const [sourcePath, setSourcePath] = useState("");
  const canRead = useAtomValue(library.list.permissionAtom(props.environmentId));
  const canInspect = useAtomValue(library.inspect.permissionAtom(props.environmentId));
  const canImport = useAtomValue(library.import.permissionAtom(props.environmentId));
  const canWrite = useAtomValue(library.commitSelection.permissionAtom(props.environmentId));
  const disabled = !supported || !activeConnected || state.busy;
  const blockedMcpReasonLabel = (reason: LibraryBlockedMcpReason | undefined) => {
    switch (reason) {
      case "broker-required":
        return gt("Requires MCP broker (off in this release)");
      case "definition-missing":
        return gt("MCP definition file missing");
      case "definition-too-large":
        return gt("MCP definition exceeds 64 KiB");
      case "definition-invalid":
        return gt("MCP definition invalid");
      default:
        return gt("MCP component blocked");
    }
  };
  const mcpDefinitionKindLabel = (kind: LibraryMcpDefinitionKind) => {
    switch (kind) {
      case "legacy-stdio":
        return gt("Legacy stdio MCP");
      case "broker-http":
        return gt("Broker HTTP MCP (off in this release)");
      case "broker-stdio":
        return gt("Broker stdio MCP (off in this release)");
      case "invalid":
        return gt("Invalid MCP definition");
    }
  };
  const error = (() => {
    switch (state.error) {
      case null:
        return null;
      case "source-changed":
        return gt("Source changed. Inspect it again before importing.");
      case "selection-stale":
        return gt("Selection changed elsewhere. Preview again before saving.");
      case "conflict":
        return state.blockedMcp.length > 0
          ? gt("Remove blocked MCP components before saving.")
          : gt("Resolve selection conflicts before saving.");
      case "project-unavailable":
        return gt("Project no longer exists on this environment.");
      case "revision-unavailable":
        return gt(
          "Revision unavailable or invalid. Re-import the source if stored files are damaged.",
        );
      case "import-unsupported":
        return gt("Directory import is unavailable on this server's platform.");
      case "source-invalid":
        return gt(
          "Source rejected. Use an absolute package directory with a valid manifest and no sensitive or unsafe files.",
        );
      case "access-denied":
        return gt("This connection lacks permission for that Library operation.");
      default:
        return gt("Library request failed. Refresh and try again.");
    }
  })();
  return (
    <View className="gap-3 border-t border-border-subtle pt-3">
      <Text className="text-sm font-t3-semibold text-foreground">{gt("Local Library")}</Text>
      <Text selectable className="text-xs text-foreground-muted">
        {gt(
          "Imported packages belong to this environment. Selected revisions belong to this project and apply in checkouts whose t3.json declares no Library selection.",
        )}
      </Text>
      <Text selectable className="text-xs text-foreground-muted">
        {props.environmentId} · {props.projectId}
      </Text>
      {props.connected && config !== null && !supported ? (
        <Text selectable className="text-xs text-foreground-muted">
          {gt(
            "Library management is unavailable on this server. Update the destination server to use it.",
          )}
        </Text>
      ) : null}
      {!props.connected ? (
        <Text selectable className="text-xs text-foreground-muted">
          {gt("Environment disconnected. Reconnect before changing Library selections.")}
        </Text>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
          {state.actualGeneration === null ? "" : ` · ${state.actualGeneration}`}
        </Text>
      ) : null}
      {state.blockedMcp.map((blocked) => (
        <Text
          selectable
          accessibilityRole="alert"
          className="text-sm text-danger-foreground"
          key={`${blocked.packageId}:${blocked.revisionId}:${blocked.componentId}`}
        >
          {gt("Blocked MCP")} · {blocked.packageId}/{blocked.componentId} ·{" "}
          {blockedMcpReasonLabel(blocked.reason)}
        </Text>
      ))}
      <Button
        tone="secondary"
        disabled={disabled || !canRead}
        onPress={() => void workflow.refresh()}
        label={gt("Refresh Library and selection")}
      />
      <Text selectable className="text-xs text-foreground-muted">
        {gt(
          "Source directory on this environment (filesystem.read). Import also requires settings.write; selection changes require settings.write.",
        )}
      </Text>
      {canInspect ? (
        <View className="gap-3 border-t border-border-subtle pt-3">
          <AppTextInput
            accessibilityLabel={gt("Source directory")}
            value={sourcePath}
            onChangeText={(value) => {
              setSourcePath(value);
              workflow.discardInspection();
            }}
            editable={!state.busy && activeConnected}
            autoCapitalize="none"
            autoCorrect={false}
            className="min-h-11 rounded-xl bg-card px-3 text-base text-foreground"
          />
          <Button
            tone="secondary"
            disabled={disabled || !sourcePath.trim()}
            onPress={() => void workflow.inspect(sourcePath.trim())}
            label={gt("Inspect directory")}
          />
        </View>
      ) : props.connected && supported ? (
        <Text selectable className="text-xs text-foreground-muted">
          {gt("This connection cannot inspect server directories (filesystem.read required).")}
        </Text>
      ) : null}
      <LibraryGithubSource
        environmentId={props.environmentId}
        connected={activeConnected}
        onImported={() => void workflow.refresh()}
      />
      <LibraryMcpAuthor
        environmentId={props.environmentId}
        connected={props.connected}
        enabled={hostEnabled}
        onAuthored={() => void workflow.refresh()}
      />
      {state.inspection ? (
        <View className="gap-3 border-t border-border-subtle pt-3">
          <Text selectable className="text-xs text-foreground-muted">
            {gt("Confirm exact revision import")}
          </Text>
          <Text selectable className="text-xs text-foreground-muted">
            {state.inspection.sourcePath}
          </Text>
          <Text selectable className="text-xs text-foreground-muted">
            {state.inspection.view.summary.packageId} ·{" "}
            {state.inspection.view.summary.version ?? ""}
          </Text>
          <Text selectable className="text-xs text-foreground-muted">
            {state.inspection.view.summary.revisionId}
          </Text>
          <Text selectable className="text-xs text-foreground-muted">
            {gt("Files")}: {state.inspection.view.summary.fileCount} ·{" "}
            {state.inspection.view.summary.totalBytes} B
          </Text>
          <Text selectable className="text-xs text-foreground-muted">
            {gt("Excluded entries")}: {state.inspection.view.excluded.join(", ") || "∅"}
          </Text>
          {state.inspection.view.alreadyImported ? (
            <Text selectable className="text-xs text-foreground-muted">
              {gt(
                "This revision is already imported. Confirm again to check and repair its files.",
              )}
            </Text>
          ) : null}
          {state.inspection.view.sameVersionRevisions.length > 0 ? (
            <Text selectable className="text-xs text-foreground-muted">
              {gt(
                "This version label already has different revisions. Existing revisions are retained.",
              )}
            </Text>
          ) : null}
          <Text selectable className="text-xs text-foreground-muted">
            {state.inspection.view.files
              .map((file) => `${file.path} · ${file.size} B · ${file.sha256}`)
              .join("\n")}
          </Text>
          {state.inspection.view.components.map((component) => (
            <Text selectable className="text-xs text-foreground-muted" key={component.id}>
              {component.kind} · {component.id} · {component.closure.join(", ")} ·{" "}
              {component.digest}
            </Text>
          ))}
          <Button
            tone="secondary"
            disabled={disabled || !canImport}
            onPress={() => void workflow.confirmImport()}
            label={gt("Import confirmed revision")}
          />
          <Button
            tone="secondary"
            disabled={state.busy || !hostEnabled}
            onPress={workflow.discardInspection}
            label={gt("Cancel import")}
          />
        </View>
      ) : null}
      {state.imported ? (
        <Text selectable className="text-xs text-foreground-muted">
          {gt("Imported revision")} · {state.imported.summary.packageId} ·{" "}
          {state.imported.summary.revisionId}
          {state.imported.repairedFileCount > 0
            ? ` · ${gt("Library files repaired ({count})", { count: state.imported.repairedFileCount })}`
            : ""}
        </Text>
      ) : null}
      {state.loaded ? (
        <View className="gap-3 border-t border-border-subtle pt-3">
          <Text className="text-sm font-t3-semibold text-foreground">
            {gt("Imported revisions")}
          </Text>
          {state.packages.length === 0 ? (
            <Text selectable className="text-xs text-foreground-muted">
              {gt("No imported packages on this environment.")}
            </Text>
          ) : null}
          {state.packages.flatMap((pkg) =>
            pkg.revisions.map((revision) => (
              <View
                className="gap-3 border-t border-border-subtle pt-3"
                key={`${pkg.packageId}:${revision.revisionId}`}
              >
                <Text selectable className="text-xs text-foreground-muted">
                  {pkg.packageId} · {revision.version ?? ""} · {revision.importedAt ?? ""}
                </Text>
                <Text selectable className="text-xs text-foreground-muted">
                  {revision.revisionId}
                </Text>
                <Button
                  tone="secondary"
                  disabled={disabled || !canRead}
                  onPress={() => void workflow.readRevision(revision)}
                  accessibilityLabel={gt("Inspect imported revision {packageId} {revision}", {
                    packageId: pkg.packageId,
                    revision: revision.revisionId.slice("sha256:".length, "sha256:".length + 12),
                  })}
                  label={gt("Inspect imported revision")}
                />
              </View>
            )),
          )}
          {state.revision ? (
            <View className="gap-3 border-t border-border-subtle pt-3">
              <Text selectable className="text-xs text-foreground-muted">
                {state.revision.summary.packageId} · {state.revision.summary.version ?? ""} ·{" "}
                {state.revision.summary.revisionId}
              </Text>
              <LibraryTransfer
                key={`${props.environmentId}:${state.revision.summary.packageId}:${state.revision.summary.revisionId}`}
                environmentId={props.environmentId}
                revision={state.revision.summary}
                connected={activeConnected}
              />
              {registryConfigured ? (
                <RegistryPublish
                  key={`registry:${props.environmentId}:${state.revision.summary.revisionId}`}
                  environmentId={props.environmentId}
                  revision={state.revision.summary}
                  connected={activeConnected}
                />
              ) : null}
              <Button
                tone="secondary"
                disabled={disabled || !canWrite}
                onPress={() =>
                  workflow.add({
                    packageId: state.revision!.summary.packageId,
                    revisionId: state.revision!.summary.revisionId,
                  })
                }
                label={gt("Select whole package")}
              />
              {state.revision.components.map((component) => {
                const mcpKind = mcpDefinitionKindForComponent(state.revision, component.id);
                const mcpLabel = mcpKind ? mcpDefinitionKindLabel(mcpKind) : null;
                return (
                  <View className="gap-3 border-t border-border-subtle pt-3" key={component.id}>
                    <Text selectable className="text-xs text-foreground-muted">
                      {component.kind}
                      {mcpLabel ? ` · ${mcpLabel}` : ""} · {component.exposedName} · {component.id}{" "}
                      · {component.digest}
                    </Text>
                    <Text selectable className="text-xs text-foreground-muted">
                      {gt("Includes dependencies")}: {component.closure.join(", ")}
                    </Text>
                    {component.requiredSecrets.length > 0 ? (
                      <Text selectable className="text-xs text-foreground-muted">
                        {gt("Declared secret slots")}: {component.requiredSecrets.join(", ")}
                      </Text>
                    ) : null}
                    <Button
                      tone="secondary"
                      disabled={disabled || !canWrite}
                      accessibilityLabel={gt("Select component {name} ({componentId})", {
                        name: component.exposedName,
                        componentId: component.id,
                      })}
                      onPress={() =>
                        workflow.add({
                          packageId: state.revision!.summary.packageId,
                          revisionId: state.revision!.summary.revisionId,
                          componentIds: [component.id],
                        })
                      }
                      label={gt("Select component")}
                    />
                  </View>
                );
              })}
            </View>
          ) : null}
          <Text className="text-sm font-t3-semibold text-foreground">{gt("Selection draft")}</Text>
          <Text selectable className="text-xs text-foreground-muted">
            {gt(
              "To update or revert, remove a draft entry and select the retained revision or individual components. Review dependency changes before saving.",
            )}
          </Text>
          {state.entries.map((entry, index) => (
            <View
              className="gap-3 border-t border-border-subtle pt-3"
              key={`${entry.packageId}:${entry.revisionId}`}
            >
              <Text selectable className="text-xs text-foreground-muted">
                {entry.packageId} · {entry.revisionId} ·{" "}
                {entry.componentIds?.join(", ") ?? gt("Whole package")}
              </Text>
              <Button
                tone="secondary"
                disabled={disabled || !canWrite}
                onPress={() => workflow.remove(index)}
                accessibilityLabel={gt("Remove from draft ({packageId} {revision})", {
                  packageId: entry.packageId,
                  revision: entry.revisionId.slice("sha256:".length, "sha256:".length + 12),
                })}
                label={gt("Remove from draft")}
              />
            </View>
          ))}
          <Button
            tone="secondary"
            disabled={disabled || !canWrite}
            onPress={workflow.clear}
            label={gt("Clear selection draft")}
          />
          {state.previousEntries ? (
            <Button
              tone="secondary"
              disabled={disabled || !canWrite}
              onPress={workflow.revert}
              label={gt("Restore previous selection draft")}
            />
          ) : null}
          <Button
            tone="secondary"
            disabled={disabled || !canRead}
            onPress={() => void workflow.preview()}
            label={gt("Preview selection changes")}
          />
          {state.review ? (
            <View className="gap-3 border-t border-border-subtle pt-3">
              <Text className="text-sm font-t3-semibold text-foreground">
                {gt("Review updated lock")} · {state.review.preview.baseGeneration}
              </Text>
              {state.review.preview.changes.map((change) => (
                <Text
                  selectable
                  className="text-xs text-foreground-muted"
                  key={`${change.packageId}:${change.componentId}`}
                >
                  {change.change} · {change.packageId}/{change.componentId} ·{" "}
                  {change.fromRevisionId ?? "∅"} → {change.toRevisionId ?? "∅"}
                </Text>
              ))}
              {state.review.preview.conflicts.map((conflict) => (
                <Text
                  accessibilityRole="alert"
                  className="text-sm text-danger-foreground"
                  key={JSON.stringify(conflict)}
                >
                  {gt("Selection conflict")} · {conflict._tag} ·{" "}
                  {conflict._tag === "ComponentVersionConflict"
                    ? `${conflict.packageId}/${conflict.componentId}: ${conflict.revisionIds.join(", ")}`
                    : `${conflict.kind}/${conflict.exposedName}: ${conflict.components.map((c) => `${c.packageId}/${c.componentId}`).join(", ")}`}
                </Text>
              ))}
              {(state.review.preview.blockedMcp ?? []).map((blocked) => (
                <Text
                  selectable
                  accessibilityRole="alert"
                  className="text-sm text-danger-foreground"
                  key={`${blocked.packageId}:${blocked.revisionId}:${blocked.componentId}`}
                >
                  {gt("Blocked MCP")} · {blocked.packageId}/{blocked.componentId} ·{" "}
                  {blockedMcpReasonLabel(blocked.reason)}
                </Text>
              ))}
              {state.review.preview.locked.map((locked) => (
                <Text
                  selectable
                  className="text-xs text-foreground-muted"
                  key={`${locked.packageId}:${locked.componentId}`}
                >
                  {locked.packageId}/{locked.componentId} · {locked.via} · {locked.revisionId} ·{" "}
                  {locked.digest}
                </Text>
              ))}
              <Button
                tone="secondary"
                disabled={
                  disabled ||
                  !canWrite ||
                  state.review.preview.conflicts.length > 0 ||
                  (state.review.preview.blockedMcp?.length ?? 0) > 0
                }
                onPress={() => void workflow.commit()}
                label={gt("Save reviewed selection")}
              />
            </View>
          ) : null}
          <Text className="text-sm font-t3-semibold text-foreground">
            {gt("Selected lock")} · {state.selection?.generation}
          </Text>
          {state.selection?.locked.length === 0 ? (
            <Text selectable className="text-xs text-foreground-muted">
              {gt("No Library components selected for this project.")}
            </Text>
          ) : null}
          {state.selection?.locked.map((locked) => (
            <Text
              selectable
              className="text-xs text-foreground-muted"
              key={`${locked.packageId}:${locked.componentId}`}
            >
              {locked.packageId}/{locked.componentId} · {locked.via} · {locked.revisionId} ·{" "}
              {locked.digest}
            </Text>
          ))}
        </View>
      ) : null}
      {registryConfigured ? (
        <ProjectRegistry
          key={registryAccountId ?? "signed-out"}
          environmentId={props.environmentId}
          projectId={props.projectId}
          connected={activeConnected}
          savedEntries={state.selection?.entries ?? null}
          inspected={state.revision?.summary ?? null}
        />
      ) : null}
    </View>
  );
}
