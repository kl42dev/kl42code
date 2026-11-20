import { ProjectLibrary } from "./ProjectLibrary";
import { LibraryCheckoutPin } from "./LibraryCheckoutPin";
import { useAtomValue } from "@effect/atom-react";
import {
  observedProjectSkills,
  projectCapabilityProviders,
} from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentId, ProjectId, ServerProvider } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useProviderWorkspaceSnapshotRefresh } from "../chat/useProviderWorkspaceSnapshotRefresh";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsSection } from "./settingsLayout";

export function ProjectCapabilities({
  members,
}: {
  readonly members: ReadonlyArray<{
    readonly id: ProjectId;
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
  }>;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  return (
    <SettingsSection title={gt("Agent capabilities")}>
      <p className="px-4 py-3 text-sm text-muted-foreground">
        {gt(
          "Inspect skills already exposed to this project. Discovery does not prove that a running session has loaded them.",
        )}
      </p>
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
    <div className="min-w-0 space-y-3 border-t border-border px-4 py-4">
      <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <p className="text-sm font-medium">{label}</p>
          <p className="break-all text-xs text-muted-foreground">{cwd}</p>
        </div>
        {selected ? (
          <div className="w-full sm:w-64 sm:shrink-0">
            <Select<string> value={selected.key} onValueChange={(value) => setSelection(value)}>
              <SelectTrigger aria-label={gt("Provider instance")}>
                <SelectValue>{selected.label}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {options.map((option) => (
                  <SelectItem key={option.key} value={option.key}>
                    {option.provider ? `${option.label} · ${option.key}` : option.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        ) : null}
      </div>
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
        <p className="text-sm text-muted-foreground">
          {gt("Environment disconnected. Showing last reported information.")}
        </p>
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
        <p className="text-sm text-muted-foreground">
          {selected
            ? gt("This provider is not reported by the selected environment.")
            : gt("Waiting for provider information.")}
        </p>
      )}
    </div>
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
  const { scanning } = useProviderWorkspaceSnapshotRefresh({
    environmentId: canScan ? environmentId : null,
    instanceId: provider.instanceId,
    gitCwd: cwd,
  });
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
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          {provider.availability === "unavailable"
            ? gt("Provider unavailable")
            : !provider.installed
              ? gt("Not installed")
              : !provider.enabled
                ? gt("Provider disabled")
                : gt("Provider installed")}
          {provider.version ? ` · ${provider.version}` : ""}
        </p>
        <Button
          size="sm"
          variant="outline"
          disabled={!canScan || pending || scanning}
          onClick={() => void inspect()}
        >
          {pending || scanning ? gt("Inspecting skills…") : gt("Refresh skills")}
        </Button>
      </div>
      {connected && !canRead ? (
        <p className="text-sm text-muted-foreground">
          {gt("This connection cannot inspect provider skills.")}
        </p>
      ) : null}
      {failed ? (
        <p role="alert" className="text-sm text-destructive">
          {gt("Skill inspection failed. Last reported information is shown; try refreshing again.")}
        </p>
      ) : null}
      <p className="text-xs text-muted-foreground">
        {inventory.state === "observed"
          ? gt("Project discovery observed")
          : inventory.state === "pending"
            ? gt("Project discovery incomplete; provider catalog shown")
            : gt("Project discovery not yet observed; provider catalog shown")}
        {inventory.checkedAt ? (
          <>
            {" "}
            · <time dateTime={inventory.checkedAt}>{inventory.checkedAt}</time>
          </>
        ) : null}
      </p>
      {provider.driver === "omp" ? (
        <p className="text-xs text-muted-foreground">
          {gt(
            "OMP reports skills through slash commands. Hidden or disabled skill commands may be absent; this is not a complete installation inventory.",
          )}
        </p>
      ) : null}
      {inventory.skills.length > 0 ? (
        <Input
          size="sm"
          aria-label={gt("Filter skills")}
          placeholder={gt("Filter skills")}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
      ) : null}
      {(["environment", "project", "provider"] as const).map((scope) => {
        const entries = skills.filter((entry) => entry.scope === scope);
        if (entries.length === 0) return null;
        return (
          <details key={scope} open className="rounded-lg border border-border p-3">
            <summary className="cursor-pointer text-sm font-medium">
              {scope === "environment"
                ? gt("Environment skills")
                : scope === "project"
                  ? gt("Project skills")
                  : gt("Provider skills: scope unverified")}{" "}
              ({entries.length})
            </summary>
            <ul className="mt-2 max-h-80 space-y-3 overflow-y-auto">
              {entries.map(({ skill, syntheticPath }) => (
                <li
                  key={`${skill.path}:${skill.name}:${skill.scope ?? ""}:${skill.enabled}`}
                  className="min-w-0 space-y-1 text-sm"
                >
                  <p className="break-words font-medium">
                    {skill.displayName ?? skill.name} ·{" "}
                    {skill.enabled ? gt("Discovered") : gt("Disabled")}
                  </p>
                  {skill.description ? (
                    <p className="break-words text-xs text-muted-foreground">{skill.description}</p>
                  ) : null}
                  <p className="break-all text-xs text-muted-foreground">{skill.path}</p>
                  {syntheticPath ? (
                    <p className="text-xs text-muted-foreground">
                      {gt("Synthetic identifier; file path and source scope are unverified.")}
                    </p>
                  ) : null}
                  {skill.userInvocable === false ? (
                    <p className="text-xs text-muted-foreground">{gt("Agent invocation only")}</p>
                  ) : skill.userInvocationOnly ? (
                    <p className="text-xs text-muted-foreground">{gt("User invocation only")}</p>
                  ) : null}
                </li>
              ))}
            </ul>
          </details>
        );
      })}
      {skills.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {filter
            ? gt("No matching skills.")
            : inventory.state === "observed"
              ? gt("No skills were reported for this project.")
              : gt("No verified skills to show. Project availability remains unverified.")}
        </p>
      ) : null}
      <div className="space-y-1 border-t border-border pt-3">
        <p className="text-sm font-medium">{gt("MCP and plugins")}</p>
        <p className="text-xs text-muted-foreground">
          {gt(
            "Observation unavailable. This view has no complete MCP or plugin inventory; configured entries and runtime activation are unverified.",
          )}
        </p>
      </div>
    </div>
  );
}
