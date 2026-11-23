import { useAtomValue } from "@effect/atom-react";
import { isManagedSettingPath, type ServerProvider } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { TextInput, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListRow } from "../../components/ui/ListRow";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { SettingsTarget } from "./settings-environment-filter";

export function AgentConfigFolderSettings({
  environment,
  provider,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
}) {
  const gt = useGT();
  const { environmentId, serverConfig } = environment;
  const { instanceId, driver } = provider;
  const instance = serverConfig.settings.providerInstances[instanceId] ?? { driver };
  const config =
    instance.config !== null &&
    typeof instance.config === "object" &&
    !Array.isArray(instance.config)
      ? (instance.config as Record<string, unknown>)
      : {};
  const saved = typeof config.agentDirectory === "string" ? config.agentDirectory : "";
  const [draft, setDraft] = useState<string>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const allowed = useAtomValue(
    serverEnvironment.mutateProviderInstance.permissionAtom(environmentId),
  );
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, { reportFailure: false });
  const policy = serverConfig.managedPolicy;
  const locked =
    isManagedSettingPath(policy, `providerInstances.${instanceId}.config.agentDirectory`) ||
    policy?.limits?.providers?.lockedInstanceFields?.[driver]?.includes("config.agentDirectory");
  const disabled = !allowed || locked || pending;
  const label = gt("{provider} config folder", {
    provider: provider.displayName ?? (driver === "omp" ? "OMP" : "Pi"),
  });

  async function save() {
    if (draft === undefined || disabled) return;
    const configToSave = { ...config };
    if (draft.trim()) configToSave.agentDirectory = draft.trim();
    else delete configToSave.agentDirectory;
    setPending(true);
    setError(false);
    const result = await mutate({
      environmentId,
      input: {
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId,
          instance: { ...instance, config: configToSave },
        },
      },
    });
    setPending(false);
    if (result._tag === "Success") setDraft(undefined);
    else setError(true);
  }

  return (
    <View className="border-t border-border-subtle">
      <ListRow
        label={label}
        description={saved || gt("Default config folder")}
        disabled={disabled}
        onPress={() => {
          setDraft(draft === undefined ? saved : undefined);
          setError(false);
        }}
      />
      {draft === undefined ? null : (
        <View className="gap-2 px-4 py-3">
          <TextInput
            accessibilityLabel={label}
            className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
            placeholder={driver === "omp" ? "~/.omp/agent" : "~/.pi/agent"}
            placeholderTextColorClassName="accent-foreground-muted"
            autoCapitalize="none"
            autoCorrect={false}
            editable={!disabled}
            value={draft}
            onChangeText={setDraft}
          />
          <Text textRole="footnote" className="text-foreground-muted">
            {gt("Folder on the server for this instance's models, sign-in, and sessions.")}
          </Text>
          {error ? (
            <Text accessibilityRole="alert" className="text-danger-foreground">
              {gt("Could not save the config folder.")}
            </Text>
          ) : null}
          <View className="flex-row flex-wrap justify-end gap-2">
            <ControlPill
              variant="pill"
              label={gt("Cancel")}
              disabled={pending}
              onPress={() => setDraft(undefined)}
            />
            <ControlPill
              variant="primary"
              label={gt("Save")}
              disabled={disabled}
              onPress={() => void save()}
            />
          </View>
        </View>
      )}
    </View>
  );
}
