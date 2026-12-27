import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { isManagedSettingPath, type ServerProvider } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { ListRow } from "../../components/ui/ListRow";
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
  const gt = useGT();
  const navigation = useNavigation();
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance);
  const allowed = useAtomValue(
    serverEnvironment.mutateProviderInstance.permissionAtom(environment.environmentId),
  );
  const canReadConfiguration = useAtomValue(
    serverEnvironment.getOmpModelRoles.permissionAtom(environment.environmentId),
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
      {provider.enabled && canReadConfiguration ? (
        <ListRow
          icon="slider.horizontal.3"
          label={gt("Models and settings")}
          description={gt("Model roles and OMP's own settings, for this machine or a project.")}
          onPress={() =>
            navigation.navigate("SettingsOmp", {
              environmentId: environment.environmentId,
              instanceId: provider.instanceId,
            })
          }
        />
      ) : null}
      <Text className="px-4 text-sm text-foreground-muted">
        {gt(
          "{installation} · {signIn}. Binary path, launch arguments and custom models are configured in web or desktop Settings.",
          {
            installation: provider.installed
              ? gt("Installed")
              : gt("Not installed on this machine"),
            signIn:
              provider.auth.status === "authenticated"
                ? gt("Signed in")
                : gt("Sign in with OMP on this machine"),
          },
        )}
      </Text>
    </View>
  );
}
