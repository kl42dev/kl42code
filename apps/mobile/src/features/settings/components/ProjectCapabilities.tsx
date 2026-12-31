import { checkoutPromptsAtom } from "@t3tools/client-runtime/state/libraryCheckout";
import { library } from "../../../state/library";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { projectCapabilityProviders } from "@t3tools/client-runtime/providerSkills";
import { resolveSkillsPins } from "@t3tools/client-runtime/skillsManager";
import type { EnvironmentId, ProjectId, ServerProvider } from "@t3tools/contracts";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { Menu } from "../../../components/ui/Menu";
import { I18nProvider } from "../../../i18n/I18nProvider";
import { useEnvironments } from "../../../state/environments";
import { serverEnvironment } from "../../../state/server";
import { LibraryCheckoutPin } from "./LibraryCheckoutPin";
import { NativeCapabilityInventory } from "./NativeCapabilityInventory";
import { ProjectLibrary } from "./ProjectLibrary";
import { SettingsSection } from "./SettingsSection";

interface ProjectCapabilitiesProps {
  readonly members: ReadonlyArray<{
    readonly id: ProjectId;
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
  }>;
}

export function ProjectCapabilities(props: ProjectCapabilitiesProps) {
  return (
    <I18nProvider>
      <TranslatedProjectCapabilities {...props} />
    </I18nProvider>
  );
}

function TranslatedProjectCapabilities({ members }: ProjectCapabilitiesProps) {
  const gt = useGT();
  const { environments } = useEnvironments();
  return (
    <SettingsSection title={gt("Agent capabilities")}>
      <Text className="px-4 py-3 text-sm text-foreground-muted">
        {gt("Inspect skills, Library selections, and native capabilities for this project.")}
      </Text>
      {members.map((member) => {
        const environment = environments.find(
          (entry) => entry.environmentId === member.environmentId,
        );
        const sameEnvProjectIds = members
          .filter((candidate) => candidate.environmentId === member.environmentId)
          .map((candidate) => candidate.id);
        return (
          <CheckoutCapabilities
            key={`${member.environmentId}:${member.workspaceRoot}`}
            projectId={member.id}
            environmentId={member.environmentId}
            cwd={member.workspaceRoot}
            label={environment?.label ?? member.environmentId}
            connected={environment?.connection.phase === "connected"}
            sameEnvProjectIds={sameEnvProjectIds}
          />
        );
      })}
    </SettingsSection>
  );
}

function CheckoutCapabilities({
  projectId,
  environmentId,
  cwd,
  label,
  connected,
  sameEnvProjectIds,
}: {
  readonly projectId: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly label: string;
  readonly connected: boolean;
  readonly sameEnvProjectIds: readonly ProjectId[];
}) {
  const gt = useGT();
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const options = projectCapabilityProviders(providers);
  const [selection, setSelection] = useState<string | null>(null);
  const selected =
    options.find((option) => option.key === selection) ??
    options.find((option) => option.provider?.installed && option.provider.enabled) ??
    options[0];
  return (
    <View className="gap-3 border-t border-border-subtle p-4">
      <Text className="text-base font-t3-semibold text-foreground">{label}</Text>
      <Text selectable className="text-xs text-foreground-muted">
        {cwd}
      </Text>
      {selected ? (
        <Menu
          accessibilityLabel={gt("Provider instance")}
          actions={options.map((option) => ({
            id: option.key,
            title: option.provider ? `${option.label} · ${option.key}` : option.label,
            state: option.key === selected.key ? ("on" as const) : ("off" as const),
          }))}
          onPressAction={({ nativeEvent }) => setSelection(nativeEvent.event)}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Provider instance")}
            className="min-h-11 flex-row items-center justify-between gap-3 rounded-xl bg-card px-3 active:opacity-70"
          >
            <Text className="shrink text-sm text-foreground">{selected.label}</Text>
            <SymbolView name="chevron.down" size={14} tintColorClassName="accent-chevron" />
          </Pressable>
        </Menu>
      ) : null}
      <ProjectLibrary
        key={`${environmentId}:${projectId}`}
        environmentId={environmentId}
        projectId={projectId}
        connected={connected}
      />
      <LibraryCheckoutPin
        key={`pin:${environmentId}:${projectId}`}
        environmentId={environmentId}
        projectId={projectId}
        connected={connected}
      />
      {!connected && selected ? (
        <Text className="text-sm text-foreground-muted">
          {gt("Environment disconnected. Showing last reported information.")}
        </Text>
      ) : null}
      {selected?.provider ? (
        <ProviderCapabilities
          key={selected.key}
          environmentId={environmentId}
          projectId={projectId}
          cwd={cwd}
          provider={selected.provider}
          connected={connected}
          sameEnvProjectIds={sameEnvProjectIds}
        />
      ) : (
        <Text className="text-sm text-foreground-muted">
          {selected
            ? gt("This provider is not reported by the selected environment.")
            : gt("Waiting for provider information.")}
        </Text>
      )}
    </View>
  );
}

