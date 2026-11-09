import { useAtomValue } from "@effect/atom-react";
import { isManagedSettingPath, type ServerProvider } from "@t3tools/contracts";
import { useState } from "react";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import type { SettingsTarget } from "./settings-environment-filter";

export function OmpProviderSettings({
  environment,
  provider,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
}) {
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance);
  const allowed = useAtomValue(
    serverEnvironment.mutateProviderInstance.permissionAtom(environment.environmentId),
  );
  const [pending, setPending] = useState(false);
  const instance = environment.serverConfig.settings.providerInstances[provider.instanceId];
  const managed =
    isManagedSettingPath(
      environment.serverConfig.managedPolicy,
      `providerInstances.${provider.instanceId}`,
    ) ||
    isManagedSettingPath(
      environment.serverConfig.managedPolicy,
      `providerInstances.${provider.instanceId}.enabled`,
    );
  return (
    <View className="gap-2">
      <SettingsSwitchRow
        icon="terminal"
        label={provider.displayName ?? "OMP"}
        value={provider.enabled}
        disabled={!allowed || pending || managed}
        onValueChange={(enabled) => {
          setPending(true);
          void mutate({
            environmentId: environment.environmentId,
            input: {
              patch: {},
              providerInstanceMutation: {
                operation: "upsert",
                instanceId: provider.instanceId,
                instance: { ...instance, driver: provider.driver, enabled },
              },
            },
          }).finally(() => setPending(false));
        }}
      />
      <Text className="px-4 text-sm text-foreground-muted">
        {provider.installed ? "Installed" : "Not installed on this machine"} ·{" "}
        {provider.auth.status === "authenticated"
          ? "Signed in"
          : "Sign in with OMP on this machine"}
        . Binary path, launch arguments and custom models are configured in web or desktop Settings.
        Model and runtime options follow this server's capabilities.
      </Text>
    </View>
  );
}
