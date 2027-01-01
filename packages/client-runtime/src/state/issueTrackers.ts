import {
  MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES,
  WS_METHODS,
  issueTrackerBindingScopes,
  type DefaultIssueTracker,
  type EnvironmentId,
  type IssueTrackerBindProjectInput,
  type IssueTrackerConnection,
  type IssueTrackerConnectionList,
  type IssueTrackerProjectBinding,
  type ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";
import { sourceControlClients } from "../sourceControlClients.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentProject } from "./models.ts";
import * as Persistence from "../platform/persistence.ts";

/**
 * Standalone issue trackers (Linear, Jira) per environment: which are connected, as whom, which
 * scopes they reach, and which project is bound to which scope. One query carries all of it, and
 * every mutation refreshes that query, so the settings page never shows a stale status.
 */
export function createIssueTrackerEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const commandScheduler = createAtomCommandScheduler();
  const connections = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:issue-trackers:connections",
    tag: WS_METHODS.issueTrackersList,
  });
  const refresh = (environmentId: Parameters<typeof connections>[0]["environmentId"]) =>
    connections({ environmentId, input: {} });
  // Connect, disconnect and bind all edit one environment's tracker state; serialized so a
  // disconnect cannot race the bind of a project to the tracker being removed.
  const serialPerEnvironment = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };
  const connectionLists = Atom.family((key: string) =>
    Atom.make(
      (get): ReadonlyMap<EnvironmentId, IssueTrackerConnectionList> =>
        new Map(
          (JSON.parse(key) as ReadonlyArray<EnvironmentId>).flatMap((environmentId) => {
            const list = AsyncResult.getOrElse(get(refresh(environmentId)), () => null);
            return list === null ? [] : [[environmentId, list] as const];
          }),
        ),
    ),
  );
  return {
    connections,
    /** The loaded lists of several environments, for a project with checkouts on each. */
    connectionLists: (environmentIds: ReadonlyArray<EnvironmentId>) =>
      connectionLists(JSON.stringify([...new Set(environmentIds)])),
    /** Saves a credential the tracker accepted, or removes the stored one with a null token. */
    connect: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issue-trackers:connect",
      tag: WS_METHODS.issueTrackersConnect,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => registry.refresh(refresh(target.environmentId))),
    }),
    bindProject: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issue-trackers:bind-project",
      tag: WS_METHODS.issueTrackersBindProject,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => registry.refresh(refresh(target.environmentId))),
    }),
  };
}

// Tracker packages name their credential and scope in English, so a sentence is translated only
// when it matches a known tracker's whole sentence; any other tracker keeps the English one.
function knownTrackerSentence(
  english: string,
  candidates: ReadonlyArray<string>,
  resolve: MFunctionType,
): string {
  const known = candidates.find((candidate) => mFallback(candidate) === english);
  return known === undefined ? english : resolve(known);
}

const SERVER_TRACKER_DETAILS = [msg("Issues cannot be browsed for this host yet.")];

/** A tracker's `detail` from the issue list, translated when it is a fixed server line. */
export function issueTrackerDetailText(detail: string, resolve: MFunctionType = mFallback): string {
  return knownTrackerSentence(detail, SERVER_TRACKER_DETAILS, resolve);
}

/** Every project's binding, whichever account it was made with. */
export function issueTrackerBindings(
  list: IssueTrackerConnectionList | null | undefined,
): IssueTrackerConnectionList["bindings"] {
  return { ...list?.bindings, ...list?.accountBindings };
}

/** Whether a project binding reads through this account of the tracker. */
function issueTrackerBindingIsFor(
  binding: IssueTrackerProjectBinding,
  tracker: Pick<IssueTrackerConnection, "tracker" | "accountId">,
): boolean {
  return binding.tracker === tracker.tracker && binding.accountId === tracker.accountId;
}

/**
 * What a project can choose its main tracker from: the standalone tracker it is bound to, which
 * leads without a choice, and its git host. Empty when it has only one of them.
 */
export function mainIssueTrackerOptions(
  checkouts: ReadonlyArray<Pick<EnvironmentProject, "id" | "environmentId" | "repositoryIdentity">>,
  lists: ReadonlyMap<EnvironmentId, IssueTrackerConnectionList>,
): ReadonlyArray<{ readonly value: DefaultIssueTracker; readonly label: string }> {
  const options = new Map<DefaultIssueTracker, string>();
  for (const checkout of checkouts) {
    const list = lists.get(checkout.environmentId);
    const bound = issueTrackerBindings(list)[checkout.id]?.tracker;
    const kind = sourceControlClients.issueBindings(checkout.repositoryIdentity)[0]?.tracker;
    const host = kind === undefined ? undefined : sourceControlClients.find(kind);
    if (bound === undefined || host?.parseIssueUrl === undefined) continue;
    const standalone = list?.trackers.find((entry) => entry.tracker === bound);
    options.set(bound, standalone?.displayName ?? bound);
    options.set("git-host", host.label);
  }
  return [...options].map(([value, label]) => ({ value, label }));
}

