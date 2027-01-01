import { useAtomValue } from "@effect/atom-react";
import {
  boundIssueTrackerScopes,
  otherIssueTrackerAccount,
  hasIssueTrackerTeams,
  issueTrackerBindInput,
  issueTrackerBindingFor,
  issueTrackerBindings,
  issueTrackerDisconnectMessage,
  issueTrackerScopeOptions,
  issueTrackerSummary,
  mainIssueTrackerOptions,
} from "@t3tools/client-runtime/state/issue-trackers";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ExternalLinkIcon, PlusIcon, XIcon } from "lucide-react";
import { useState, type ElementType } from "react";
import type {
  EnvironmentId,
  IssueTrackerConnection,
  IssueTrackerConnectionList,
  ProjectId,
} from "@t3tools/contracts";

import { ensureLocalApi } from "../../localApi";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { useEnvironmentQuery } from "../../state/query";
import { issueTrackerEnvironment } from "../../state/issueTrackers";
import { useProjects, useServerConfigs } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { LinearIcon } from "../Icons";
import { cn } from "~/lib/utils";

import { Badge } from "../ui/badge";
import { CheckboxMark } from "../ui/checkbox";
import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsibleContent } from "../ui/collapsible";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { SecretInput } from "./SecretInput";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

type TrackerIcon = ElementType<{ className?: string }>;

/** Web art per tracker kind; the server supplies everything else about a tracker. */
const TRACKER_ICONS: Partial<Record<string, TrackerIcon>> = {
  linear: LinearIcon,
};

/**
 * Standalone issue trackers for one environment: connect each with a credential, and bind the
 * environment's projects to the tracker's scopes so their issues list beside the git
 * host's. Generic over the trackers the server reports; nothing here names Linear but its icon.
 */
export function IssueTrackerSettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const title = gt("Issue trackers");
  const query = useEnvironmentQuery(
    issueTrackerEnvironment.connections({ environmentId, input: {} }),
  );
  const canAddAccounts =
    useServerConfigs().get(environmentId)?.environment.capabilities.issueTrackerAccounts === true;
  const trackers = query.data?.trackers ?? [];
  const accounts = query.data?.accounts ?? [];
  const bindings = issueTrackerBindings(query.data);
  if (query.data === null && query.isPending) {
    return (
      <SettingsSection id={searchableSetting("issue-trackers").id} title={title}>
        <div className="grid gap-3 px-4 py-3">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-8 w-full" />
        </div>
      </SettingsSection>
    );
  }
  if (query.data === null && query.error !== null) {
    return (
      <SettingsSection id={searchableSetting("issue-trackers").id} title={title}>
        <SettingsRow
          title={gt("Could not load issue trackers")}
          description={query.error}
          control={
            <Button size="xs" variant="outline" onClick={query.refresh}>
              <T>Retry</T>
            </Button>
          }
        />
      </SettingsSection>
    );
  }
  if (trackers.length === 0) return null;
  return (
    <SettingsSection id={searchableSetting("issue-trackers").id} title={title}>
      {trackers.flatMap((tracker) => {
        const added = accounts.filter((account) => account.tracker === tracker.tracker);
        // Another account is added from the first one's row, which stays while any is connected.
        const canAddAccount = canAddAccounts && (tracker.connected || added.length > 0);
        const connections = [tracker, ...added];
        return connections.map((account) => (
          <TrackerRow
            // Drafts belong to one environment; switching must not carry them over.
            key={`${tracker.tracker}-${account.accountId ?? ""}-${environmentId}`}
            environmentId={environmentId}
            tracker={account}
            connections={connections}
            bindings={bindings}
            refreshing={query.isPending}
            refreshFailed={query.error !== null}
            canAddAccount={canAddAccount && account.accountId === undefined}
          />
        ));
      })}
    </SettingsSection>
  );
}

const connectionUsable = (tracker: IssueTrackerConnection) =>
  tracker.connected && tracker.account !== null;

const NO_MAIN_TRACKER = "";

/**
 * One project's trackers: which one is its main one, and the standalone scopes each checkout
 * reads. Absent while no standalone tracker is connected, as there is nothing to choose.
 */
