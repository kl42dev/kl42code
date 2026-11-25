import {
  canConfigurePiDurable,
  canRemoveManagedProvider,
  canStopManagedHost,
  getPiDurableConfig,
  isManagedHostStopPending,
  managedHostPresentation,
  managedHostRecoveryTarget,
  managedHostSettingsDescription,
  managedHostStopError,
  parsePiDurableModelConfig,
  piDurableInstanceConfig,
  PI_DURABLE_DRIVER,
  settleManagedHostStop,
  showsPiDurableInstance,
  type ManagedHostStopState,
} from "@t3tools/client-runtime/managed-provider-host";
import {
  deriveAvailableInstanceId,
  deriveInstanceId,
} from "@t3tools/client-runtime/provider-instance-ids";
import {
  configuredSecretSources,
  secretRequestReference,
} from "@t3tools/client-runtime/secret-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  isManagedSettingPath,
  isSecretReference,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  type ProviderInstanceConfig,
  type ProviderInstanceMutation,
  type SecretProviderId,
  type ServerProvider,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { TextInput, View } from "react-native";
import { ProviderIcon } from "../../components/ProviderIcon";
import { RetryProviderHostRecoveryButton } from "../../components/RetryProviderHostRecoveryButton";
import { AppText as Text } from "../../components/ui/AppText";
import { Chip } from "../../components/ui/Chip";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import type { SettingsTarget } from "./settings-environment-filter";

