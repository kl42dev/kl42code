import { useAtomValue } from "@effect/atom-react";
import {
  addGatewayPresetLabel,
  availableGatewayHarnesses,
  gatewayCapabilitiesMessage,
  gatewayClearImpactMessage,
  gatewayClearMessage,
  gatewayEndpointLabel,
  gatewayHarnessNames,
  gatewayKeyMissingMessage,
  gatewayKeyProtectionMessage,
  gatewayKeySetMessage,
  gatewayKeyStorageMessage,
  gatewayLimitsMessage,
  gatewayMutationResult,
  gatewayOptionalKeyMessage,
  gatewayPresetRows,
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
  modelGatewaySettingsAccess,
  type GatewayHarness,
  type GatewayPresetRow,
  type GatewaySetupStep,
} from "@t3tools/client-runtime/model-gateway-settings";
import type { GatewayMutation, GatewayPreset, ServerProvider } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState, type ComponentRef } from "react";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { GatewayKeyField } from "./components/GatewayKeyField";
import type { SettingsTarget } from "./settings-environment-filter";

function usePresetWrite(environment: SettingsTarget) {
  const configure = useAtomCommand(serverEnvironment.configureModelGateway, {
    reportFailure: false,
    reportDefect: false,
  });
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (input: GatewayMutation) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(undefined);
    const result = gatewayMutationResult(
      await configure({ environmentId: environment.environmentId, input }),
    );
    running.current = false;
    setBusy(false);
    if (result.kind === "failure") setError(result.message);
    return result;
  };
  return { busy, error, setError, run };
}

function GatewayKeyNotice({ environment }: { readonly environment: SettingsTarget }) {
  const m = useMessages();
  return (
    <>
      <Text textRole="footnote" className="text-foreground-muted">
        {m(gatewayKeyStorageMessage, { environment: environment.label })}
      </Text>
      <Text textRole="footnote" className="text-foreground-muted">
        {m(gatewayKeyProtectionMessage)}
      </Text>
    </>
  );
}

type Editor =
  | { readonly kind: "create" }
  | {
      readonly kind: "key" | "clear" | "remove";
      readonly instanceId: GatewayPresetRow["instanceId"];
    };

