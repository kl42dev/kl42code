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
import { useGT } from "gt-react";
import { useContext, useState, useSyncExternalStore } from "react";
import { useHasConnectRegistryPublicConfig } from "../../cloud/wsConnect";
import { library } from "../../state/library";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

export function ProjectLibrary(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly connected: boolean;
}) {
  const gt = useGT();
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
  const disabled = !supported || !props.connected || state.busy;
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
    <div className="min-w-0 space-y-3 border-t border-border pt-3">
      <p className="break-all text-sm font-medium">{gt("Local Library")}</p>
      <p className="break-all text-xs text-muted-foreground">
        {gt(
          "Imported packages belong to this environment. Selected revisions belong to this project and apply in checkouts whose t3.json declares no Library selection.",
        )}
      </p>
      <p className="break-all text-xs text-muted-foreground">
        {props.environmentId} · {props.projectId}
      </p>
      {props.connected && config !== null && !supported ? (
        <p className="break-all text-xs text-muted-foreground">
          {gt(
            "Library management is unavailable on this server. Update the destination server to use it.",
          )}
        </p>
      ) : null}
      {!props.connected ? (
        <p className="break-all text-xs text-muted-foreground">
          {gt("Environment disconnected. Reconnect before changing Library selections.")}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="break-all text-sm text-destructive">
          {error}
          {state.actualGeneration === null ? "" : ` · ${state.actualGeneration}`}
        </p>
      ) : null}
      {state.blockedMcp.map((blocked) => (
        <p
          role="alert"
          className="break-all text-sm text-destructive"
          key={`${blocked.packageId}:${blocked.revisionId}:${blocked.componentId}`}
        >
          {gt("Blocked MCP")} · {blocked.packageId}/{blocked.componentId} ·{" "}
          {blockedMcpReasonLabel(blocked.reason)}
        </p>
      ))}
      <Button
        size="sm"
        variant="outline"
        disabled={disabled || !canRead}
        onClick={() => void workflow.refresh()}
      >
        {gt("Refresh Library and selection")}
      </Button>
      <p className="break-all text-xs text-muted-foreground">
        {gt(
          "Source directory on this environment (filesystem.read). Import also requires settings.write; selection changes require settings.write.",
        )}
      </p>
      {canInspect ? (
        <div className="min-w-0 space-y-3 border-t border-border pt-3">
          <Input
            aria-label={gt("Source directory")}
            value={sourcePath}
            onChange={(event) => {
              setSourcePath(event.target.value);
              workflow.discardInspection();
            }}
            disabled={state.busy || !props.connected}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={disabled || !sourcePath.trim()}
            onClick={() => void workflow.inspect(sourcePath.trim())}
          >
            {gt("Inspect directory")}
          </Button>
        </div>
      ) : props.connected && supported ? (
        <p className="break-all text-xs text-muted-foreground">
          {gt("This connection cannot inspect server directories (filesystem.read required).")}
        </p>
      ) : null}
      <LibraryGithubSource
        environmentId={props.environmentId}
        connected={props.connected}
        onImported={() => void workflow.refresh()}
      />
      <LibraryMcpAuthor
        environmentId={props.environmentId}
        connected={props.connected}
        onAuthored={() => void workflow.refresh()}
      />
      {state.inspection ? (
        <div className="min-w-0 space-y-3 border-t border-border pt-3">
          <p className="break-all text-xs text-muted-foreground">
            {gt("Confirm exact revision import")}
          </p>
          <p className="break-all text-xs text-muted-foreground">{state.inspection.sourcePath}</p>
          <p className="break-all text-xs text-muted-foreground">
            {state.inspection.view.summary.packageId} ·{" "}
            {state.inspection.view.summary.version ?? ""}
          </p>
          <p className="break-all text-xs text-muted-foreground">
            {state.inspection.view.summary.revisionId}
          </p>
          <p className="break-all text-xs text-muted-foreground">
            {gt("Files")}: {state.inspection.view.summary.fileCount} ·{" "}
            {state.inspection.view.summary.totalBytes} B
          </p>
          <p className="break-all text-xs text-muted-foreground">
            {gt("Excluded entries")}: {state.inspection.view.excluded.join(", ") || "∅"}
          </p>
          {state.inspection.view.alreadyImported ? (
            <p className="break-all text-xs text-muted-foreground">
              {gt(
                "This revision is already imported. Confirm again to check and repair its files.",
              )}
            </p>
          ) : null}
          {state.inspection.view.sameVersionRevisions.length > 0 ? (
            <p className="break-all text-xs text-muted-foreground">
              {gt(
                "This version label already has different revisions. Existing revisions are retained.",
              )}
            </p>
          ) : null}
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all text-xs">
            {state.inspection.view.files
              .map((file) => `${file.path} · ${file.size} B · ${file.sha256}`)
              .join("\n")}
          </pre>
          {state.inspection.view.components.map((component) => (
            <p className="break-all text-xs text-muted-foreground" key={component.id}>
              {component.kind === "instructions" ? gt("Instructions") : component.kind} ·{" "}
              {component.id} · {component.closure.join(", ")} · {component.digest}
            </p>
          ))}
          <Button
            size="sm"
            variant="outline"
            disabled={disabled || !canImport}
            onClick={() => void workflow.confirmImport()}
          >
            {gt("Import confirmed revision")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={state.busy}
            onClick={workflow.discardInspection}
          >
            {gt("Cancel import")}
          </Button>
        </div>
      ) : null}
      {state.imported ? (
        <p className="break-all text-xs text-muted-foreground">
          {gt("Imported revision")} · {state.imported.summary.packageId} ·{" "}
          {state.imported.summary.revisionId}
          {state.imported.repairedFileCount > 0
            ? ` · ${gt("Library files repaired ({count})", { count: state.imported.repairedFileCount })}`
            : ""}
        </p>
      ) : null}
      {state.loaded ? (
        <div className="min-w-0 space-y-3 border-t border-border pt-3">
          <p className="break-all text-sm font-medium">{gt("Imported revisions")}</p>
          {state.packages.length === 0 ? (
            <p className="break-all text-xs text-muted-foreground">
              {gt("No imported packages on this environment.")}
            </p>
          ) : null}
          {state.packages.flatMap((pkg) =>
            pkg.revisions.map((revision) => (
              <div
                className="min-w-0 space-y-3 border-t border-border pt-3"
                key={`${pkg.packageId}:${revision.revisionId}`}
              >
                <p className="break-all text-xs text-muted-foreground">
                  {pkg.packageId} · {revision.version ?? ""} · {revision.importedAt ?? ""}
                </p>
                <p className="break-all text-xs text-muted-foreground">{revision.revisionId}</p>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disabled || !canRead}
                  onClick={() => void workflow.readRevision(revision)}
                  aria-label={gt("Inspect imported revision {packageId} {revision}", {
                    packageId: pkg.packageId,
                    revision: revision.revisionId.slice("sha256:".length, "sha256:".length + 12),
                  })}
                >
                  {gt("Inspect imported revision")}
                </Button>
              </div>
            )),
          )}
          {state.revision ? (
            <div className="min-w-0 space-y-3 border-t border-border pt-3">
              <p className="break-all text-xs text-muted-foreground">
                {state.revision.summary.packageId} · {state.revision.summary.version ?? ""} ·{" "}
                {state.revision.summary.revisionId}
              </p>
              <LibraryTransfer
                key={`${props.environmentId}:${state.revision.summary.packageId}:${state.revision.summary.revisionId}`}
                environmentId={props.environmentId}
                revision={state.revision.summary}
                connected={props.connected}
              />
              {registryConfigured ? (
                <RegistryPublish
                  key={`registry:${props.environmentId}:${state.revision.summary.revisionId}`}
                  environmentId={props.environmentId}
                  revision={state.revision.summary}
                  connected={props.connected}
                />
              ) : null}
              <Button
                size="sm"
                variant="outline"
                disabled={disabled || !canWrite}
                onClick={() =>
                  workflow.add({
                    packageId: state.revision!.summary.packageId,
                    revisionId: state.revision!.summary.revisionId,
                  })
                }
              >
                {gt("Select whole package")}
              </Button>
              {state.revision.components.map((component) => {
                const mcpKind = mcpDefinitionKindForComponent(state.revision, component.id);
                const mcpLabel = mcpKind ? mcpDefinitionKindLabel(mcpKind) : null;
                return (
                  <div className="min-w-0 space-y-3 border-t border-border pt-3" key={component.id}>
                    <p className="break-all text-xs text-muted-foreground">
                      {component.kind === "instructions" ? gt("Instructions") : component.kind}
                      {mcpLabel ? ` · ${mcpLabel}` : ""} · {component.exposedName} · {component.id}{" "}
                      · {component.digest}
                    </p>
                    <p className="break-all text-xs text-muted-foreground">
                      {gt("Includes dependencies")}: {component.closure.join(", ")}
                    </p>
                    {component.requiredSecrets.length > 0 ? (
                      <p className="break-all text-xs text-muted-foreground">
                        {gt("Declared secret slots")}: {component.requiredSecrets.join(", ")}
                      </p>
                    ) : null}
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={disabled || !canWrite}
                      aria-label={gt("Select component {name} ({componentId})", {
                        name: component.exposedName,
                        componentId: component.id,
                      })}
                      onClick={() =>
                        workflow.add({
                          packageId: state.revision!.summary.packageId,
                          revisionId: state.revision!.summary.revisionId,
                          componentIds: [component.id],
                        })
                      }
                    >
                      {gt("Select component")}
                    </Button>
                  </div>
                );
              })}
            </div>
          ) : null}
          <p className="break-all text-sm font-medium">{gt("Selection draft")}</p>
          <p className="break-all text-xs text-muted-foreground">
            {gt(
              "To update or revert, remove a draft entry and select the retained revision or individual components. Review dependency changes before saving.",
            )}
          </p>
          {state.entries.map((entry, index) => (
            <div
              className="min-w-0 space-y-3 border-t border-border pt-3"
              key={`${entry.packageId}:${entry.revisionId}`}
            >
              <p className="break-all text-xs text-muted-foreground">
                {entry.packageId} · {entry.revisionId} ·{" "}
                {entry.componentIds?.join(", ") ?? gt("Whole package")}
              </p>
              <Button
                size="sm"
                variant="outline"
                disabled={disabled || !canWrite}
                onClick={() => workflow.remove(index)}
                aria-label={gt("Remove from draft ({packageId} {revision})", {
                  packageId: entry.packageId,
                  revision: entry.revisionId.slice("sha256:".length, "sha256:".length + 12),
                })}
              >
                {gt("Remove from draft")}
              </Button>
            </div>
          ))}
          <Button
            size="sm"
            variant="outline"
            disabled={disabled || !canWrite}
            onClick={workflow.clear}
          >
            {gt("Clear selection draft")}
          </Button>
          {state.previousEntries ? (
            <Button
              size="sm"
              variant="outline"
              disabled={disabled || !canWrite}
              onClick={workflow.revert}
            >
              {gt("Restore previous selection draft")}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            disabled={disabled || !canRead}
            onClick={() => void workflow.preview()}
          >
            {gt("Preview selection changes")}
          </Button>
          {state.review ? (
            <div className="min-w-0 space-y-3 border-t border-border pt-3">
              <p className="break-all text-sm font-medium">
                {gt("Review updated lock")} · {state.review.preview.baseGeneration}
              </p>
              {state.review.preview.changes.map((change) => (
                <p
                  className="break-all text-xs text-muted-foreground"
                  key={`${change.packageId}:${change.componentId}`}
                >
                  {change.change} · {change.packageId}/{change.componentId} ·{" "}
                  {change.fromRevisionId ?? "∅"} → {change.toRevisionId ?? "∅"}
                </p>
              ))}
              {state.review.preview.conflicts.map((conflict) => (
                <p
                  role="alert"
                  className="break-all text-sm text-destructive"
                  key={JSON.stringify(conflict)}
                >
                  {gt("Selection conflict")} · {conflict._tag} ·{" "}
                  {conflict._tag === "ComponentVersionConflict"
                    ? `${conflict.packageId}/${conflict.componentId}: ${conflict.revisionIds.join(", ")}`
                    : `${conflict.kind}/${conflict.exposedName}: ${conflict.components.map((c) => `${c.packageId}/${c.componentId}`).join(", ")}`}
                </p>
              ))}
              {(state.review.preview.blockedMcp ?? []).map((blocked) => (
                <p
                  role="alert"
                  className="break-all text-sm text-destructive"
                  key={`${blocked.packageId}:${blocked.revisionId}:${blocked.componentId}`}
                >
                  {gt("Blocked MCP")} · {blocked.packageId}/{blocked.componentId} ·{" "}
                  {blockedMcpReasonLabel(blocked.reason)}
                </p>
              ))}
              {state.review.preview.locked.map((locked) => (
                <p
                  className="break-all text-xs text-muted-foreground"
                  key={`${locked.packageId}:${locked.componentId}`}
                >
                  {locked.packageId}/{locked.componentId} · {locked.via} · {locked.revisionId} ·{" "}
                  {locked.digest}
                </p>
              ))}
              <Button
                size="sm"
                variant="outline"
                disabled={
                  disabled ||
                  !canWrite ||
                  state.review.preview.conflicts.length > 0 ||
                  (state.review.preview.blockedMcp?.length ?? 0) > 0
                }
                onClick={() => void workflow.commit()}
              >
                {gt("Save reviewed selection")}
              </Button>
            </div>
          ) : null}
          <p className="break-all text-sm font-medium">
            {gt("Selected lock")} · {state.selection?.generation}
          </p>
          {state.selection?.locked.length === 0 ? (
            <p className="break-all text-xs text-muted-foreground">
              {gt("No Library components selected for this project.")}
            </p>
          ) : null}
          {state.selection?.locked.map((locked) => (
            <p
              className="break-all text-xs text-muted-foreground"
              key={`${locked.packageId}:${locked.componentId}`}
            >
              {locked.packageId}/{locked.componentId} · {locked.via} · {locked.revisionId} ·{" "}
              {locked.digest}
            </p>
          ))}
        </div>
      ) : null}
      {registryConfigured ? (
        <ProjectRegistry
          key={registryAccountId ?? "signed-out"}
          environmentId={props.environmentId}
          projectId={props.projectId}
          connected={props.connected}
          savedEntries={state.selection?.entries ?? null}
          inspected={state.revision?.summary ?? null}
        />
      ) : null}
    </div>
  );
}