export function issueTrackerDisconnectMessage(
  tracker: IssueTrackerConnection,
  bindings: IssueTrackerConnectionList["bindings"],
  environmentId: EnvironmentId,
  projects: ReadonlyArray<EnvironmentProject>,
  resolve: MFunctionType,
): string | null {
  const linked = Object.entries(bindings).filter(([, binding]) =>
    issueTrackerBindingIsFor(binding, tracker),
  );
  if (linked.length === 0) return null;
  const titles = new Map<string, string>(
    projects
      .filter((project) => project.environmentId === environmentId)
      .map((project) => [project.id, project.title]),
  );
  return resolve(
    msg("Disconnect {account}? This clears the selected teams for {projects}.", {
      account: [tracker.displayName, tracker.workspace, tracker.account]
        .filter(Boolean)
        .join(" · "),
      projects: linked.map(([id]) => titles.get(id) ?? id).join(", "),
    }),
  );
}

/**
 * The line under a tracker's name. A connected tracker lists nothing until a project is linked
 * to one of its scopes, so the line says how many are, and what to do when none is.
 */
export function issueTrackerSummary(
  tracker: IssueTrackerConnection,
  bindings: IssueTrackerConnectionList["bindings"],
  resolve: MFunctionType = mFallback,
): string {
  if (!tracker.connected)
    return knownTrackerSentence(
      `Not connected. Add a ${tracker.credential.label.toLowerCase()} to list its issues.`,
      [msg("Not connected. Add a personal api key to list its issues.")],
      resolve,
    );
  if (tracker.account === null)
    return tracker.detail ?? resolve(msg("The saved credential was rejected."));
  const linked = Object.values(bindings).filter((binding) =>
    issueTrackerBindingIsFor(binding, tracker),
  ).length;
  return linked === 0
    ? knownTrackerSentence(
        `Connected as ${tracker.account} · no projects linked yet. Pick a ${tracker.scopeNoun} for a project to list its issues.`,
        [
          msg(
            "Connected as {account} · no projects linked yet. Pick a team for a project to list its issues.",
            { account: tracker.account },
          ),
        ],
        resolve,
      )
    : resolve(
        msg(
          "{count, plural, one {Connected as {account} · {count} project linked} other {Connected as {account} · {count} projects linked}}",
          { account: tracker.account, count: linked },
        ),
      );
}

type TrackerAccount = Pick<IssueTrackerConnection, "tracker" | "accountId">;

export function otherIssueTrackerAccount(
  tracker: TrackerAccount,
  binding: IssueTrackerProjectBinding | undefined,
  accounts: ReadonlyArray<
    Pick<IssueTrackerConnection, "tracker" | "accountId" | "workspace" | "account">
  >,
) {
  if (!binding || binding.tracker !== tracker.tracker || issueTrackerBindingIsFor(binding, tracker))
    return undefined;
  const owner = accounts.find((account) => issueTrackerBindingIsFor(binding, account));
  return [owner?.workspace, owner?.account].filter(Boolean).join(" · ") || undefined;
}

export function boundIssueTrackerScopes(
  tracker: TrackerAccount,
  binding: IssueTrackerProjectBinding | undefined,
): ReadonlyArray<string> {
  return binding !== undefined && issueTrackerBindingIsFor(binding, tracker)
    ? issueTrackerBindingScopes(binding)
    : [];
}

export function issueTrackerBindingFor(
  { tracker, accountId }: TrackerAccount,
  current: ReadonlyArray<string>,
  scopes: ReadonlyArray<string>,
): IssueTrackerProjectBinding | null {
  const kept = current.filter((key) => scopes.includes(key));
  const [scope, ...additionalScopes] = [...kept, ...scopes.filter((key) => !kept.includes(key))];
  if (scope === undefined) return null;
  return {
    tracker,
    ...(accountId === undefined ? {} : { accountId }),
    scope,
    ...(additionalScopes.length === 0 ? {} : { additionalScopes }),
  };
}

/** The request that saves a project's picks under this account; an unbind names the account. */
export function issueTrackerBindInput(
  projectId: ProjectId,
  { accountId }: TrackerAccount,
  binding: IssueTrackerProjectBinding | null,
): IssueTrackerBindProjectInput {
  return binding === null && accountId !== undefined
    ? { projectId, binding, accountId }
    : { projectId, binding };
}

export function issueTrackerScopeOptions(
  tracker: IssueTrackerConnection,
  bound: ReadonlyArray<string>,
): ReadonlyArray<{ readonly key: string; readonly name: string; readonly addable: boolean }> {
  const offered = new Set(tracker.scopes.map((scope) => scope.key));
  const full = bound.length > MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES;
  return [
    ...tracker.scopes,
    ...bound.filter((key) => !offered.has(key)).map((key) => ({ key, name: key })),
  ].map((scope) => ({ ...scope, addable: !full || bound.includes(scope.key) }));
}

export function hasIssueTrackerTeams(
  tracker: IssueTrackerConnection,
  bindings: IssueTrackerConnectionList["bindings"],
): boolean {
  return (
    tracker.scopes.length > 0 ||
    Object.values(bindings).some((binding) => issueTrackerBindingIsFor(binding, tracker))
  );
}
