import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { LibraryBlockedMcpReason } from "@t3tools/contracts/library";
import {
  checkoutLockAction,
  createLibraryCheckoutWorkflow,
  supportsLibraryCheckoutLock,
} from "@t3tools/client-runtime/state/libraryCheckout";
import { useGT } from "gt-react-native";
import { useContext, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { library } from "../../../state/library";
import { serverEnvironment } from "../../../state/server";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";

export function LibraryCheckoutPin(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly connected: boolean;
  readonly enabled?: boolean | undefined;
}) {
  const gt = useGT();
  const hostEnabled = props.enabled !== false;
  const activeConnected = props.connected && hostEnabled;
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
  const disabled = !supported || !activeConnected || state.busy;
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
    <View className="gap-3 border-t border-border-subtle pt-3">
      <Text className="text-sm font-t3-semibold text-foreground">{gt("Checkout Library pin")}</Text>
      <Text selectable className="text-xs text-foreground-muted">
        {gt(
          "This checkout's t3.json can declare library.selection. A declaration with a current t3.library.lock.json is used instead of the saved project selection; remove the declaration to use the saved selection again.",
        )}
      </Text>
      <Text selectable className="text-xs text-foreground-muted">
        {gt(
          "Codex, Claude and OMP sessions receive the pinned selection when they start. Running sessions keep the selection they started with; other providers receive none.",
        )}
      </Text>
      {props.connected && config !== null && !supported ? (
        <Text selectable className="text-xs text-foreground-muted">
          {gt(
            "Checkout pins are unavailable on this server. Update the destination server to use them.",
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
        label={gt("Inspect checkout pin")}
      />
      {supported && props.connected && (!canRead || !canWrite) ? (
        <Text selectable className="text-xs text-foreground-muted">
          {gt(
            "Reading needs filesystem.read; writing the lock needs filesystem.write and settings.write.",
          )}
        </Text>
      ) : null}
      {pin ? (
        <View className="gap-3 border-t border-border-subtle pt-3">
          <Text className="text-sm font-t3-semibold text-foreground">{applies}</Text>
          {status ? (
            <Text
              selectable
              {...(pin.status === "valid" ? {} : { accessibilityRole: "alert" as const })}
              className={
                pin.status === "valid"
                  ? "text-xs text-foreground-muted"
                  : "text-sm text-danger-foreground"
              }
            >
              {status}
            </Text>
          ) : null}
          {pin.applies === "repository" ? (
            <Text selectable className="text-xs text-foreground-muted">
              {gt("Lock generation")}: {pin.lockGeneration ?? "?"}
              {pin.lockDigest ? ` · ${pin.lockDigest}` : ""}
            </Text>
          ) : null}
          {pin.selection.length > 0 ? (
            <Text className="text-sm font-t3-semibold text-foreground">
              {gt("Declared selection")}
            </Text>
          ) : null}
          {pin.selection.map((entry) => (
            <Text
              selectable
              className="text-xs text-foreground-muted"
              key={`${entry.packageId}:${entry.revisionId}`}
            >
              {entry.packageId} · {entry.revisionId} ·{" "}
              {entry.componentIds?.join(", ") ?? gt("Whole package")}
            </Text>
          ))}
          {pin.locked.length > 0 ? (
            <Text className="text-sm font-t3-semibold text-foreground">
              {gt("Pinned components")}
            </Text>
          ) : null}
          {pin.locked.map((locked) => (
            <Text
              selectable
              className="text-xs text-foreground-muted"
              key={`${locked.packageId}:${locked.componentId}`}
            >
              {locked.packageId}/{locked.componentId} · {locked.via} · {locked.revisionId} ·{" "}
              {locked.digest}
            </Text>
          ))}
          {action ? (
            <Button
              tone="secondary"
              disabled={disabled || !canWrite}
              onPress={() => void workflow.writeLock()}
              label={action === "generate" ? gt("Generate lock") : gt("Regenerate lock")}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
