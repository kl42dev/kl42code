import { useAtomValue } from "@effect/atom-react";
import {
  providerEndpointMutation,
  providerEndpointSettingKeys,
  providerEndpointSourceLabels,
  readProviderEndpointSettings,
} from "@t3tools/client-runtime/provider-endpoint-settings";
import {
  isManagedSettingPath,
  parseProviderEndpointUrl,
  type ProviderEndpointStatus,
  type ServerProvider,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { TextInput, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListRow } from "../../components/ui/ListRow";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import type { SettingsTarget } from "./settings-environment-filter";

export function ProviderEndpointSettings({
  environment,
  provider,
  status,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
  readonly status: ProviderEndpointStatus;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, serverConfig } = environment;
  const { instanceId, driver } = provider;
  const instance = serverConfig.settings.providerInstances[instanceId] ?? { driver };
  const saved = readProviderEndpointSettings(instance);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(() => ({ ...saved, credential: "" }));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const allowed = useAtomValue(
    serverEnvironment.mutateProviderInstance.permissionAtom(environmentId),
  );
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
  const managed = providerEndpointSettingKeys.some(
    (key) =>
      isManagedSettingPath(
        serverConfig.managedPolicy,
        `providerInstances.${instanceId}.config.${key}`,
      ) ||
      serverConfig.managedPolicy?.limits?.providers?.lockedInstanceFields?.[driver]?.includes(
        `config.${key}`,
      ),
  );
  const disabled = !allowed || managed || pending;
  const inputClassName =
    "rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground";
  const name = provider.displayName ?? (driver === "claudeAgent" ? "Claude" : "Codex");

  async function save(action: "save" | "clearCredential" | "clearEndpoint") {
    if (disabled) return;
    if (
      action === "save" &&
      (draft.baseUrl.trim() || draft.credential.trim()) &&
      !parseProviderEndpointUrl(draft.baseUrl)
    ) {
      setError(gt("Enter an HTTP or HTTPS base URL without credentials, a query, or a fragment."));
      return;
    }
    setPending(true);
    setError(undefined);
    const result = await mutate({
      environmentId,
      input: {
        patch: {},
        providerInstanceMutation: providerEndpointMutation(instanceId, instance, draft, action),
      },
    });
    setPending(false);
    if (result._tag === "Success") {
      setDraft({ ...saved, credential: "" });
      setEditing(false);
    } else {
      setError(gt("Could not save the endpoint settings."));
    }
  }

  return (
    <View className="border-t border-border-subtle">
      <ListRow
        label={gt("{provider} endpoint", { provider: name })}
        description={`${status.hostname} · ${m(providerEndpointSourceLabels[status.source])}`}
        disabled={disabled}
        onPress={() => {
          setDraft({ ...saved, credential: "" });
          setError(undefined);
          setEditing((current) => !current);
        }}
      />
      {status.warning ? (
        <Text textRole="footnote" className="px-4 pb-2 text-foreground-muted">
          {gt("A wider setting overrides this instance's endpoint.")}
        </Text>
      ) : null}
      {editing ? (
        <View className="gap-2 px-4 py-3">
          <Text textRole="footnote">{gt("Base URL")}</Text>
          <TextInput
            accessibilityLabel={gt("Base URL")}
            className={inputClassName}
            placeholder="https://api.example.com/v1"
            placeholderTextColorClassName="accent-foreground-muted"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            editable={!disabled}
            value={draft.baseUrl}
            onChangeText={(baseUrl) => setDraft({ ...draft, baseUrl })}
          />
          <Text textRole="footnote">
            {saved.credentialSet ? gt("Credential set") : gt("No credential set")}
          </Text>
          <View className="flex-row flex-wrap gap-2">
            <ControlPill
              variant={draft.credentialKind === "apiKey" ? "primary" : "pill"}
              label={gt("API key")}
              disabled={disabled}
              onPress={() => setDraft({ ...draft, credentialKind: "apiKey" })}
            />
            <ControlPill
              variant={draft.credentialKind === "token" ? "primary" : "pill"}
              label={gt("Bearer token")}
              disabled={disabled}
              onPress={() => setDraft({ ...draft, credentialKind: "token" })}
            />
          </View>
          <TextInput
            accessibilityLabel={gt("New endpoint credential")}
            className={inputClassName}
            placeholder={saved.credentialSet ? gt("Replace credential") : gt("Enter credential")}
            placeholderTextColorClassName="accent-foreground-muted"
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
            editable={!disabled}
            value={draft.credential}
            onChangeText={(credential) => setDraft({ ...draft, credential })}
          />
          {saved.credentialSet ? (
            <ControlPill
              variant="pill"
              label={gt("Clear credential")}
              disabled={disabled}
              onPress={() => void save("clearCredential")}
            />
          ) : null}
          <SettingsSwitchRow
            label={gt("Ignore the machine's provider variables")}
            value={draft.ignoreMachineProviderVariables}
            disabled={disabled}
            onValueChange={(ignoreMachineProviderVariables) =>
              setDraft({ ...draft, ignoreMachineProviderVariables })
            }
          />
          <Text textRole="footnote" className="text-foreground-muted">
            {gt("Changes apply the next time a session starts.")}
          </Text>
          {error ? (
            <Text accessibilityRole="alert" className="text-danger-foreground">
              {error}
            </Text>
          ) : null}
          <View className="flex-row flex-wrap justify-end gap-2">
            {saved.baseUrl ? (
              <ControlPill
                variant="pill"
                label={gt("Clear endpoint")}
                disabled={disabled}
                onPress={() => void save("clearEndpoint")}
              />
            ) : null}
            <ControlPill
              variant="pill"
              label={gt("Cancel")}
              disabled={pending}
              onPress={() => {
                setDraft({ ...saved, credential: "" });
                setEditing(false);
              }}
            />
            <ControlPill
              variant="primary"
              label={gt("Save")}
              disabled={disabled}
              onPress={() => void save("save")}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}
