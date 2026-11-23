import {
  addGatewayPresetLabel,
  gatewayCapabilitiesMessage,
  gatewayClearImpactMessage,
  gatewayClearMessage,
  gatewayEndpointLabel,
  gatewayHarnessNames,
  gatewayKeyLabel,
  gatewayKeyProtectionMessage,
  gatewayKeySetMessage,
  gatewayKeyStorageMessage,
  gatewayLimitsMessage,
  gatewayOptionalKeyMessage,
  gatewayPresetStatusMessage,
  gatewayPresetsTitle,
  gatewayReadOnlyMessage,
  gatewayRemoveMessage,
  gatewayReplaceThenAddMessage,
  gatewaySetupMutation,
  gatewaySetupShowsKey,
  gatewayUnsupportedMessage,
  gatewayVendorKeyConfigured,
  gatewayVendorKeyStatusMessage,
  gatewayVendorNames,
  gatewayVendorRows,
  gatewayVendors,
  takeGatewayKey,
  type GatewayHarness,
  type GatewayPresetRow,
  type GatewaySetupStep,
  type ModelGatewaySettingsAccess,
} from "@t3tools/client-runtime/model-gateway-settings";
import type {
  EnvironmentId,
  GatewayMutation,
  GatewayPreset,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";
import { useConfigureModelGateway } from "../../hooks/useSettings";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { ProviderEndpointCredentialInput } from "./ProviderEndpointSection";
import { SettingsRow, SettingsSection } from "./settingsLayout";

interface Target {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly access: ModelGatewaySettingsAccess;
  readonly configuredVendors?: readonly GatewayPreset[] | undefined;
}

function usePresetWrite(environmentId: EnvironmentId) {
  const configure = useConfigureModelGateway(environmentId);
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (input: GatewayMutation) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(undefined);
    const result = await configure(input);
    running.current = false;
    setBusy(false);
    if (result.kind === "failure") setError(result.message);
    return result;
  };
  return { busy, error, setError, run };
}

function GatewayKeyNotice({ environmentLabel }: Pick<Target, "environmentLabel">) {
  const m = useMessages();
  return (
    <div className="space-y-1 text-sm text-muted-foreground [overflow-wrap:anywhere]">
      <p>{m(gatewayKeyStorageMessage, { environment: environmentLabel })}</p>
      <p>{m(gatewayKeyProtectionMessage)}</p>
    </div>
  );
}

