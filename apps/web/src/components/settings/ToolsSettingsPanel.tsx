import { useAtomValue } from "@effect/atom-react";
import {
  EMPTY_MCP_SERVER_DRAFT,
  mcpServerDraftOf,
  type McpServerDraft,
} from "@t3tools/client-runtime/mcp-server-form";
import {
  mcpServerRows,
  mcpServersAccess,
  removeMcpServerPatch,
  saveMcpServerPatch,
  switchMcpServerPatch,
  type McpServerRow,
} from "@t3tools/client-runtime/tools-settings";
import {
  type AgentToolsMcpServer,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  isManagedSettingPath,
  mcpServerRefusalMessage,
  type ProjectId,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { mcpServerTransportSummary } from "@t3tools/shared/agentTools";
import { T, useGT, useMessages, Var } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import type { EnvironmentPresentation } from "../../state/environments";
import { useManagedPolicy } from "../../state/managedPolicy";
import { useIsTeamShare } from "../../state/presentation";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ManagedControl } from "../ManagedPolicy";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { McpServerDialog } from "./McpServerDialog";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

export function ToolsSettingsPanel() {
  const { scope, environment } = useSettingsScope();
  if (environment?.connection.phase !== "connected" || environment.serverConfig === null) {
    return (
      <McpServersNotice>
        <T>Connect an environment to manage the MCP servers its agents use.</T>
      </McpServersNotice>
    );
  }
  if (environment.serverConfig.environment.capabilities.mcpServers !== true) {
    return (
      <McpServersNotice>
        <T>
          Update T3 Code on <Var>{environment.label}</Var> to manage its MCP servers.
        </T>
      </McpServersNotice>
    );
  }
  const projects =
    scope.kind === "project" || scope.kind === "checkout"
      ? scope.members.filter((member) => member.environmentId === environment.environmentId)
      : null;
  if (projects !== null && projects.length !== 1) {
    return (
      <McpServersNotice>
        <T>Select one checkout of this project to manage its MCP servers.</T>
      </McpServersNotice>
    );
  }
  const projectId = projects?.[0]?.id ?? null;
  return (
    <SettingsPageContainer>
      <McpServersSection
        key={`${environment.environmentId}:${projectId}`}
        environment={environment}
        projectId={projectId}
      />
    </SettingsPageContainer>
  );
}

