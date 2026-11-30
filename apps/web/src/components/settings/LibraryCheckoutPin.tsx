import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { LibraryBlockedMcpReason } from "@t3tools/contracts/library";
import {
  checkoutLockAction,
  createLibraryCheckoutWorkflow,
  supportsLibraryCheckoutLock,
} from "@t3tools/client-runtime/state/libraryCheckout";
import { useGT } from "gt-react";
import { useContext, useState, useSyncExternalStore } from "react";
import { library } from "../../state/library";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";

export function LibraryCheckoutPin(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly connected: boolean;
}) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const supported = supportsLibraryCheckoutLock(config);
  const registry = useContext(RegistryContext);
  const [workflow] = useState(() =>
    createLibraryCheckoutWorkflow({
      commands: library,
      registry,
      environmentId: props.environmentId,
      projectId: props.projectId,
      available: () =>
        supportsLibraryCheckoutLock(
          registry.get(serverEnvironment.configValueAtom(props.environmentId)),
        ),
    }),
  );
  const state = useSyncExternalStore(workflow.subscribe, workflow.getSnapshot);
  const canRead = useAtomValue(library.inspectCheckout.permissionAtom(props.environmentId));
  const canWrite = useAtomValue(library.writeCheckoutLock.permissionAtom(props.environmentId));
  const disabled = !supported || !props.connected || state.busy;
  const pin = state.pin;
  const action = checkoutLockAction(pin);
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
  const error = (() => {
    switch (state.error) {
      case null:
        return null;
      case "conflict":
        return state.blockedMcp.length > 0
          ? gt("Remove blocked MCP components before writing the lock.")
          : gt("Resolve selection conflicts before writing the lock.");
      case "lock-changed":
        return gt("Lock changed on disk. Review the current state, then try again.");
      case "lock-unwritable":
        return gt("Lock cannot be written. Check the t3.json declaration and the lock file.");
      case "project-unavailable":
        return gt("Project no longer exists on this environment.");
      case "access-denied":
        return gt("This connection lacks permission for that Library operation.");
      default:
        return gt("Library request failed. Refresh and try again.");
    }
  })();
  const applies =
    pin === null
      ? null
      : pin.applies === "repository"
        ? gt("Applies: checkout declaration (t3.json)")
        : pin.applies === "environment"
          ? gt("Applies: environment selection")
          : gt("Applies: nothing selected");
  const status = (() => {
    switch (pin?.status) {
      case undefined:
      case "absent":
        return null;
      case "valid":
        return gt("Lock is current.");
      case "missing":
        return gt("Lock missing. Sessions in this checkout fail until it is generated.");
      case "stale":
        return gt(
          "Lock is stale: t3.json or local revisions changed. Sessions fail until it is regenerated.",
        );
      case "invalid":
        return pin.lockGeneration === null
          ? gt("Lock is unreadable. Fix or delete t3.library.lock.json, then generate it again.")
          : gt("Lock is invalid or was edited by hand. Sessions fail until it is regenerated.");
      case "unavailable":
        return gt(
          "A declared revision is not in this environment's Library. Import or transfer it; sessions fail until then.",
        );
      case "conflict":
        if ((pin.blockedMcp?.length ?? 0) > 0) {
          return pin.applies === "environment"
            ? gt(
                "The saved environment selection includes blocked MCP components. Remove them under Local Library; sessions fail until resolved.",
              )
            : gt(
                "The declared selection includes blocked MCP components. Edit library.selection in t3.json and regenerate the lock; sessions fail until resolved.",
              );
        }
        return pin.applies === "environment"
          ? gt(
              "The saved environment selection has conflicts. Update it under Local Library; sessions fail until resolved.",
            )
          : gt("The declared selection conflicts. Edit library.selection in t3.json.");
      case "declaration-invalid":
        return gt(
          "t3.json or its library key is invalid. Sessions do not fall back to the saved selection.",
        );
    }
  })();
  return (
    <div className="min-w-0 space-y-3 border-t border-border pt-3">
      <p className="break-all text-sm font-medium">{gt("Checkout Library pin")}</p>
      <p className="break-all text-xs text-muted-foreground">
        {gt(
          "This checkout's t3.json can declare library.selection. A declaration with a current t3.library.lock.json is used instead of the saved project selection; remove the declaration to use the saved selection again.",
        )}
      </p>
      <p className="break-all text-xs text-muted-foreground">
        {gt(
          "Codex, Claude and OMP sessions receive the pinned selection when they start. Running sessions keep the selection they started with; other providers receive none.",
        )}
      </p>
      {props.connected && config !== null && !supported ? (
        <p className="break-all text-xs text-muted-foreground">
          {gt(
            "Checkout pins are unavailable on this server. Update the destination server to use them.",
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
        {gt("Inspect checkout pin")}
      </Button>
      {supported && props.connected && (!canRead || !canWrite) ? (
        <p className="break-all text-xs text-muted-foreground">
          {gt(
            "Reading needs filesystem.read; writing the lock needs filesystem.write and settings.write.",
          )}
        </p>
      ) : null}
      {pin ? (
        <div className="min-w-0 space-y-3 border-t border-border pt-3">
          <p className="break-all text-sm font-medium">{applies}</p>
          {status ? (
            <p
              role={pin.status === "valid" ? undefined : "alert"}
              className={
                pin.status === "valid"
                  ? "break-all text-xs text-muted-foreground"
                  : "break-all text-sm text-destructive"
              }
            >
              {status}
            </p>
          ) : null}
          {pin.applies === "repository" ? (
            <p className="break-all text-xs text-muted-foreground">
              {gt("Lock generation")}: {pin.lockGeneration ?? "?"}
              {pin.lockDigest ? ` · ${pin.lockDigest}` : ""}
            </p>
          ) : null}
          {pin.selection.length > 0 ? (
            <p className="break-all text-sm font-medium">{gt("Declared selection")}</p>
          ) : null}
          {pin.selection.map((entry) => (
            <p
              className="break-all text-xs text-muted-foreground"
              key={`${entry.packageId}:${entry.revisionId}`}
            >
              {entry.packageId} · {entry.revisionId} ·{" "}
              {entry.componentIds?.join(", ") ?? gt("Whole package")}
            </p>
          ))}
          {pin.locked.length > 0 ? (
            <p className="break-all text-sm font-medium">{gt("Pinned components")}</p>
          ) : null}
          {pin.locked.map((locked) => (
            <p
              className="break-all text-xs text-muted-foreground"
              key={`${locked.packageId}:${locked.componentId}`}
            >
              {locked.packageId}/{locked.componentId} · {locked.via} · {locked.revisionId} ·{" "}
              {locked.digest}
            </p>
          ))}
          {action ? (
            <Button
              size="sm"
              variant="outline"
              disabled={disabled || !canWrite}
              onClick={() => void workflow.writeLock()}
            >
              {action === "generate" ? gt("Generate lock") : gt("Regenerate lock")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