export function ModelGatewayPresetSection({
  target,
  onAdd,
  allowedByPolicy,
  presets,
  onOpenPreset,
}: {
  readonly target: Target;
  readonly onAdd?: () => void;
  readonly allowedByPolicy: boolean;
  readonly presets: readonly GatewayPresetRow[];
  readonly onOpenPreset: (instanceId: ProviderInstanceId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <SettingsSection title={m(gatewayPresetsTitle)} className="[overflow-wrap:anywhere]">
      <SettingsRow
        title={gt("Gateway presets on {environment}", { environment: target.environmentLabel })}
        description={
          target.access === "unsupported"
            ? m(gatewayUnsupportedMessage)
            : target.access === "read-only"
              ? m(gatewayReadOnlyMessage)
              : allowedByPolicy
                ? gt("Use Kimi and GLM coding plans with Codex or Claude Code.")
                : gt("This environment's policy does not allow gateway presets.")
        }
        control={
          target.access === "editable" && onAdd ? (
            <Button size="sm" variant="outline" onClick={onAdd} disabled={!allowedByPolicy}>
              {m(addGatewayPresetLabel)}
            </Button>
          ) : undefined
        }
      />
      {gatewayVendorRows(presets, target.configuredVendors).map(
        ({ vendor, keyConfigured, presets: vendorPresets }) => (
          <SettingsRow
            key={vendor}
            title={gatewayVendorNames[vendor]}
            description={m(gatewayVendorKeyStatusMessage(keyConfigured))}
          >
            {vendorPresets.length > 0 ? (
              <ul className="py-2">
                {vendorPresets.map((preset) => (
                  <li key={preset.instanceId}>
                    <button
                      type="button"
                      className="block w-full cursor-pointer rounded-md px-2 py-2 text-left hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                      onClick={() => onOpenPreset(preset.instanceId)}
                    >
                      <span className="block text-sm text-foreground">{preset.label}</span>
                      <span className="block text-xs text-muted-foreground">
                        {m(gatewayPresetStatusMessage(preset))}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : target.access === "editable" ? (
              <GatewayRetainedKeyAction
                key={target.environmentId}
                target={target}
                vendor={vendor}
              />
            ) : null}
          </SettingsRow>
        ),
      )}
    </SettingsSection>
  );
}

export function ModelGatewayPresetDetails({
  target,
  preset,
  presets,
}: {
  readonly target: Target;
  readonly preset: GatewayPresetRow;
  readonly presets: readonly GatewayPresetRow[];
}) {
  const gt = useGT();
  const m = useMessages();
  const keyConfigured = gatewayVendorKeyConfigured(
    presets,
    preset.vendor,
    target.configuredVendors,
  );
  return (
    <>
      <SettingsSection title={preset.label} className="[overflow-wrap:anywhere]">
        <SettingsRow
          title={m(gatewayEndpointLabel)}
          description={gt("Runs on {environment}", { environment: target.environmentLabel })}
          status={m(gatewayPresetStatusMessage(preset))}
        />
        <SettingsRow title={m(gatewayCapabilitiesMessage)} description={m(gatewayLimitsMessage)} />
        <SettingsRow
          title={m(gatewayKeyLabel)}
          description={
            keyConfigured === undefined
              ? undefined
              : m(gatewayVendorKeyStatusMessage(keyConfigured))
          }
        />
        {target.access === "editable" ? (
          <GatewayPresetActions
            key={JSON.stringify([target.environmentId, preset.instanceId])}
            target={target}
            preset={preset}
            presets={presets}
            keyConfigured={keyConfigured}
          />
        ) : (
          <SettingsRow
            title={m(
              target.access === "unsupported" ? gatewayUnsupportedMessage : gatewayReadOnlyMessage,
            )}
          />
        )}
      </SettingsSection>
    </>
  );
}

function GatewayClearKeyConfirmation({
  environmentLabel,
  vendor,
  presets,
  busy,
  onCancel,
  onConfirm,
}: {
  readonly environmentLabel: string;
  readonly vendor: GatewayPreset;
  readonly presets: readonly GatewayPresetRow[];
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <div className="space-y-2 text-sm [overflow-wrap:anywhere]">
      <p className="font-medium">
        {m(gatewayClearMessage, {
          vendor: gatewayVendorNames[vendor],
          environment: environmentLabel,
        })}
      </p>
      {presets.length > 0 ? (
        <>
          <p className="text-muted-foreground">{m(gatewayClearImpactMessage)}</p>
          <ul className="list-inside list-disc text-muted-foreground">
            {presets.map((preset) => (
              <li key={preset.instanceId}>{preset.label}</li>
            ))}
          </ul>
        </>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button size="sm" variant="outline" autoFocus disabled={busy} onClick={onCancel}>
          {gt("Cancel")}
        </Button>
        <Button size="sm" variant="destructive" disabled={busy} onClick={onConfirm}>
          {gt("Clear key")}
        </Button>
      </div>
    </div>
  );
}

function GatewayRetainedKeyAction({
  target,
  vendor,
}: {
  readonly target: Target;
  readonly vendor: GatewayPreset;
}) {
  const gt = useGT();
  const m = useMessages();
  const { error, setError, busy, run } = usePresetWrite(target.environmentId);
  const [confirmation, setConfirmation] = useState<"closed" | "open" | "canceled">("closed");

  async function clear() {
    const result = await run({ operation: "clearVendorKey", vendor });
    if (result?.kind === "success") setConfirmation("closed");
  }

  return (
    <div className="space-y-2 py-2">
      {confirmation === "open" ? (
        <GatewayClearKeyConfirmation
          environmentLabel={target.environmentLabel}
          vendor={vendor}
          presets={[]}
          busy={busy}
          onCancel={() => {
            setError(undefined);
            setConfirmation("canceled");
          }}
          onConfirm={() => void clear()}
        />
      ) : (
        <Button
          size="sm"
          variant="outline"
          autoFocus={confirmation === "canceled"}
          onClick={() => setConfirmation("open")}
        >
          {gt("Clear key")}
        </Button>
      )}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {m(error)}
        </p>
      ) : null}
    </div>
  );
}

function GatewayPresetActions({
  target,
  preset,
  presets,
  keyConfigured,
}: {
  readonly target: Target;
  readonly preset: GatewayPresetRow;
  readonly presets: readonly GatewayPresetRow[];
  readonly keyConfigured: boolean | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { error, setError, busy, run } = usePresetWrite(target.environmentId);
  const [action, setAction] = useState<"key" | "clear" | "remove" | null>(null);
  const keyInput = useRef<HTMLInputElement>(null);
  const restoreFocus = useRef<typeof action>(null);

  function edit(next: typeof action) {
    setError(undefined);
    setAction(next);
  }

  function cancel() {
    restoreFocus.current = action;
    edit(null);
  }

  function focusTrigger(button: HTMLButtonElement | null, trigger: NonNullable<typeof action>) {
    if (button && restoreFocus.current === trigger) {
      restoreFocus.current = null;
      button.focus();
    }
  }

  async function submit(input: GatewayMutation) {
    const result = await run(input);
    if (result?.kind === "success") setAction(null);
  }

  function saveKey() {
    const field = keyInput.current;
    if (busy || !field) return;
    const key = takeGatewayKey(
      field.value,
      () => {
        field.value = "";
      },
      true,
    );
    if ("error" in key) setError(key.error);
    else if (key.key !== undefined)
      void submit({
        operation: "replaceVendorKey",
        vendor: preset.vendor,
        key: key.key,
      });
  }

  return (
    <div className="space-y-3 px-3 py-3 sm:px-4">
      {action === null ? (
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() =>
              void submit({
                operation: "setPresetEnabled",
                instanceId: preset.instanceId,
                enabled: !preset.enabled,
              })
            }
          >
            {preset.enabled ? gt("Disable preset") : gt("Enable preset")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            ref={(button) => focusTrigger(button, "key")}
            onClick={() => edit("key")}
          >
            {keyConfigured ? gt("Replace key") : gt("Add key")}
          </Button>
          {keyConfigured === true ? (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              ref={(button) => focusTrigger(button, "clear")}
              onClick={() => edit("clear")}
            >
              {gt("Clear key")}
            </Button>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            ref={(button) => focusTrigger(button, "remove")}
            onClick={() => edit("remove")}
          >
            {gt("Remove preset")}
          </Button>
        </div>
      ) : action === "key" ? (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            saveKey();
          }}
        >
          <GatewayKeyNotice environmentLabel={target.environmentLabel} />
          <ProviderEndpointCredentialInput
            nativeInput
            ref={keyInput}
            aria-label={m(gatewayKeyLabel)}
            placeholder={m(gatewayKeyLabel)}
            autoFocus
            disabled={busy}
          />
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={cancel}>
              {gt("Cancel")}
            </Button>
            <Button type="submit" size="sm" disabled={busy}>
              {gt("Save key")}
            </Button>
          </div>
        </form>
      ) : action === "clear" ? (
        <GatewayClearKeyConfirmation
          environmentLabel={target.environmentLabel}
          vendor={preset.vendor}
          presets={presets.filter((row) => row.vendor === preset.vendor)}
          busy={busy}
          onCancel={cancel}
          onConfirm={() => void submit({ operation: "clearVendorKey", vendor: preset.vendor })}
        />
      ) : (
        <div className="space-y-2 text-sm [overflow-wrap:anywhere]">
          <p className="font-medium">
            {gt("Remove {preset} from {environment}?", {
              preset: preset.label,
              environment: target.environmentLabel,
            })}
          </p>
          <p className="text-muted-foreground">{m(gatewayRemoveMessage)}</p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button size="sm" variant="outline" autoFocus disabled={busy} onClick={cancel}>
              {gt("Cancel")}
            </Button>
            <Button
              size="sm"
              variant="destructive"
              disabled={busy}
              onClick={() =>
                void submit({ operation: "removePreset", instanceId: preset.instanceId })
              }
            >
              {gt("Remove preset")}
            </Button>
          </div>
        </div>
      )}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {m(error)}
        </p>
      ) : null}
    </div>
  );
}

export function ModelGatewayPresetCreateForm(props: {
  readonly target: Target;
  readonly presets: readonly GatewayPresetRow[];
  readonly harnesses: readonly GatewayHarness[];
  readonly onCreated: (instanceId: ProviderInstanceId, harness: GatewayHarness) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  if (props.target.access !== "editable" || props.harnesses.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        {props.target.access === "editable"
          ? gt("This environment's policy does not allow gateway presets.")
          : m(
              props.target.access === "unsupported"
                ? gatewayUnsupportedMessage
                : gatewayReadOnlyMessage,
            )}
      </p>
    );
  }
  return <GatewayCreateFields key={props.target.environmentId} {...props} />;
}

function GatewayCreateFields({
  target,
  presets,
  harnesses,
  onCreated,
}: Parameters<typeof ModelGatewayPresetCreateForm>[0]) {
  const gt = useGT();
  const m = useMessages();
  const [chosenHarness, setHarness] = useState<GatewayHarness>();
  const harness =
    chosenHarness && harnesses.includes(chosenHarness) ? chosenHarness : harnesses[0]!;
  const [vendor, setVendor] = useState<GatewayPreset>("kimi");
  const [step, setStep] = useState<GatewaySetupStep>("create");
  const keyInput = useRef<HTMLInputElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const { busy, error, setError, run } = usePresetWrite(target.environmentId);
  const keyConfigured = gatewayVendorKeyConfigured(presets, vendor, target.configuredVendors);
  const showKey = gatewaySetupShowsKey(step, keyConfigured);

  function changeStep(next: typeof step) {
    setError(undefined);
    setStep(next);
  }

  async function save() {
    if (busy) return;
    const field = keyInput.current;
    const key = takeGatewayKey(
      field?.value ?? "",
      () => {
        if (field) field.value = "";
      },
      step === "replace",
    );
    if ("error" in key) {
      setError(key.error);
      return;
    }
    const mutation = gatewaySetupMutation(harness, vendor, step, key.key);
    if (!mutation) return;
    const result = await run(mutation);
    if (form.current === null) return;
    if (result?.kind === "failure" && result.reason === "key-already-configured") {
      setStep("conflict");
    } else if (result?.kind === "success") {
      if (mutation.operation === "replaceVendorKey") setStep("reuse");
      else if (result.value.instanceId) onCreated(result.value.instanceId, harness);
    }
  }

  return (
    <form
      ref={form}
      className="grid min-w-0 gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <Select
          value={harness}
          disabled={busy}
          onValueChange={(value) => {
            const next = harnesses.find((entry) => entry === value);
            if (!next || next === harness) return;
            setHarness(next);
            changeStep("create");
          }}
        >
          <SelectTrigger aria-label={gt("Harness")}>
            <SelectValue>{gatewayHarnessNames[harness]}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {harnesses.map((entry) => (
              <SelectItem key={entry} value={entry}>
                {gatewayHarnessNames[entry]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Select
          value={vendor}
          disabled={busy}
          onValueChange={(value) => {
            const next = gatewayVendors.find((entry) => entry === value);
            if (!next || next === vendor) return;
            setVendor(next);
            changeStep("create");
          }}
        >
          <SelectTrigger aria-label={gt("Vendor")}>
            <SelectValue>{gatewayVendorNames[vendor]}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {gatewayVendors.map((entry) => (
              <SelectItem key={entry} value={entry}>
                {gatewayVendorNames[entry]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      <p className="text-sm text-muted-foreground">
        {m(gatewayCapabilitiesMessage)} {m(gatewayLimitsMessage)}
      </p>
      <GatewayKeyNotice environmentLabel={target.environmentLabel} />
      {keyConfigured === true ? <p className="text-sm">{m(gatewayKeySetMessage)}</p> : null}
      {showKey ? (
        <div className="space-y-2">
          <ProviderEndpointCredentialInput
            nativeInput
            key={JSON.stringify([harness, vendor, step])}
            ref={keyInput}
            aria-label={m(gatewayKeyLabel)}
            placeholder={m(gatewayKeyLabel)}
            autoFocus={step === "replace"}
            disabled={busy}
          />
          {step === "create" ? (
            <p className="text-xs text-muted-foreground">{m(gatewayOptionalKeyMessage)}</p>
          ) : null}
        </div>
      ) : null}
      {step === "reuse" ? (
        <p role="status" className="text-sm">
          {m(gatewayReplaceThenAddMessage)}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {m(error)}
        </p>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        {step === "conflict" ? (
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => changeStep("replace")}
            >
              {gt("Replace key")}
            </Button>
            <Button type="submit" size="sm" disabled={busy}>
              {gt("Use existing key")}
            </Button>
          </>
        ) : (
          <>
            {step === "replace" ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => changeStep("conflict")}
              >
                {gt("Back")}
              </Button>
            ) : null}
            <Button type="submit" size="sm" disabled={busy}>
              {step === "replace" ? gt("Save replacement key") : m(addGatewayPresetLabel)}
            </Button>
          </>
        )}
      </div>
    </form>
  );
}
