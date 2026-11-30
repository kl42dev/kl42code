import type { SkillsTab } from "@t3tools/client-runtime/skillsManager";
import type { SkillsPinTarget } from "@t3tools/client-runtime/state/skillsManager";
import { msg, useGT, useMessages } from "gt-react";
import { useId } from "react";

import { formatProviderDriverKindLabel } from "../../providerModels";
import { Badge } from "../ui/badge";
import { Input } from "../ui/input";
import { SkillsAction, useSkillsFeedback, useSkillsReason } from "./SkillsFeedback";
import type { SkillsDetailProps, SkillsViewProps } from "./useSkillsManager";

export const skillsTabLabels = {
  thread: msg("Thread"),
  project: msg("Project"),
  environment: msg("Environment"),
  library: msg("Local Library"),
  connect: msg("WS Connect"),
} satisfies Record<SkillsTab, string>;

const pinStatus = {
  present: msg("In this inventory"),
  missing: msg("Not in this inventory"),
  unknown: msg("Inventory status unknown"),
} satisfies Record<SkillsViewProps["snapshot"]["configuredPins"][number]["status"], string>;

export function usePinTargetLabel() {
  const gt = useGT();
  const resolve = useMessages();
  return ({ scope, driver }: SkillsPinTarget) =>
    scope !== "driver"
      ? resolve(skillsTabLabels[scope])
      : driver
        ? formatProviderDriverKindLabel(driver)
        : gt("Harness pins");
}

export function SkillsConfiguredPins({
  adapter,
  snapshot,
  editor,
}: SkillsViewProps & { readonly editor?: true }) {
  const gt = useGT();
  const resolve = useMessages();
  const targetLabel = usePinTargetLabel();
  const { configuredPins, pinTarget } = snapshot;
  if (!configuredPins.length) return null;
  return (
    <div className="space-y-2">
      {editor ? null : (
        <h3 className="text-sm font-medium">
          {gt("Configured pins")}
          {pinTarget ? <> · {targetLabel(pinTarget)}</> : null}
        </h3>
      )}
      <ul className="space-y-2">
        {configuredPins.map((pin, index) => (
          <li
            key={JSON.stringify([pin.key, index])}
            className="flex min-w-0 flex-wrap items-start gap-2 text-sm wrap-anywhere"
          >
            <span className="min-w-0">{pin.key}</span>
            <Badge size="sm" variant={pin.status === "missing" ? "warning" : "secondary"}>
              {resolve(pinStatus[pin.status])}
            </Badge>
            {editor ? <SkillsRemovePin adapter={adapter} pin={pin} /> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

function SkillsRemovePin({
  adapter,
  pin,
}: {
  readonly adapter: SkillsViewProps["adapter"];
  readonly pin: SkillsViewProps["snapshot"]["configuredPins"][number];
}) {
  const gt = useGT();
  const feedback = useSkillsFeedback();
  return (
    <SkillsAction
      size="xs"
      capability={pin.remove}
      onClick={() => void adapter.removePin(pin.key).then(feedback)}
    >
      {gt("Unpin {name}", { name: pin.key })}
    </SkillsAction>
  );
}

export function SkillsPins({ detail, adapter, snapshot }: SkillsDetailProps<"pins">) {
  const gt = useGT();
  const targetLabel = usePinTargetLabel();
  const reason = useSkillsReason();
  const feedback = useSkillsFeedback();
  const reasonId = useId();
  const { pinEdits: edits } = snapshot;
  const { configured, inherited, inheritedSource, stored } = detail;
  return (
    <>
      <h3 className="font-medium wrap-anywhere">
        {gt("Active prompt pins")} · {targetLabel(detail)}
      </h3>
      {detail.policyLocked ? (
        <p className="text-sm text-muted-foreground">{reason("policy-locked")}</p>
      ) : null}
      {stored === null ? (
        <p className="text-sm text-muted-foreground">
          {inheritedSource === "none"
            ? gt("Inherits")
            : gt("Inherits from {scope}", { scope: targetLabel({ scope: inheritedSource }) })}
        </p>
      ) : stored.length === 0 ? (
        <p className="text-sm text-muted-foreground">{gt("Off")}</p>
      ) : null}
      {stored !== null && inherited.length > 0 ? (
        <p className="text-sm wrap-anywhere text-muted-foreground">
          {gt("Inherited pins")} · {inherited.join(", ")}
        </p>
      ) : null}
      {configured ? (
        <p className="text-sm text-muted-foreground">
          {gt("{count} configured", { count: configured.length })}
        </p>
      ) : null}
      <SkillsConfiguredPins adapter={adapter} snapshot={snapshot} editor />
      <form
        className="flex flex-wrap items-start gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!edits.add.enabled) return;
          const input = event.currentTarget.elements.namedItem("pin");
          if (!(input instanceof HTMLInputElement)) return;
          const key = input.value;
          void adapter.addPin(key.trim()).then((result) => {
            feedback(result);
            if (result.ok && input.value === key) input.value = "";
          });
        }}
      >
        <div className="min-w-0 flex-1 basis-36">
          <Input
            name="pin"
            required
            size="sm"
            disabled={!edits.add.enabled}
            aria-label={gt("Skill pin key")}
            aria-describedby={edits.add.enabled ? undefined : reasonId}
            placeholder={gt("Skill pin key")}
          />
        </div>
        <div id={reasonId}>
          <SkillsAction type="submit" capability={edits.add}>
            {gt("Pin skill")}
          </SkillsAction>
        </div>
      </form>
      <div className="flex flex-wrap items-start gap-2">
        {detail.scope === "environment" ? (
          <SkillsAction
            capability={edits.clear}
            onClick={() => void adapter.clearPins().then(feedback)}
          >
            {gt("Clear default pins")}
          </SkillsAction>
        ) : (
          <>
            <SkillsAction
              capability={edits.reset}
              onClick={() => void adapter.resetPins().then(feedback)}
            >
              {gt("Reset to inherited pins")}
            </SkillsAction>
            <SkillsAction
              capability={edits.turnOff}
              onClick={() => void adapter.turnOffPins().then(feedback)}
            >
              {gt("Turn pins off")}
            </SkillsAction>
          </>
        )}
      </div>
    </>
  );
}