export function ModelGatewayPresetSettings({
  environment,
  providers,
  editorActive,
  onOpenEditor,
  onRevealPreset,
}: {
  readonly environment: SettingsTarget;
  readonly providers: readonly ServerProvider[];
  readonly editorActive: boolean;
  readonly onOpenEditor: () => void;
  readonly onRevealPreset: (card: ComponentRef<typeof View>) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const allowed = useAtomValue(
    serverEnvironment.configureModelGateway.permissionAtom(environment.environmentId),
  );
  const access = modelGatewaySettingsAccess(
    environment.serverConfig.environment.capabilities,
    allowed,
  );
  const presets = gatewayPresetRows(environment.serverConfig.settings.providerInstances, providers);
  const harnesses = availableGatewayHarnesses(environment.serverConfig.managedPolicy);
  const presetCards = useRef(new Map<GatewayPresetRow["instanceId"], ComponentRef<typeof View>>());
  const [editor, setEditor] = useState<Editor | null>(null);
  const { busy, error, setError, run } = usePresetWrite(environment);
  const editing = editorActive && access === "editable" ? editor : null;

  function open(next: Editor | null) {
    if (busy) return;
    setError(undefined);
    setEditor(next);
    if (next !== null) onOpenEditor();
  }

  async function submit(input: GatewayMutation) {
    const result = await run(input);
    if (result?.kind === "success") setEditor(null);
  }

  return (
    <View className="gap-3 border-t border-border-subtle px-4 py-4">
      <Text className="font-t3-semibold text-foreground">{m(gatewayPresetsTitle)}</Text>
      <Text textRole="footnote" className="text-foreground-muted">
        {gt("Gateway presets on {environment}", { environment: environment.label })}
      </Text>
      {access !== "editable" ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {m(access === "unsupported" ? gatewayUnsupportedMessage : gatewayReadOnlyMessage)}
        </Text>
      ) : harnesses.length === 0 ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {gt("This environment's policy does not allow gateway presets.")}
        </Text>
      ) : editing?.kind !== "create" ? (
        <View className="flex-row flex-wrap">
          <ControlPill
            variant="pill"
            label={m(addGatewayPresetLabel)}
            disabled={busy}
            onPress={() => open({ kind: "create" })}
          />
        </View>
      ) : (
        <GatewayCreateForm
          environment={environment}
          presets={presets}
          harnesses={harnesses}
          onClose={() => setEditor((current) => (current === editing ? null : current))}
        />
      )}
      {gatewayVendorRows(presets).map(({ vendor, keyConfigured, presets: vendorPresets }) => (
        <View key={vendor} className="gap-1 border-t border-border-subtle pt-3">
          <Text className="font-t3-medium text-foreground">{gatewayVendorNames[vendor]}</Text>
          <Text textRole="footnote" className="text-foreground-muted">
            {m(gatewayVendorKeyStatusMessage(keyConfigured))}
          </Text>
          {vendorPresets.map((preset) => (
            <ListActionRow
              key={preset.instanceId}
              label={preset.label}
              description={m(gatewayPresetStatusMessage(preset))}
              onPress={() => {
                if (
                  editor &&
                  (editor.kind === "create" || editor.instanceId !== preset.instanceId)
                ) {
                  open(null);
                }
                const card = presetCards.current.get(preset.instanceId);
                if (card) onRevealPreset(card);
              }}
            />
          ))}
        </View>
      ))}
      {presets.map((preset) => {
        const keyConfigured = gatewayVendorKeyConfigured(presets, preset.vendor);
        const action =
          editing?.kind !== "create" && editing?.instanceId === preset.instanceId
            ? editing.kind
            : null;
        return (
          <View
            key={preset.instanceId}
            collapsable={false}
            ref={(card) => {
              if (card) presetCards.current.set(preset.instanceId, card);
              else presetCards.current.delete(preset.instanceId);
            }}
            className="gap-2 border-t border-border-subtle pt-3"
          >
            <Text className="font-t3-medium text-foreground">{preset.label}</Text>
            <Text textRole="footnote" className="text-foreground-muted">
              {m(gatewayEndpointLabel)} · {m(gatewayPresetStatusMessage(preset))}
            </Text>
            <Text textRole="footnote" className="text-foreground-muted">
              {m(gatewayCapabilitiesMessage)} {m(gatewayLimitsMessage)}
            </Text>
            {keyConfigured !== undefined ? (
              <Text textRole="footnote" className="text-foreground-muted">
                {m(keyConfigured ? gatewayKeySetMessage : gatewayKeyMissingMessage)}
              </Text>
            ) : null}
            {access === "editable" && action === null ? (
              <View className="flex-row flex-wrap gap-2">
                <ControlPill
                  variant="pill"
                  label={preset.enabled ? gt("Disable preset") : gt("Enable preset")}
                  disabled={busy}
                  onPress={() => {
                    setEditor(null);
                    void submit({
                      operation: "setPresetEnabled",
                      instanceId: preset.instanceId,
                      enabled: !preset.enabled,
                    });
                  }}
                />
                <ControlPill
                  variant="pill"
                  label={keyConfigured ? gt("Replace key") : gt("Add key")}
                  disabled={busy}
                  onPress={() => open({ kind: "key", instanceId: preset.instanceId })}
                />
                {keyConfigured === true ? (
                  <ControlPill
                    variant="pill"
                    label={gt("Clear key")}
                    disabled={busy}
                    onPress={() => open({ kind: "clear", instanceId: preset.instanceId })}
                  />
                ) : null}
                <ControlPill
                  variant="pill"
                  label={gt("Remove preset")}
                  disabled={busy}
                  onPress={() => open({ kind: "remove", instanceId: preset.instanceId })}
                />
              </View>
            ) : action === "key" ? (
              <>
                <GatewayKeyNotice environment={environment} />
                <GatewayKeyField
                  actionLabel={gt("Save key")}
                  disabled={busy}
                  required
                  onInvalid={setError}
                  onSubmit={(key) => {
                    if (key !== undefined)
                      void submit({ operation: "replaceVendorKey", vendor: preset.vendor, key });
                  }}
                />
              </>
            ) : action !== null ? (
              <>
                <Text className="font-t3-medium text-foreground">
                  {action === "clear"
                    ? m(gatewayClearMessage, {
                        vendor: gatewayVendorNames[preset.vendor],
                        environment: environment.label,
                      })
                    : gt("Remove {preset} from {environment}?", {
                        preset: preset.label,
                        environment: environment.label,
                      })}
                </Text>
                <Text textRole="footnote" className="text-foreground-muted">
                  {m(action === "clear" ? gatewayClearImpactMessage : gatewayRemoveMessage)}
                </Text>
                {action === "clear"
                  ? presets
                      .filter((row) => row.vendor === preset.vendor)
                      .map((row) => (
                        <Text
                          key={row.instanceId}
                          textRole="footnote"
                          className="text-foreground-muted"
                        >
                          {row.label}
                        </Text>
                      ))
                  : null}
                <View className="flex-row flex-wrap justify-end">
                  <ControlPill
                    variant="pill"
                    label={action === "clear" ? gt("Clear key") : gt("Remove preset")}
                    disabled={busy}
                    onPress={() =>
                      void submit(
                        action === "clear"
                          ? { operation: "clearVendorKey", vendor: preset.vendor }
                          : { operation: "removePreset", instanceId: preset.instanceId },
                      )
                    }
                  />
                </View>
              </>
            ) : null}
            {action !== null ? (
              <View className="flex-row flex-wrap justify-end">
                <ControlPill
                  variant="pill"
                  label={gt("Cancel")}
                  disabled={busy}
                  onPress={() => open(null)}
                />
              </View>
            ) : null}
          </View>
        );
      })}
      {error ? (
        <Text accessibilityRole="alert" className="text-danger-foreground">
          {m(error)}
        </Text>
      ) : null}
    </View>
  );
}

