import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import type { LibraryRevisionSummary } from "@t3tools/contracts/library";
import {
  createLibraryTransferWorkflow,
  supportsLibraryPortable,
} from "@t3tools/client-runtime/state/libraryWorkflow";
import { useContext, useState, useSyncExternalStore } from "react";
import { useGT } from "gt-react";
import { library } from "../../state/library";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";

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
    <div className="min-w-0 space-y-3 border-t border-border pt-3">
      <p className="text-sm font-medium">{gt("Transfer exact revision")}</p>
      {[...links].map(([destinationEnvironmentId, label]) => (
        <Button
          key={destinationEnvironmentId}
          size="sm"
          variant="outline"
          disabled={disabled}
          onClick={() =>
            void workflow.preview({
              packageId: props.revision.packageId,
              revisionId: props.revision.revisionId,
              destinationEnvironmentId,
            })
          }
        >
          {gt("Review transfer to {environment}", { environment: label })}
        </Button>
      ))}
      {links.size === 0 ? (
        <p className="text-xs text-muted-foreground">
          {gt("Link a destination in Connections before transferring.")}
        </p>
      ) : null}
      {state.review ? (
        <div className="min-w-0 space-y-3">
          <p className="break-all text-xs text-muted-foreground">
            {state.review.destination.destinationEnvironmentId} ·{" "}
            {state.review.source.summary.packageId} · {state.review.source.summary.revisionId}
          </p>
          <p className="text-xs text-muted-foreground">
            {gt(
              "Review every file before sending. Credential-like file names are rejected; review file contents for accidental secrets. Transfer only adds this revision to the destination Library.",
            )}
          </p>
          <p className="break-all text-xs text-muted-foreground">
            {gt("Destination revisions")}: {state.review.destination.revisions.join(", ") || "∅"}
          </p>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all text-xs">
            {state.review.source.files
              .map(
                (file) =>
                  `${file.path} · ${file.size} B · ${file.executable ? "x" : "-"} · ${file.sha256}`,
              )
              .join("\n")}
          </pre>
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => void workflow.confirm()}
          >
            {gt("Send reviewed revision")}
          </Button>
          <Button size="sm" variant="outline" disabled={state.busy} onClick={workflow.cancel}>
            {gt("Cancel transfer")}
          </Button>
        </div>
      ) : null}
      {state.error ? (
        <p role="alert" className="text-sm text-destructive">
          {gt(
            "Transfer failed. Check permissions, connection and server support, then review again.",
          )}
        </p>
      ) : null}
      {state.result ? (
        <p className="break-all text-xs text-muted-foreground">
          {gt("Revision available in destination Library")} · {state.result.summary.revisionId}
        </p>
      ) : null}
    </div>
  );
}