function McpServersNotice({ children }: { readonly children: ReactNode }) {
  const setting = useSearchableSetting();
  return (
    <SettingsPageContainer>
      <SettingsSection {...setting("mcp-servers")}>
        <p className="px-4 py-3 text-sm text-muted-foreground">{children}</p>
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function McpServersSection({
  environment,
  projectId,
}: {
  readonly environment: EnvironmentPresentation;
  readonly projectId: ProjectId | null;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = environment;
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const list = useEnvironmentQuery(
    serverEnvironment.agentTools({
      environmentId,
      input: projectId === null ? {} : { projectId },
    }),
    m,
  );
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const isTeamShare = useIsTeamShare(environmentId);
  const policy = useManagedPolicy(environmentId);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [dialog, setDialog] = useState<{
    readonly draft: McpServerDraft;
    readonly editing: McpServerRow | null;
  } | null>(null);

  const teamHostMessage = gt("MCP servers are off while this environment is shared with a team.");
  const disabledReason = isTeamShare
    ? teamHostMessage
    : list.data?.disabledReason === mcpServerRefusalMessage("team-host")
      ? teamHostMessage
      : list.data?.disabledReason;
  // Before the first answer nothing is editable; after a failed one the environment still decides.
  const access = mcpServersAccess({
    supported: true,
    canWriteSettings,
    canManageProviders,
    blocked: disabledReason !== undefined || (list.data === null && list.error === null),
  });
  if (settings === null || disabledReason !== undefined) {
    return (
      <SettingsSection {...setting("mcp-servers")}>
        <p role="status" className="px-4 py-3 text-sm text-muted-foreground">
          {disabledReason ?? <T>Loading MCP servers…</T>}
        </p>
      </SettingsSection>
    );
  }

  const rows = mcpServerRows(settings, projectId);
  const managedBy =
    policy === undefined
      ? undefined
      : gt("Managed by {organization}.", { organization: policy.organization });
  const lockedReason = (path: string) =>
    isManagedSettingPath(policy, path) ? managedBy : undefined;
  const addLocked = policy?.lockedSettings.includes("mcpServers") ? managedBy : undefined;
  const save = async (patch: ServerSettingsPatch): Promise<string | null> => {
    const result = await update({ environmentId, input: { patch } });
    return result._tag === "Failure" ? formatEnvironmentQueryError(result.cause, m) : null;
  };
  const saveRow = async (name: string, patch: ServerSettingsPatch) => {
    const message = await save(patch);
    if (message === null) return;
    toastManager.add({
      type: "error",
      title: gt("Couldn't change {server}", { server: name }),
      description: message,
    });
  };
  // A name only the environment uses is free: the project's own server replaces it there.
  const taken = new Set(
    rows.flatMap(({ name, source }) => (projectId === null || source === "project" ? [name] : [])),
  );
  const editing = dialog?.editing ?? null;

  return (
    <>
      <SettingsSection
        {...setting("mcp-servers")}
        headerAction={
          access === "manage" ? (
            <ManagedControl reason={addLocked}>
              <Button
                size="xs"
                variant="outline"
                onClick={() => setDialog({ draft: EMPTY_MCP_SERVER_DRAFT, editing: null })}
              >
                <PlusIcon className="size-3" aria-hidden />
                <T>Add server</T>
              </Button>
            </ManagedControl>
          ) : null
        }
      >
        <p className="px-4 pt-3 text-xs text-muted-foreground">
          {projectId === null ? (
            <T>
              Every agent on <Var>{environment.label}</Var> gets these in new sessions. Projects can
              add their own, and a thread can turn one on or off.
            </T>
          ) : (
            <T>
              New sessions in this project get these. Turn the environment's servers on or off here,
              or add ones only this project uses.
            </T>
          )}
        </p>
        {access === "read-only" && !(list.data === null && list.error === null) ? (
          <p className="px-4 pt-1 text-xs text-muted-foreground">
            <T>You can see these servers but not change them.</T>
          </p>
        ) : null}
        {list.error === null ? null : (
          <p role="alert" className="px-4 pt-1 text-xs text-destructive-foreground">
            {list.error}
          </p>
        )}
        {rows.length === 0 ? (
          <SettingsRow
            title={gt("No MCP servers")}
            description={gt("Add a command or a URL to give agents its tools.")}
          />
        ) : (
          rows.map((row) => (
            <McpServerSettingsRow
              key={row.name}
              row={row}
              settings={settings}
              projectId={projectId}
              status={list.data?.mcpServers.find(({ name }) => name === row.name)}
              canSwitch={access === "switch" || access === "manage"}
              canManage={access === "manage"}
              managed={lockedReason(`mcpServers.${row.name}`)}
              onEdit={() =>
                setDialog({
                  draft: mcpServerDraftOf(row.name, row.transport, row.eager),
                  editing: row,
                })
              }
              onSave={(patch) => void saveRow(row.name, patch)}
            />
          ))
        )}
      </SettingsSection>
      {dialog !== null && access === "manage" ? (
        <McpServerDialog
          initialDraft={dialog.draft}
          editing={editing !== null}
          projectScoped={projectId !== null}
          takenNames={editing === null ? taken : new Set()}
          removed={editing !== null && !taken.has(editing.name)}
          startupLocked={lockedReason("eagerMcpServers") !== undefined}
          onClose={() => setDialog(null)}
          onSave={(name, server) => {
            const enabled = rows.find((row) => row.name === editing?.name)?.enabled ?? true;
            return save(saveMcpServerPatch(settings, projectId, name, { ...server, enabled }));
          }}
        />
      ) : null}
    </>
  );
}

function McpServerSettingsRow({
  row,
  settings,
  projectId,
  status,
  canSwitch,
  canManage,
  managed,
  onEdit,
  onSave,
}: {
  readonly row: McpServerRow;
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly status: AgentToolsMcpServer | undefined;
  readonly canSwitch: boolean;
  readonly canManage: boolean;
  readonly managed: string | undefined;
  readonly onEdit: () => void;
  readonly onSave: (patch: ServerSettingsPatch) => void;
}) {
  const gt = useGT();
  const [confirming, setConfirming] = useState(false);
  const definedHere = projectId === null || row.source === "project";
  const remove = () => onSave(removeMcpServerPatch(settings, projectId, row.name));
  const source =
    projectId === null
      ? null
      : row.source === "project"
        ? gt("This project's own")
        : row.source === "switched"
          ? gt("From the environment, switched for this project")
          : gt("From the environment");
  const plainText = status?.plainTextCredentials ?? [];
  return (
    <>
      <SettingsRow
        title={<span className="min-w-0 wrap-anywhere">{row.name}</span>}
        description={
          <span dir="ltr" className="wrap-anywhere">
            {mcpServerTransportSummary(row.transport)}
          </span>
        }
        status={
          <span className="grid gap-0.5">
            {source}
            {status?.unavailable === undefined ? null : (
              <span className="text-warning-foreground">{status.unavailable}</span>
            )}
            {plainText.length === 0 ? null : (
              <span className="text-warning-foreground">
                {gt("Saved as plain text: {names}. Edit the server and mark them secret.", {
                  names: plainText.join(", "),
                })}
              </span>
            )}
          </span>
        }
        managed={managed}
        control={
          <div className="flex items-center gap-1">
            {canManage && definedHere ? (
              <>
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label={gt("Edit {server}", { server: row.name })}
                  onClick={onEdit}
                >
                  <T>Edit</T>
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label={gt("Remove {server}", { server: row.name })}
                  onClick={() => setConfirming(true)}
                >
                  <T>Remove</T>
                </Button>
              </>
            ) : null}
            {canManage && row.source === "switched" ? (
              <Button
                size="xs"
                variant="ghost"
                aria-label={gt("Use the environment's setting for {server}", { server: row.name })}
                onClick={remove}
              >
                <T>Reset</T>
              </Button>
            ) : null}
            <Switch
              checked={row.enabled}
              disabled={!canSwitch}
              aria-label={gt("Use {server}", { server: row.name })}
              onCheckedChange={(enabled) =>
                onSave(switchMcpServerPatch(settings, projectId, row.name, enabled))
              }
            />
          </div>
        }
      />
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt("Remove {server}?", { server: row.name })}</AlertDialogTitle>
            <AlertDialogDescription>
              {projectId !== null && Object.hasOwn(settings.mcpServers, row.name) ? (
                <T>
                  Its saved secrets are deleted, and this project uses the environment's server of
                  the same name again.
                </T>
              ) : (
                <T>New sessions stop getting it, and its saved secrets are deleted.</T>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setConfirming(false);
                remove();
              }}
            >
              <T>Remove server</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