function GatewayCreateForm({
  environment,
  presets,
  harnesses,
  onClose,
}: {
  readonly environment: SettingsTarget;
  readonly presets: readonly GatewayPresetRow[];
  readonly harnesses: readonly GatewayHarness[];
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [selectedHarness, setHarness] = useState<GatewayHarness>();
  const harness =
    selectedHarness && harnesses.includes(selectedHarness) ? selectedHarness : harnesses[0]!;
  const [vendor, setVendor] = useState<GatewayPreset>("kimi");
  const [step, setStep] = useState<GatewaySetupStep>("create");
  const { busy, error, setError, run } = usePresetWrite(environment);
  const keyConfigured = gatewayVendorKeyConfigured(presets, vendor);
  const showKey = gatewaySetupShowsKey(step, keyConfigured);

  function changeStep(next: typeof step) {
    setError(undefined);
    setStep(next);
  }

  async function save(key?: Extract<GatewayMutation, { operation: "createPreset" }>["key"]) {
    if (busy) return;
    const mutation = gatewaySetupMutation(harness, vendor, step, key);
    if (!mutation) return;
    const result = await run(mutation);
    if (result?.kind === "failure" && result.reason === "key-already-configured")
      setStep("conflict");
    else if (result?.kind === "success") {
      if (mutation.operation === "replaceVendorKey") setStep("reuse");
      else onClose();
    }
  }

  return (
    <View className="gap-2">
      <Text textRole="footnote">{gt("Harness")}</Text>
      <View className="flex-row flex-wrap gap-2">
        {harnesses.map((entry) => (
          <ControlPill
            key={entry}
            variant={entry === harness ? "primary" : "pill"}
            label={gatewayHarnessNames[entry]}
            disabled={busy}
            onPress={() => {
              if (harness === entry) return;
              setHarness(entry);
              changeStep("create");
            }}
          />
        ))}
      </View>
      <Text textRole="footnote">{gt("Vendor")}</Text>
      <View className="flex-row flex-wrap gap-2">
        {gatewayVendors.map((entry) => (
          <ControlPill
            key={entry}
            variant={entry === vendor ? "primary" : "pill"}
            label={gatewayVendorNames[entry]}
            disabled={busy}
            onPress={() => {
              if (vendor === entry) return;
              setVendor(entry);
              changeStep("create");
            }}
          />
        ))}
      </View>
      <Text textRole="footnote" className="text-foreground-muted">
        {m(gatewayCapabilitiesMessage)} {m(gatewayLimitsMessage)}
      </Text>
      <GatewayKeyNotice environment={environment} />
      {keyConfigured === true ? <Text textRole="footnote">{m(gatewayKeySetMessage)}</Text> : null}
      {step === "reuse" ? <Text textRole="footnote">{m(gatewayReplaceThenAddMessage)}</Text> : null}
      {error ? (
        <Text accessibilityRole="alert" className="text-danger-foreground">
          {m(error)}
        </Text>
      ) : null}
      {showKey ? (
        <>
          {step === "create" ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {m(gatewayOptionalKeyMessage)}
            </Text>
          ) : null}
          <GatewayKeyField
            key={JSON.stringify([harness, vendor, step])}
            actionLabel={step === "replace" ? gt("Save replacement key") : m(addGatewayPresetLabel)}
            disabled={busy}
            required={step === "replace"}
            onInvalid={setError}
            onSubmit={(key) => void save(key)}
          />
        </>
      ) : (
        <View className="flex-row flex-wrap justify-end gap-2">
          {step === "conflict" ? (
            <ControlPill
              variant="pill"
              label={gt("Replace key")}
              disabled={busy}
              onPress={() => changeStep("replace")}
            />
          ) : null}
          <ControlPill
            variant="primary"
            label={step === "conflict" ? gt("Use existing key") : m(addGatewayPresetLabel)}
            disabled={busy}
            onPress={() => void save()}
          />
        </View>
      )}
      <View className="flex-row flex-wrap justify-end gap-2">
        {step === "replace" ? (
          <ControlPill
            variant="pill"
            label={gt("Back")}
            disabled={busy}
            onPress={() => changeStep("conflict")}
          />
        ) : null}
        <ControlPill variant="pill" label={gt("Cancel")} disabled={busy} onPress={onClose} />
      </View>
    </View>
  );
}
