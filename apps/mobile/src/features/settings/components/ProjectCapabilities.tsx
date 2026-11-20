import { ProjectLibrary } from "./ProjectLibrary";
import { LibraryCheckoutPin } from "./LibraryCheckoutPin";
import { useAtomValue } from "@effect/atom-react";
import {
  observedProjectSkills,
  projectCapabilityProviders,
  isProviderWorkspaceSnapshotScanning,
  type ProviderWorkspaceSnapshotRefreshState,
} from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentId, ProjectId, ServerProvider } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { Button } from "../../../components/ui/Button";
import { Menu } from "../../../components/ui/Menu";
import { I18nProvider } from "../../../i18n/I18nProvider";
import { useEnvironments } from "../../../state/environments";
import { providerWorkspaceSnapshotRefresh } from "../../../state/provider-workspace-snapshot-refresh";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsSection } from "./SettingsSection";

const idleScan = Atom.make<ProviderWorkspaceSnapshotRefreshState | undefined>(undefined);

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
        {gt(
          "Inspect skills already exposed to this project. Discovery does not prove that a running session has loaded them.",
        )}
      </Text>
      {members.map((member) => {
        const environment = environments.find(
          (entry) => entry.environmentId === member.environmentId,
        );
        return (
          <CheckoutCapabilities
            key={`${member.environmentId}:${member.workspaceRoot}`}
            projectId={member.id}
            environmentId={member.environmentId}
            cwd={member.workspaceRoot}
            label={environment?.label ?? member.environmentId}
            connected={environment?.connection.phase === "connected"}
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
}: {
  readonly projectId: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly label: string;
  readonly connected: boolean;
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
          cwd={cwd}
          provider={selected.provider}
          connected={connected}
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
  cwd,
  provider,
  connected,
}: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly provider: ServerProvider;
  readonly connected: boolean;
}) {
  const gt = useGT();
  const canRead = useAtomValue(serverEnvironment.refreshProviders.permissionAtom(environmentId));
  const available =
    provider.enabled && provider.installed && provider.availability !== "unavailable";
  const canScan = connected && canRead && available;
  const scan = useAtomValue(
    canScan
      ? providerWorkspaceSnapshotRefresh({ environmentId, instanceId: provider.instanceId, cwd })
      : idleScan,
  );
  const scanning = isProviderWorkspaceSnapshotScanning(scan);
  const refresh = useAtomCommand(serverEnvironment.refreshProviders, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [filter, setFilter] = useState("");
  const inventory = observedProjectSkills(provider, cwd);
  const skills = inventory.skills.filter(({ skill }) =>
    `${skill.name} ${skill.displayName ?? ""} ${skill.description ?? ""} ${skill.path}`
      .toLowerCase()
      .includes(filter.toLowerCase()),
  );
  const inspect = async () => {
    setPending(true);
    setFailed(false);
    const result = await refresh({
      environmentId,
      input: { instanceId: provider.instanceId, cwd, fresh: true },
    });
    setFailed(result._tag === "Failure");
    setPending(false);
  };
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
      <Button
        label={pending || scanning ? gt("Inspecting skills…") : gt("Refresh skills")}
        tone="secondary"
        disabled={!canScan || pending || scanning}
        onPress={() => void inspect()}
      />
      {connected && !canRead ? (
        <Text className="text-sm text-foreground-muted">
          {gt("This connection cannot inspect provider skills.")}
        </Text>
      ) : null}
      {failed ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {gt("Skill inspection failed. Last reported information is shown; try refreshing again.")}
        </Text>
      ) : null}
      <Text className="text-xs text-foreground-muted">
        {inventory.state === "observed"
          ? gt("Project discovery observed")
          : inventory.state === "pending"
            ? gt("Project discovery incomplete; provider catalog shown")
            : gt("Project discovery not yet observed; provider catalog shown")}
        {inventory.checkedAt ? ` · ${inventory.checkedAt}` : ""}
      </Text>
      {provider.driver === "omp" ? (
        <Text className="text-xs text-foreground-muted">
          {gt(
            "OMP reports skills through slash commands. Hidden or disabled skill commands may be absent; this is not a complete installation inventory.",
          )}
        </Text>
      ) : null}
      {inventory.skills.length > 0 ? (
        <AppTextInput
          accessibilityLabel={gt("Filter skills")}
          placeholder={gt("Filter skills")}
          value={filter}
          onChangeText={setFilter}
          autoCorrect={false}
          className="min-h-11 rounded-xl bg-card px-3 text-base text-foreground"
        />
      ) : null}
      {(["environment", "project", "provider"] as const).map((scope) => {
        const entries = skills.filter((entry) => entry.scope === scope);
        if (entries.length === 0) return null;
        return (
          <View key={scope} className="gap-3 border-t border-border-subtle pt-3">
            <Text className="text-sm font-t3-semibold text-foreground">
              {scope === "environment"
                ? gt("Environment skills")
                : scope === "project"
                  ? gt("Project skills")
                  : gt("Provider skills: scope unverified")}{" "}
              ({entries.length})
            </Text>
            {entries.map(({ skill, syntheticPath }) => (
              <View
                key={`${skill.path}:${skill.name}:${skill.scope ?? ""}:${skill.enabled}`}
                className="gap-1"
              >
                <Text className="text-sm font-t3-medium text-foreground">
                  {skill.displayName ?? skill.name} ·{" "}
                  {skill.enabled ? gt("Discovered") : gt("Disabled")}
                </Text>
                {skill.description ? (
                  <Text className="text-xs text-foreground-muted">{skill.description}</Text>
                ) : null}
                <Text selectable className="text-xs text-foreground-muted">
                  {skill.path}
                </Text>
                {syntheticPath ? (
                  <Text className="text-xs text-foreground-muted">
                    {gt("Synthetic identifier; file path and source scope are unverified.")}
                  </Text>
                ) : null}
                {skill.userInvocable === false ? (
                  <Text className="text-xs text-foreground-muted">
                    {gt("Agent invocation only")}
                  </Text>
                ) : skill.userInvocationOnly ? (
                  <Text className="text-xs text-foreground-muted">
                    {gt("User invocation only")}
                  </Text>
                ) : null}
              </View>
            ))}
          </View>
        );
      })}
      {skills.length === 0 ? (
        <Text className="text-sm text-foreground-muted">
          {filter
            ? gt("No matching skills.")
            : inventory.state === "observed"
              ? gt("No skills were reported for this project.")
              : gt("No verified skills to show. Project availability remains unverified.")}
        </Text>
      ) : null}
      <View className="gap-1 border-t border-border-subtle pt-3">
        <Text className="text-sm font-t3-semibold text-foreground">{gt("MCP and plugins")}</Text>
        <Text className="text-xs text-foreground-muted">
          {gt(
            "Observation unavailable. This view has no complete MCP or plugin inventory; configured entries and runtime activation are unverified.",
          )}
        </Text>
      </View>
    </View>
  );
}