export function ProjectIssueTrackerSettings({
  members,
}: {
  readonly members: ReadonlyArray<SidebarProjectGroupMember>;
}) {
  const gt = useGT();
  const serverConfigs = useServerConfigs();
  const lists = useAtomValue(
    issueTrackerEnvironment.connectionLists(members.map((member) => member.environmentId)),
  );
  const options = mainIssueTrackerOptions(
    members.filter(
      (member) =>
        serverConfigs.get(member.environmentId)?.environment.capabilities.defaultIssueTracker ===
        true,
    ),
    lists,
  );
  const teams = members.filter((member) => {
    const list = lists.get(member.environmentId);
    return [...(list?.trackers ?? []), ...(list?.accounts ?? [])].some(
      (tracker) =>
        connectionUsable(tracker) && hasIssueTrackerTeams(tracker, issueTrackerBindings(list)),
    );
  });
  if (options.length === 0 && teams.length === 0) return null;
  return (
    <SettingsSection id="project-issue-trackers" title={gt("Issue trackers")}>
      {options.length > 0 ? <MainIssueTrackerRow options={options} /> : null}
      {teams.map((member) => (
        <CheckoutTrackerBindings
          key={member.physicalProjectKey}
          member={member}
          showEnvironment={members.length > 1}
        />
      ))}
    </SettingsSection>
  );
}