export function PiDurableProviderSettings({
  environment,
  providers,
}: {
  readonly environment: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const canConfigure = canConfigurePiDurable(
    environment.serverConfig.environment.capabilities,
    environment.serverConfig.managedPolicy,
  );
  const canManage = useAtomValue(
    serverEnvironment.mutateProviderInstance.permissionAtom(environment.environmentId),
  );
  return (
    <>
      {providers
        .filter(
          (provider) =>
            provider.driver === PI_DURABLE_DRIVER && showsPiDurableInstance(canConfigure, provider),
        )
        .map((provider) => (
          <PiDurableProviderRow
            key={JSON.stringify([environment.environmentId, provider.instanceId])}
            provider={provider}
            environment={environment}
            canConfigure={canConfigure && canManage}
          />
        ))}
      {canConfigure && canManage ? (
        <PiDurableProviderRow environment={environment} canConfigure />
      ) : null}
    </>
  );
}

function PiDurableProviderRow({
  environment,
  provider,
  canConfigure,
}: {
  readonly environment: SettingsTarget;
  readonly provider?: ServerProvider;
  readonly canConfigure: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const environmentId = environment.environmentId;
  const instances = environment.serverConfig.settings.providerInstances;
  const instanceId = provider?.instanceId;
  const instance = instanceId === undefined ? undefined : instances[instanceId];
  const enabled = instance !== undefined && resolveProviderInstanceEnabled(instance);
  const locked =
    instanceId !== undefined &&
    isManagedSettingPath(environment.serverConfig.managedPolicy, `providerInstances.${instanceId}`);
  const canStop = useAtomValue(serverEnvironment.stopProviderHost.permissionAtom(environmentId));
  const canRetry = useAtomValue(
    serverEnvironment.retryProviderHostRecovery.permissionAtom(environmentId),
  );
  const stop = useAtomCommand(serverEnvironment.stopProviderHost, { reportFailure: false });
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, { reportFailure: false });
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string>();
  const [stopState, setStopState] = useState<ManagedHostStopState>();
  const host = provider?.managedHost;
  const hostEpoch = host?.epoch;
  const retryTarget =
    host === undefined ? undefined : managedHostRecoveryTarget(host, { retryAllowed: canRetry });
  const hostRetryTarget =
    retryTarget !== undefined && instanceId !== undefined
      ? { ...retryTarget, instanceId }
      : undefined;
  const stoppableHost = host !== undefined && canStopManagedHost(host) ? host : undefined;
  const error =
    stopState?.status === "failed" && stopState.epoch === hostEpoch ? stopState.text : undefined;
  const stopping = isManagedHostStopPending(host, stopState);
  const stopAllowed = host !== undefined && canStopManagedHost(host) && canStop && !stopping;
  const display =
    host &&
    managedHostPresentation(
      stopping ? { ...host, phase: "stopping", countsKnown: false } : host,
      enabled,
      m,
    );
  const hostDescription = host ? managedHostSettingsDescription(host, stopping, m) : null;
  async function write(mutation: ProviderInstanceMutation) {
    if (saving || !canConfigure || locked) return false;
    setFormError(undefined);
    setSaving(true);
    const result = await mutate({
      environmentId,
      input: { patch: {}, providerInstanceMutation: mutation },
    });
    setSaving(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result))
      setFormError(gt("Could not save the provider settings."));
    return false;
  }
  async function stopHost() {
    const expectedEpoch = hostEpoch;
    if (!stopAllowed || expectedEpoch === undefined || instanceId === undefined) return;
    const request = { epoch: expectedEpoch, status: "pending" } as const;
    setStopState(request);
    const result = await stop({ environmentId, input: { instanceId, expectedEpoch } });
    const feedback =
      result._tag === "Success" && result.value.host.phase !== "recovery-required"
        ? ({ status: "acknowledged" } as const)
        : result._tag === "Failure" && !isAtomCommandInterrupted(result)
          ? ({
              status: "failed",
              text: managedHostStopError(squashAtomCommandFailure(result), m),
            } as const)
          : undefined;
    setStopState((current) => settleManagedHostStop(current, request, feedback));
  }
  return (
    <View className="gap-3 border-t border-border-subtle px-4 py-3">
      {provider ? (
        <>
          <View className="flex-row items-center gap-2">
            <ProviderIcon provider={provider.driver} />
            <Text textRole="body" className="min-w-0 flex-1 text-foreground">
              {provider.displayName ?? gt("Pi Durable")}
            </Text>
          </View>
          {display ? (
            <View className="gap-1">
              <Text accessibilityLiveRegion="polite" className="text-foreground">
                {gt("Host on {environment}", { environment: environment.label })} · {display.status}
              </Text>
              {(["reason", "counts", "queue", "removal", "versions"] as const).map((slot) =>
                display[slot] ? (
                  <Text key={slot} className="text-sm text-foreground-muted">
                    {display[slot]}
                  </Text>
                ) : null,
              )}
              {hostDescription !== null ? (
                <Text className="text-sm text-foreground-muted">{hostDescription}</Text>
              ) : null}
            </View>
          ) : null}
          {hostRetryTarget !== undefined || stoppableHost !== undefined ? (
            <View className="flex-row flex-wrap gap-2">
              {hostRetryTarget !== undefined ? (
                <RetryProviderHostRecoveryButton
                  key={hostRetryTarget.attemptId}
                  environmentId={environmentId}
                  target={hostRetryTarget}
                  disabled={stopping}
                />
              ) : null}
              {stoppableHost !== undefined ? (
                <ControlPill
                  variant="pill"
                  disabled={!stopAllowed}
                  label={
                    stopping
                      ? gt("Stopping")
                      : error || stoppableHost.reason === "stop-stalled"
                        ? gt("Retry stop")
                        : gt("Stop host")
                  }
                  onPress={() => void stopHost()}
                />
              ) : null}
            </View>
          ) : null}
          {error ? (
            <Text accessibilityRole="alert" className="text-danger-foreground">
              {error}
            </Text>
          ) : null}
        </>
      ) : null}
      {canConfigure && !locked && instance && instanceId !== undefined ? (
        <>
          <SettingsSwitchRow
            icon="terminal"
            label={gt("Enable Pi Durable")}
            value={enabled}
            disabled={saving}
            onValueChange={(next) => {
              void write({
                operation: "upsert",
                instanceId,
                instance: { ...instance, enabled: next },
              });
            }}
          />
          <ListActionRow
            label={gt("Edit Pi Durable settings")}
            onPress={() => setEditing(!editing)}
          />
          {canRemoveManagedProvider(provider) ? (
            <ListActionRow
              label={gt("Remove provider instance")}
              disabled={saving}
              onPress={() => void write({ operation: "remove", instanceId })}
            />
          ) : null}
        </>
      ) : null}
      {provider === undefined && !editing ? (
        <ListActionRow icon="plus" label={gt("Add Pi Durable")} onPress={() => setEditing(true)} />
      ) : null}
      {editing && canConfigure && !locked ? (
        <PiDurableEditor
          environment={environment}
          instance={instance}
          saving={saving}
          onCancel={() => setEditing(false)}
          onSave={(next) => {
            const id =
              instanceId ??
              ProviderInstanceId.make(
                deriveAvailableInstanceId(
                  (label) => deriveInstanceId(PI_DURABLE_DRIVER, label) || "piDurable_account",
                  next.displayName ?? "Account",
                  new Set(Object.keys(instances)),
                ),
              );
            void write({
              operation: instanceId === undefined ? "create" : "upsert",
              instanceId: id,
              instance: next,
            }).then((saved) => {
              if (saved) setEditing(false);
            });
          }}
        />
      ) : null}
      {formError ? (
        <Text accessibilityRole="alert" className="text-danger-foreground">
          {formError}
        </Text>
      ) : null}
    </View>
  );
}

