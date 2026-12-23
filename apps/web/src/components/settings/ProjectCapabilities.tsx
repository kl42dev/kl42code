import { NativeCapabilityInventory } from "./NativeCapabilityInventory";
import { ProjectLibrary } from "./ProjectLibrary";
import { LibraryCheckoutPin } from "./LibraryCheckoutPin";
import { useAtomValue } from "@effect/atom-react";
import { projectCapabilityProviders } from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentId, ProjectId, ServerProvider } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useState } from "react";

import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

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
  const searchableSetting = useSearchableSetting();
  const { environments } = useEnvironments();
  return (
    <SettingsSection id={searchableSetting("project-library").id} title={gt("Agent capabilities")}>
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
          <p className="text-xs wrap-anywhere text-muted-foreground">{cwd}</p>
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
      <Button
        size="sm"
        variant="outline"
        render={
          <Link
            to="/settings/skills"
            search={{
              project: undefined,
              checkout: undefined,
              machine: environmentId,
              tab: "project",
              draftProject: projectId,
              ...(selected?.provider
                ? {
                    driver: selected.provider.driver,
                    instance: selected.provider.instanceId,
                  }
                : {}),
            }}
          />
        }
      >
        {gt("Open Skills")}
      </Button>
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
          projectId={projectId}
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
  projectId,
  cwd,
  provider,
  connected,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly cwd: string;
  readonly provider: ServerProvider;
  readonly connected: boolean;
}) {
  const gt = useGT();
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
      </div>
      <NativeCapabilityInventory
        environmentId={environmentId}
        projectId={projectId}
        cwd={cwd}
        provider={provider}
        connected={connected}
      />
    </div>
  );
}