function MainIssueTrackerRow({
  options,
}: {
  readonly options: ReturnType<typeof mainIssueTrackerOptions>;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const value = useScopedSettings((settings) => settings.defaultIssueTracker);
  const mixed = useScopedSettingsMixed(["defaultIssueTracker"]);
  const updateSettings = useUpdateScopedSettings();
  const selected = options.find((option) => option.value === value);
  return (
    <SettingsRow
      serverScoped
      settingKeys={["defaultIssueTracker"]}
      mixed={mixed}
      {...searchableSetting("main-issue-tracker")}
      description={gt(
        "Where agents file and list this project's issues. When not set, they file in {tracker} and list every tracker.",
        { tracker: options[0]?.label ?? "" },
      )}
      control={
        <Select
          value={mixed ? null : (selected?.value ?? NO_MAIN_TRACKER)}
          onValueChange={(next) =>
            updateSettings({
              defaultIssueTracker: options.find((option) => option.value === next)?.value ?? null,
            })
          }
        >
          <SelectTrigger size="sm" aria-label={gt("Main issue tracker")}>
            <SelectValue>
              {mixed
                ? gt("Mixed", { $context: "values differ across targets" })
                : (selected?.label ?? gt("Not set"))}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value={NO_MAIN_TRACKER}>{gt("Not set")}</SelectItem>
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

function CheckoutTrackerBindings({
  member,
  showEnvironment,
}: {
  readonly member: SidebarProjectGroupMember;
  readonly showEnvironment: boolean;
}) {
  const { environmentId } = member;
  const query = useEnvironmentQuery(
    issueTrackerEnvironment.connections({ environmentId, input: {} }),
  );
  const canEdit = useAtomValue(issueTrackerEnvironment.bindProject.permissionAtom(environmentId));
  const connections = [...(query.data?.trackers ?? []), ...(query.data?.accounts ?? [])];
  return connections.filter(connectionUsable).map((tracker) => (
    <ProjectBindings
      key={`${tracker.tracker}-${tracker.accountId ?? ""}`}
      environmentId={environmentId}
      tracker={tracker}
      connections={connections}
      bindings={issueTrackerBindings(query.data)}
      refreshing={query.isPending}
      refreshFailed={query.error !== null}
      checkout={{
        projectId: member.id,
        label: [
          tracker.displayName,
          tracker.workspace,
          showEnvironment ? (member.environmentLabel ?? environmentId) : null,
        ]
          .filter(Boolean)
          .join(" · "),
        disabled: !canEdit,
      }}
    />
  ));
}

function TrackerRow({
  environmentId,
  tracker,
  connections,
  bindings,
  refreshing,
  refreshFailed,
  canAddAccount,
}: {
  readonly environmentId: EnvironmentId;
  readonly tracker: IssueTrackerConnection;
  readonly connections: ReadonlyArray<IssueTrackerConnection>;
  readonly bindings: IssueTrackerConnectionList["bindings"];
  readonly refreshing: boolean;
  readonly refreshFailed: boolean;
  readonly canAddAccount: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const projects = useProjects();
  const Icon = TRACKER_ICONS[tracker.tracker];
  const canEdit = useAtomValue(issueTrackerEnvironment.connect.permissionAtom(environmentId));
  const connect = useAtomCommand(issueTrackerEnvironment.connect, {
    label: `connect ${tracker.displayName}`,
  });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [isExpanded, setIsExpanded] = useState(false);

  const submit = async (token: string | null, addAccount = false) => {
    if (token === null) {
      const message = issueTrackerDisconnectMessage(
        tracker,
        bindings,
        environmentId,
        projects,
        messages,
      );
      if (
        message &&
        !(await ensureLocalApi().dialogs.confirm(message, { variant: "destructive" }))
      ) {
        return false;
      }
    }
    setBusy(true);
    setFailure(null);
    const result = await connect({
      environmentId,
      input: addAccount
        ? { tracker: tracker.tracker, token, addAccount }
        : { tracker: tracker.tracker, accountId: tracker.accountId, token },
    });
    setBusy(false);
    if (result._tag === "Success") return true;
    const error = squashAtomCommandFailure(result);
    setFailure(error instanceof Error ? error.message : gt("The request failed."));
    return false;
  };

  const inputId = `issue-tracker-${tracker.tracker}-${tracker.accountId ?? ""}-${environmentId}`;
  const usable = connectionUsable(tracker);
  const summary = issueTrackerSummary(tracker, bindings, messages);

  return (
    <div className="first:rounded-t-xl last:rounded-b-xl transition-colors hover:bg-muted/20">
      <div className="flex items-center justify-between gap-3 px-3 py-3 sm:px-4">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="relative inline-flex size-5 shrink-0 items-center justify-center">
              {Icon ? <Icon className="size-4.5 text-foreground/80" /> : null}
              <span
                aria-hidden
                className={cn(
                  "pointer-events-none absolute -left-0.5 -top-0.5 size-2 rounded-full ring-2 ring-background",
                  usable ? "bg-success" : "bg-muted-foreground/35",
                )}
              />
            </span>
            <span className="truncate text-sm font-medium text-foreground">
              {tracker.displayName}
            </span>
            {tracker.workspace ? (
              <span className="truncate text-xs text-muted-foreground">{tracker.workspace}</span>
            ) : null}
            {tracker.connected && tracker.account === null ? (
              <Badge variant="destructive" size="sm">
                <T>Credential rejected</T>
              </Badge>
            ) : null}
          </div>
          <p className="text-xs leading-normal text-muted-foreground/80">{summary}</p>
        </div>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          onClick={() => setIsExpanded((open) => !open)}
          aria-expanded={isExpanded}
          aria-label={gt("Toggle {tracker} details", { tracker: tracker.displayName })}
        >
          <ChevronDownIcon
            className={cn("size-3.5 transition-transform", isExpanded && "rotate-180")}
          />
        </Button>
      </div>
      <Collapsible open={isExpanded} onOpenChange={setIsExpanded}>
        {/* Kept mounted so a pick awaiting its refresh stays locked when the panel is reopened. */}
        <CollapsibleContent keepMounted>
          {/* Locked while saving, so an edit made mid-request is not overwritten by the saved value. */}
          <fieldset disabled={!canEdit || busy} className="contents">
            <div className="px-3 pb-4 pt-1 sm:px-4">
              <SettingsRow
                title={<label htmlFor={inputId}>{tracker.credential.label}</label>}
                description={
                  <>
                    <T>Stored on the server.</T>
                    {tracker.credential.helpUrl ? (
                      <>
                        {" "}
                        <InlineButton
                          render={
                            <a
                              href={tracker.credential.helpUrl}
                              target="_blank"
                              rel="noreferrer noopener"
                            />
                          }
                        >
                          <T>Create one</T>
                          <ExternalLinkIcon aria-hidden className="size-3" />
                        </InlineButton>
                      </>
                    ) : null}
                    {failure ? <span className="block text-destructive">{failure}</span> : null}
                  </>
                }
                control={
                  <div className="flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-56">
                    <SecretInput
                      id={inputId}
                      size="sm"
                      className="min-w-0 flex-1"
                      configured={tracker.connected}
                      value=""
                      onCommit={(next) => {
                        if (next.trim()) void submit(next.trim());
                      }}
                    />
                    {tracker.connected ? (
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="ghost-destructive"
                        onClick={() => void submit(null)}
                        aria-label={gt("Disconnect {tracker}", { tracker: tracker.displayName })}
                      >
                        <XIcon className="size-3.5" />
                      </Button>
                    ) : null}
                  </div>
                }
              />
              {usable ? (
                <ProjectBindings
                  environmentId={environmentId}
                  tracker={tracker}
                  bindings={bindings}
                  connections={connections}
                  refreshing={refreshing}
                  refreshFailed={refreshFailed}
                />
              ) : null}
              {canAddAccount ? (
                <AddAccountRow tracker={tracker} onAdd={(token) => submit(token, true)} />
              ) : null}
            </div>
          </fieldset>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

/**
 * One picker per project of this environment: which of the tracker's scopes it reads, if any.
 * `checkout` narrows it to one project's picker, named after the tracker.
 */
function ProjectBindings({
  environmentId,
  tracker,
  connections,
  bindings,
  refreshing,
  refreshFailed,
  checkout,
}: {
  readonly environmentId: EnvironmentId;
  readonly tracker: IssueTrackerConnection;
  readonly connections: ReadonlyArray<IssueTrackerConnection>;
  readonly bindings: IssueTrackerConnectionList["bindings"];
  readonly refreshing: boolean;
  readonly refreshFailed: boolean;
  readonly checkout?: {
    readonly projectId: ProjectId;
    readonly label: string;
    readonly disabled: boolean;
  };
}) {
  const gt = useGT();
  const projects = useProjects().filter(
    (project) =>
      project.environmentId === environmentId &&
      (checkout === undefined || project.id === checkout.projectId),
  );
  const bind = useAtomCommand(issueTrackerEnvironment.bindProject, {
    label: `bind project to ${tracker.displayName}`,
  });
  const [picks, setPicks] = useState<Partial<Record<ProjectId, ReadonlyArray<string>>>>({});
  const [saving, setSaving] = useState(false);
  const held = Object.values(picks).some((scopes) => scopes !== undefined);
  if (held && !saving && !refreshing && !refreshFailed) setPicks({});
  const busy = saving || (held && refreshing);
  const bound = (projectId: ProjectId) =>
    picks[projectId] ?? boundIssueTrackerScopes(tracker, bindings[projectId]);
  if (projects.length === 0 || !hasIssueTrackerTeams(tracker, bindings)) return null;

  const change = async (projectId: ProjectId, scopes: ReadonlyArray<string>) => {
    if (busy) return;
    const binding = issueTrackerBindingFor(tracker, bound(projectId), scopes);
    const before = picks[projectId];
    setSaving(true);
    setPicks((current) => ({
      ...current,
      [projectId]: boundIssueTrackerScopes(tracker, binding ?? undefined),
    }));
    const result = await bind({
      environmentId,
      input: issueTrackerBindInput(projectId, tracker, binding),
    });
    if (result._tag !== "Success") setPicks((current) => ({ ...current, [projectId]: before }));
    setSaving(false);
  };

  return (
    <>
      {checkout === undefined ? (
        <SettingsRow
          title={gt("Projects")}
          description={gt(
            "Pick one or more {tracker} {scope}s for each project. Their issues list beside the repository's own, and agents file new issues in the first one unless asked for another.",
            { tracker: tracker.displayName, scope: tracker.scopeNoun },
          )}
        />
      ) : null}
      {projects.map((project) => {
        const value = bound(project.id);
        const options = issueTrackerScopeOptions(tracker, value);
        return (
          <SettingsRow
            key={project.id}
            title={checkout?.label ?? project.title}
            control={
              <Select
                multiple
                value={[...value]}
                disabled={busy || checkout?.disabled}
                onValueChange={(next) => void change(project.id, next)}
              >
                <SelectTrigger
                  aria-label={gt("{tracker} {scope} for {project}", {
                    tracker: tracker.displayName,
                    scope: tracker.scopeNoun,
                    project: project.title,
                  })}
                  className="w-full @min-[32rem]/settings-row:w-56"
                  size="sm"
                >
                  <SelectValue>
                    {value.length === 0
                      ? (otherIssueTrackerAccount(tracker, bindings[project.id], connections) ??
                        gt("Not bound"))
                      : value
                          .map(
                            (key) => tracker.scopes.find((scope) => scope.key === key)?.name ?? key,
                          )
                          .join(", ")}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {options.map((scope) => (
                    <SelectItem
                      key={scope.key}
                      value={scope.key}
                      disabled={!scope.addable}
                      // The checkbox marks each pick; Base UI's shading of selected rows reads as a cursor.
                      data-selected={undefined}
                    >
                      <span className="flex items-center gap-2">
                        <CheckboxMark checked={value.includes(scope.key)} />
                        {scope.name} ({scope.key})
                      </span>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
        );
      })}
    </>
  );
}

/** A credential for another account of the tracker, kept beside this one. */
function AddAccountRow({
  tracker,
  onAdd,
}: {
  readonly tracker: IssueTrackerConnection;
  readonly onAdd: (token: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const [adding, setAdding] = useState(false);
  const inputId = `issue-tracker-${tracker.tracker}-add-account`;
  if (!adding) {
    return (
      <SettingsRow
        title={gt("Another account")}
        description={gt("Connect a second {tracker} workspace or user.", {
          tracker: tracker.displayName,
        })}
        control={
          <Button type="button" size="xs" variant="outline" onClick={() => setAdding(true)}>
            <PlusIcon className="size-3.5" />
            <T>Add account</T>
          </Button>
        }
      />
    );
  }
  return (
    <SettingsRow
      title={<label htmlFor={inputId}>{tracker.credential.label}</label>}
      description={gt("For the new {tracker} account.", { tracker: tracker.displayName })}
      control={
        <SecretInput
          id={inputId}
          size="sm"
          className="w-full min-w-0 @min-[32rem]/settings-row:w-56"
          value=""
          onCommit={(next) => {
            if (next.trim()) void onAdd(next.trim()).then((added) => added && setAdding(false));
          }}
        />
      }
    />
  );
}