function PiDurableEditor({
  environment,
  instance,
  saving,
  onSave,
  onCancel,
}: {
  readonly environment: SettingsTarget;
  readonly instance: ProviderInstanceConfig | undefined;
  readonly saving: boolean;
  readonly onSave: (instance: ProviderInstanceConfig) => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const config = getPiDurableConfig(instance?.config);
  const stored = isSecretReference(config.credential) ? config.credential : undefined;
  const sources = configuredSecretSources(environment.serverConfig.settings.secretProviders, m);
  const [name, setName] = useState(instance?.displayName ?? "");
  const [model, setModel] = useState(() => JSON.stringify(config.model, null, 2));
  const [fullAccessOptIn, setFullAccessOptIn] = useState(config.fullAccessOptIn === true);
  const [sourceId, setSourceId] = useState<SecretProviderId | undefined>(
    stored?.provider ?? sources[0]?.id,
  );
  const [reference, setReference] = useState(stored?.reference ?? "");
  const source = sources.find((candidate) => candidate.id === sourceId);
  const credential = source === undefined ? stored : secretRequestReference(source, reference);
  const parsed = parsePiDurableModelConfig(model);
  const formClass = "rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground";
  return (
    <View className="gap-3">
      <Text className="text-sm text-foreground-muted">
        {gt("Configure Pi Durable on {environment}", { environment: environment.label })}
      </Text>
      <TextInput
        className={formClass}
        editable={!saving}
        value={name}
        onChangeText={setName}
        accessibilityLabel={gt("Display name")}
        placeholder={gt("Display name")}
      />
      <Text className="text-sm text-foreground">{gt("Model configuration")}</Text>
      <TextInput
        className={formClass}
        multiline
        editable={!saving}
        value={model}
        onChangeText={setModel}
        autoCapitalize="none"
        autoCorrect={false}
        accessibilityLabel={gt("Model configuration")}
      />
      {Option.isNone(parsed) ? (
        <Text className="text-sm text-danger-foreground">
          {gt("Enter a valid Pi Durable model configuration.")}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap gap-2">
        {sources.map((candidate) => (
          <Chip
            key={candidate.id}
            label={candidate.label}
            selected={candidate.id === sourceId}
            size="small"
            disabled={saving}
            onPress={() => {
              setSourceId(candidate.id);
              setReference(candidate.id === stored?.provider ? stored.reference : "");
            }}
          />
        ))}
      </View>
      {source ? (
        <TextInput
          className={formClass}
          editable={!saving}
          value={reference}
          onChangeText={setReference}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="off"
          importantForAutofill="no"
          accessibilityLabel={gt("API key reference")}
          placeholder={source.referencePlaceholder}
        />
      ) : (
        <Text className="text-sm text-foreground-muted">
          {gt("Add a secret provider on this environment.")}
        </Text>
      )}
      <SettingsSwitchRow
        icon="terminal"
        label={gt("Allow Full access")}
        value={fullAccessOptIn}
        disabled={saving}
        onValueChange={setFullAccessOptIn}
      />
      <Text className="text-sm text-foreground-muted">
        {gt("Pi Durable currently requires Full access to start work.")}
      </Text>
      <View className="flex-row flex-wrap gap-2">
        <ControlPill variant="pill" label={gt("Cancel")} disabled={saving} onPress={onCancel} />
        <ControlPill
          variant="primary"
          label={gt("Save")}
          disabled={
            saving || Option.isNone(parsed) || (reference.trim() !== "" && credential === undefined)
          }
          onPress={() => {
            if (Option.isNone(parsed)) return;
            onSave({
              ...instance,
              driver: PI_DURABLE_DRIVER,
              enabled: instance !== undefined && resolveProviderInstanceEnabled(instance),
              displayName: name.trim() || gt("Pi Durable"),
              config: piDurableInstanceConfig(instance?.config, {
                model: parsed.value,
                fullAccessOptIn,
                ...(source === undefined && stored === undefined ? {} : { credential }),
              }),
            });
          }}
        />
      </View>
    </View>
  );
}