function ProviderCapabilities({
  environmentId,
  projectId,
  cwd,
  provider,
  connected,
  sameEnvProjectIds,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly cwd: string;
  readonly provider: ServerProvider;
  readonly connected: boolean;
  readonly sameEnvProjectIds: readonly ProjectId[];
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const checkout = useAtomValue(
    checkoutPromptsAtom(library.inspectCheckout, config, environmentId, projectId),
  );
  const pins = resolveSkillsPins(config?.settings, projectId, provider.driver, undefined, checkout);
  const paused = config?.settings.activePromptsEnabled === false;

  return (
    <View className="gap-3">
      <Text className="text-sm text-foreground-muted">
        {provider.availability === "unavailable"
          ? gt("Provider unavailable")
          : !provider.installed
            ? gt("Not installed")
            : !provider.enabled
              ? gt("Provider disabled")
              : gt("Provider installed")}
        {provider.version ? ` · ${provider.version}` : ""}
      </Text>
      <View className="gap-2 border-t border-border-subtle pt-3">
        <Text className="text-sm font-t3-semibold text-foreground">{gt("Skills")}</Text>
        <Text className="text-xs text-foreground-muted">
          {pins.unavailable
            ? pins.effective.length > 0
              ? [
                  gt(
                    "{count, plural, one {{count} active skill pin} other {{count} active skill pins}}",
                    {
                      count: pins.effective.length,
                    },
                  ),
                  gt("Unavailable"),
                ].join(" · ")
              : gt("Unavailable")
            : paused && pins.configured.length > 0
              ? gt(
                  "{count, plural, one {{count} pinned skill (paused)} other {{count} pinned skills (paused)}}",
                  {
                    count: pins.configured.length,
                  },
                )
              : pins.effective.length > 0
                ? gt(
                    "{count, plural, one {{count} active skill pin} other {{count} active skill pins}}",
                    {
                      count: pins.effective.length,
                    },
                  )
                : gt("Browse inventory, Local Library, Connect spaces, and harness pin overrides.")}
        </Text>
        {pins.fromCheckout ? (
          <Text>
            {T3_PROJECT_FILE_NAME} · {pins.configured.join(", ")}
          </Text>
        ) : null}
        {pins.automatic?.length ? (
          <Text>
            {gt("Instructions")} · {pins.automatic.join(", ")}
          </Text>
        ) : null}
        <Button
          size="compact"
          tone="secondary"
          label={gt("Open Skills")}
          onPress={() =>
            navigation.navigate("Skills", {
              environmentId,
              savedThreadId: null,
              draftProjectId: projectId,
              isScratch: false,
              requestedTab: "project",
              requestedDriver: provider.driver,
              ...(sameEnvProjectIds.length > 1 ? { groupProjectIds: sameEnvProjectIds } : {}),
            })
          }
        />
      </View>
      <NativeCapabilityInventory
        environmentId={environmentId}
        projectId={projectId}
        cwd={cwd}
        provider={provider}
        connected={connected}
      />
    </View>
  );
}
