import type {
  ActivePromptCreateSkillInput,
  ActivePromptDeleteSkillResult,
  EnvironmentId,
  ProjectHarnessPinsView,
  ProjectId,
  ProviderDriverKind,
  SkillInventoryPage,
  SkillInventoryRow,
  SkillInventoryTarget,
  SkillReadFileResult,
  SkillS0EditContext,
  ThreadInstructionsReadResult,
} from "@t3tools/contracts";
import type {
  ConnectRegistryRevisionSummary,
  ConnectRegistryScope,
  ConnectRegistrySkillSummaryStatus,
} from "@t3tools/contracts/connectRegistry";
import type {
  LibraryComponentId,
  LibraryPackageId,
  LibraryProjectSelection,
  LibraryRevisionId,
  LibrarySelectionEntry,
  LibrarySelectionPreview,
} from "@t3tools/contracts/library";
import type { LibraryCheckoutPin, LibraryRevisionView } from "@t3tools/contracts/libraryRpc";
import type { WsConnectTeamRole } from "@t3tools/contracts/wsConnectAuth";
import { Atom, type AtomRegistry } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  resolveSkillsLaunch,
  resolveSkillsPins,
  type SkillsHeldState,
  type SkillsLaunchContext,
  type SkillsResolvedLaunch,
  type SkillsTab,
} from "../skillsManager.ts";
import {
  createConnectSkillsWorkflow,
  type ConnectRegistryWorkflowOptions,
  type ConnectSkillsActionRef,
  type ConnectSkillsPublishReview,
  type ConnectSkillsPullReview,
  type ConnectSkillsScopeRef,
  type ConnectSkillsSpace,
  type ConnectSkillsStore,
} from "./connectRegistry.ts";
import {
  createSkillsAuthority,
  destinationCatalog,
  environmentAtoms,
  type Authorization,
  type CommandCheck,
  type CommandName,
  type Commands,
  type CreatableSkillInstance,
  type DestinationCatalog,
  type Library,
  type Server,
  type SkillsEnvironment,
} from "./skillsAuthority.ts";
import { createSkillsActions } from "./skillsActions.ts";
import { createSkillsSources } from "./skillsSources.ts";
import { reuseUnchanged } from "./serverConfigProjection.ts";

export type SkillsSourceId = "inventory" | "local" | ConnectRegistryScope;
export type SkillsSourceStatus =
  | "loading"
  | "ready"
  | "partial"
  | "truncated"
  | "error"
  | "denied"
  | "unavailable";
export interface SkillsSourceView {
  readonly id: SkillsSourceId;
  readonly status: SkillsSourceStatus;
  readonly label: string;
  readonly hasMore: boolean;
  readonly stale: boolean;
}
export type SkillsRowRef =
  | {
      readonly kind: "inventory";
      readonly environmentId: EnvironmentId;
      readonly target: SkillInventoryTarget;
      readonly snapshotId: string;
      readonly copyId: string;
    }
  | {
      readonly kind: "local";
      readonly environmentId: EnvironmentId;
      readonly packageId: LibraryPackageId;
      readonly revisionId: LibraryRevisionId;
      readonly componentId: LibraryComponentId | null;
    }
  | {
      readonly kind: "connect";
      readonly actions: readonly ConnectSkillsActionRef[];
      readonly componentId: LibraryComponentId | null;
    };
export interface SkillsRowView {
  readonly id: string;
  readonly ref: SkillsRowRef;
  readonly name: string;
  readonly description: string | null;
  readonly badges: readonly string[];
  readonly chips: readonly SkillsRemoteChip[];
}
export interface SkillsRemoteChip {
  readonly ref: ConnectSkillsActionRef;
  readonly displayName: string;
  readonly role: WsConnectTeamRole | "owner" | null;
  readonly publisher: ConnectRegistryRevisionSummary["publisher"] | null;
  readonly publishedAt: string;
  readonly summaryStatus: ConnectRegistrySkillSummaryStatus | "unknown";
  readonly skillsComplete: boolean;
  readonly skillsNextCursor: string | null;
}
export interface SkillsShellSnapshot {
  readonly context: SkillsLaunchContext;
  readonly tab: SkillsTab;
  readonly sources: readonly SkillsSourceView[];
  readonly rows: readonly SkillsRowView[];
  readonly paused: boolean;
  readonly locked: boolean;
  readonly packageTools: boolean;
}
export interface SkillsShellAdapter {
  subscribe(listener: () => void): () => void;
  getSnapshot(): SkillsShellSnapshot;
  setVisible(visible: boolean): void;
  setTab(tab: SkillsTab): void;
  setQuery(query: string): void;
  setTeamScopes(scopes: readonly ConnectRegistryScope[]): void;
  setLocalPackageFilter(packageId: LibraryPackageId | null): void;
  openPackageTools(ref?: SkillsRowRef, source?: ConnectSkillsScopeRef): void;
  openDetail(ref: SkillsRowRef, source?: ConnectSkillsScopeRef): void;
  closeDetail(): void;
  refresh(): void;
  retry(source: SkillsSourceId): void;
  loadMore(source: SkillsSourceId): void;
  dispose(): void;
}

type LocalRef = Extract<SkillsRowRef, { kind: "local" }>;
type PinScope = "thread" | "project" | "environment" | "driver";

export type SkillsDetail =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly reason: string }
  | {
      readonly kind: "inventory";
      readonly row: SkillsRowView;
      readonly content: string | null;
      readonly status: SkillReadFileResult["status"] | "held";
      readonly truncated: boolean;
      readonly binding: SkillS0EditContext | null;
      readonly saveError?: "conflict";
      readonly validUtf8?: boolean | null;
      readonly observations?: SkillInventoryRow["observations"];
    }
  | {
      readonly kind: "pins";
      readonly scope: PinScope;
      readonly driver?: ProviderDriverKind;
      readonly stored: readonly string[] | null;
      readonly inherited: readonly string[];
      readonly inheritedSource: ReturnType<typeof resolveSkillsPins>["source"];
      readonly lockedByPolicy?: ProjectHarnessPinsView["lockedByPolicy"];
    }
  | {
      readonly kind: "connect";
      readonly row: SkillsRowView;
      readonly action: ConnectSkillsActionRef | null;
    }
  | { readonly kind: "instructions"; readonly value: ThreadInstructionsReadResult }
  | {
      readonly kind: "local";
      readonly ref: LocalRef;
      readonly revision: LibraryRevisionView;
      readonly selection: LibraryProjectSelection | null;
      readonly checkout: LibraryCheckoutPin | null;
      readonly review?: {
        readonly entries: readonly LibrarySelectionEntry[];
        readonly preview: LibrarySelectionPreview;
      };
    }
  | {
      readonly kind: "checkout";
      readonly registered: boolean;
      readonly path: string;
      readonly pin: LibraryCheckoutPin | null;
    }
  | {
      readonly kind: "package";
      readonly target: SkillsPackageTarget;
      readonly revisions: readonly ConnectRegistryRevisionSummary[];
      readonly nextCursor: string | null;
      readonly error: string | null;
      readonly actions: readonly ConnectSkillsActionRef[];
    }
  | {
      readonly kind: "pull";
      readonly review: ConnectSkillsPullReview;
      readonly destination: EnvironmentId;
    }
  | { readonly kind: "publish"; readonly review: ConnectSkillsPublishReview };

type SkillsPackageTarget =
  | { readonly kind: "local"; readonly ref: LocalRef | null }
  | {
      readonly kind: "connect";
      readonly source: ConnectSkillsScopeRef;
      readonly packageId: LibraryPackageId | null;
    };
export type SkillsSourceProgress = {
  readonly reason: string | null;
  readonly mode: "held" | "skills" | "packages";
  readonly inventory?: Pick<
    SkillInventoryPage,
    "coverage" | "checkout" | "instances" | "instancesTruncated"
  >;
};
export type SkillsResult<A = void> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: string };

export interface SkillsManagerSnapshot extends SkillsShellSnapshot {
  readonly launch: SkillsResolvedLaunch;
  readonly detail: SkillsDetail | null;
  readonly busy: boolean;
  readonly visible: boolean;
  readonly suspended?: true;
  readonly detailStatus?: "checking" | "stale";
  readonly query: string;
  readonly window: number;
  readonly localPackageFilter: LibraryPackageId | null;
  readonly teamScopes: readonly ConnectRegistryScope[];
  readonly teams: readonly (Pick<
    ConnectSkillsSpace,
    "ref" | "displayName" | "role" | "status" | "stale"
  > & {
    readonly selected: boolean;
    readonly actionUnavailable: "unselected" | "stale" | "denied" | "unavailable" | null;
  })[];
  readonly teamsStatus: ReturnType<ConnectSkillsStore["getSnapshot"]>["teamsStatus"];
  readonly sourceProgress: Readonly<Partial<Record<SkillsSourceId, SkillsSourceProgress>>>;
  readonly pins: ReturnType<typeof resolveSkillsPins>;
  readonly creatableInstances: readonly CreatableSkillInstance[];
  readonly permissions: Readonly<
    Record<
      CommandName | "saveFile" | "deleteFile" | "writeLock" | "confirmPull" | "confirmPublish",
      boolean
    >
  >;
}

export interface SkillsManagerAdapter extends SkillsShellAdapter {
  readonly getSnapshot: () => SkillsManagerSnapshot;
  setSuspended(suspended: boolean): void;
  revalidate(): void;
  setContext(context: SkillsLaunchContext): void;
  selectProject(projectId: ProjectId): void;
  backToFirstResults(): void;
  continueHead(ref: ConnectSkillsActionRef): void;
  compareHead(
    ref: ConnectSkillsActionRef,
    componentId: LibraryComponentId,
  ): "present" | "removed" | "unknown";
  closePackageTools(): void;
  loadPackageHistory(): Promise<SkillsResult>;
  openPins(scope: PinScope, driver?: ProviderDriverKind): Promise<SkillsResult>;
  openInstructions(): Promise<SkillsResult>;
  openCheckout(registered?: boolean): Promise<SkillsResult>;
  setPins(names: readonly string[] | null): Promise<SkillsResult>;
  createSkill(
    input: Omit<ActivePromptCreateSkillInput, "cwd">,
    pinOnCreate?: boolean,
  ): Promise<
    SkillsResult<{
      readonly name: string;
      readonly discovered: boolean;
      readonly pinned: boolean;
      readonly pinError?: string;
    }>
  >;
  saveFile(content: string): Promise<SkillsResult>;
  deleteFile(
    driver?: ProviderDriverKind,
  ): Promise<SkillsResult<ActivePromptDeleteSkillResult & { readonly pinError?: string }>>;
  previewSelection(entries: readonly LibrarySelectionEntry[]): Promise<SkillsResult>;
  discardSelectionReview(): void;
  commitSelection(): Promise<SkillsResult>;
  writeLock(): Promise<SkillsResult>;
  previewPull(ref: ConnectSkillsActionRef, destination: EnvironmentId): Promise<SkillsResult>;
  previewPublish(ref: LocalRef, destination: ConnectSkillsScopeRef): Promise<SkillsResult>;
  confirmRelayReview(): Promise<SkillsResult>;
  removeRevision(ref: ConnectSkillsActionRef): Promise<SkillsResult>;
  retryTeams(): void;
  canUsePackageTools: CommandCheck;
}

interface ShellInputs {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly context: SkillsLaunchContext;
  readonly held: (context: SkillsLaunchContext) => Atom.Atom<SkillsHeldState>;
  readonly environment: (
    environmentId: EnvironmentId,
    withConfig?: boolean,
  ) => Atom.Atom<SkillsEnvironment>;
  readonly commands: Commands;
  readonly destinations?: DestinationCatalog;
  readonly connect: (
    portableAvailable: (environmentId: EnvironmentId) => boolean,
  ) => ConnectSkillsStore;
}

/** @public Shared entry point for web and native Skills shells. */
export function createSkillsManager<R, E>(options: {
  readonly runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly context: SkillsLaunchContext;
  readonly held: ShellInputs["held"];
  readonly server: Server;
  readonly library: Library;
  readonly threads: Pick<Commands, "setActivePrompts">;
  readonly connect: Omit<
    ConnectRegistryWorkflowOptions,
    "registry" | "portableAvailable" | "commands"
  >;
}): SkillsManagerAdapter {
  const { runtime, registry, context, held, server, library, threads } = options;
  const destinations = destinationCatalog(runtime);
  return createSkillsShellAdapter({
    registry,
    context,
    held,
    commands: { ...server, ...library, ...threads },
    environment: environmentAtoms(runtime, server, destinations),
    destinations,
    connect: (portableAvailable) =>
      createConnectSkillsWorkflow({
        ...options.connect,
        registry,
        portableAvailable,
        commands: library,
      }),
  });
}

const defaultTab = (context: SkillsLaunchContext): SkillsTab =>
  context.requestedTab ??
  (context.savedThreadId ? "thread" : context.draftProjectId ? "project" : "environment");

function sameAuthorization(before: Authorization | null, after: Authorization | null) {
  return (
    before === after ||
    (before !== null &&
      after !== null &&
      before.socket === after.socket &&
      before.route === after.route &&
      before.config === after.config &&
      before.session.authenticated === after.session.authenticated &&
      before.session.teamHost?.profile === after.session.teamHost?.profile &&
      JSON.stringify(before.session.permissions ?? before.session.scopes) ===
        JSON.stringify(after.session.permissions ?? after.session.scopes))
  );
}

function sameArray<T>(a: readonly T[], b: readonly T[]) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function sameTarget(a: SkillsResolvedLaunch, b: SkillsResolvedLaunch) {
  return (
    a.kind === b.kind &&
    a.cwd === b.cwd &&
    a.instanceId === b.instanceId &&
    a.project?.projectId === b.project?.projectId &&
    a.project?.workspaceRoot === b.project?.workspaceRoot
  );
}

export interface SkillsView {
  readonly context: SkillsLaunchContext;
  readonly launch: SkillsResolvedLaunch;
  readonly tab: SkillsTab;
  readonly visible: boolean;
  readonly suspended?: true;
  readonly query: string;
}

export function createSkillsShellAdapter(input: ShellInputs): SkillsManagerAdapter {
  const { registry } = input;
  let view: SkillsView = {
    context: input.context,
    launch: resolveSkillsLaunch(input.context, { projects: [] }),
    tab: defaultTab(input.context),
    visible: false,
    query: "",
  };
  let disposed = false;
  let unwatch: (() => void) | undefined;
  let retained: {
    key: object;
    launch: SkillsResolvedLaunch;
    state: "checking" | "reading" | "missing" | "stale" | "current";
  } | null = null;
  let snapshot: SkillsManagerSnapshot;
  const listeners = new Set<() => void>();
  const read = () => view;
  const kept = () => (retained?.key === actions.panelKey ? retained : null);
  const canAct = () => {
    const panel = kept();
    return view.visible && (!panel || panel.state === "current");
  };
  const authority = createSkillsAuthority(
    input,
    () => ({ id: view.context.environmentId, launch: view.launch, visible: view.visible }),
    update,
  );
  const sources = createSkillsSources(read, authority, update, (id, evicted) => {
    const saved = kept();
    if (evicted) actions.close(id);
    else if (view.visible && actions.owns(id) && (!saved || saved.state === "current")) {
      retainDetail();
      actions.pause(null);
    }
  });
  const selectedDriver = () => {
    const { launch, context } = view;
    return (
      authority.value().config?.providers.find((p) => p.instanceId === launch.instanceId)?.driver ??
      (launch.thread === null ? context.requestedDriver : undefined)
    );
  };
  const actions = createSkillsActions(read, authority, sources, update, canAct, selectedDriver);
  function retainDetail() {
    const key = actions.panelKey;
    retained = key ? { key, launch: view.launch, state: "checking" } : null;
  }
  function update() {
    const previous = snapshot;
    const rendered = sources.rows();
    retained = kept();
    if (view.visible && (retained?.state === "checking" || retained?.state === "missing")) {
      const pending = retained;
      const previousState = pending.state;
      pending.state = "reading";
      const result = actions.revalidate();
      const finish = (state: "current" | "checking" | "stale") => {
        if (kept() !== pending) return;
        pending.state = state;
        update();
      };
      if (result === "missing") pending.state = result;
      else if (result) void result.then(finish, () => finish("stale"));
      else pending.state = previousState;
    }
    const { detail, busy, packageTools, actionPermissions } = actions.snapshot();
    const frozen = view.suspended && previous?.context === view.context ? previous : undefined;
    const stage = retained?.state;
    const detailStatus =
      !stage || stage === "current"
        ? undefined
        : frozen
          ? frozen.detailStatus
          : stage === "stale" || stage === "missing"
            ? "stale"
            : "checking";
    const { launch, tab } = view;
    const pins = view.visible
      ? resolveSkillsPins(
          authority.settings(),
          tab === "environment" ? null : (launch.project?.projectId ?? null),
          tab === "thread" || tab === "project" ? selectedDriver() : undefined,
          tab === "thread" ? launch.thread?.activePromptSkills : undefined,
        )
      : resolveSkillsPins(undefined, null, undefined);
    const next: SkillsManagerSnapshot = {
      ...view,
      ...(detailStatus && { detailStatus }),
      detail:
        frozen && retained
          ? frozen.detail
          : detail?.kind === "pins"
            ? reuseUnchanged(previous?.detail, detail)
            : detail,
      busy,
      packageTools,
      ...reuseUnchanged(previous, sources.snapshot()),
      rows: previous && sameArray(previous.rows, rendered) ? previous.rows : rendered,
      paused: frozen?.paused ?? (view.visible && authority.paused()),
      locked: frozen?.locked ?? (view.visible && authority.locked()),
      pins: frozen?.pins ?? reuseUnchanged(previous?.pins, pins),
      creatableInstances:
        frozen?.creatableInstances ??
        reuseUnchanged(
          previous?.creatableInstances,
          view.visible
            ? authority.creatableInstances(tab === "environment" ? null : launch.cwd)
            : [],
        ),
      permissions: reuseUnchanged(previous?.permissions, {
        ...authority.permissions(canAct()),
        ...actionPermissions,
      }),
    };
    if (
      previous &&
      previous.detailStatus === next.detailStatus &&
      previous.suspended === next.suspended &&
      (Object.keys(next) as (keyof SkillsManagerSnapshot)[]).every(
        (key) => previous[key] === next[key],
      )
    )
      return;
    snapshot = next;
    for (const listener of listeners) listener();
  }
  function bind() {
    unwatch?.();
    const context = view.context;
    const environment = input.environment(context.environmentId, true);
    const held = input.held(context);
    const values = Atom.make((get) => ({ environment: get(environment), held: get(held) }));
    let previous: ReturnType<(typeof values)["read"]> | undefined;
    const sync = () => {
      if (!view.visible || view.context !== context) return;
      const next = registry.get(values);
      const launch = resolveSkillsLaunch(context, next.held);
      const before = view.launch;
      const changed =
        !previous ||
        !sameAuthorization(previous.environment.authorization, next.environment.authorization) ||
        !sameTarget(before, launch);
      view = { ...view, launch: reuseUnchanged(before, launch) };
      const providersChanged =
        previous?.environment.config?.providers !== next.environment.config?.providers;
      previous = next;
      if (changed) {
        const boundLaunch = kept()?.launch ?? before;
        if (launch.inventoryTarget && !sameTarget(boundLaunch, launch)) actions.close();
        sources.start();
      } else if (providersChanged && sources.snapshot().sourceProgress.inventory?.mode === "held")
        sources.start("inventory");
      else update();
    };
    unwatch = registry.subscribe(values, sync);
    sync();
  }
  function setSurface(surface: "visible" | "suspended" | "hidden") {
    const { suspended, ...before } = view;
    const visible = surface === "visible";
    const suspending = surface === "suspended";
    if (disposed || (suspending ? !before.visible : !suspended && visible === before.visible))
      return;
    view = { ...before, visible, ...(suspending && { suspended: true }) };
    if (visible) {
      authority.watchDestinations();
      bind();
      if (view.visible) sources.open(input.connect(actions.portable));
    } else {
      if (suspending) {
        retainDetail();
        actions.pause(snapshot.detail);
      } else {
        retained = null;
        actions.close();
        view = { ...view, launch: resolveSkillsLaunch(view.context, { projects: [] }) };
      }
      unwatch?.();
      unwatch = undefined;
      authority.clear();
      sources.close(suspending);
    }
    update();
  }
  const setVisible = (visible: boolean) => setSurface(visible ? "visible" : "hidden");
  function setContext(context: SkillsLaunchContext) {
    if (disposed || reuseUnchanged(view.context, context) === view.context) return;
    view = {
      ...view,
      context,
      tab: defaultTab(context),
      launch: resolveSkillsLaunch(context, { projects: [] }),
    };
    actions.reset(context.packageTools === true);
    sources.setFilter(null, false);
    if (view.visible) bind();
    update();
  }
  update();
  return {
    ...actions.methods,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    setVisible,
    setSuspended(suspended) {
      if (suspended || view.suspended) setSurface(suspended ? "suspended" : "visible");
    },
    revalidate: sources.revalidate,
    setContext,
    selectProject(id) {
      if (view.visible && view.launch.choices.some((p) => p.projectId === id))
        setContext({ ...view.context, draftProjectId: id, requestedTab: view.tab });
    },
    setTab(tab) {
      if (disposed || view.suspended || tab === view.tab) return;
      const restart = (tab === "environment") !== (view.tab === "environment");
      view = { ...view, tab };
      actions.reset(false);
      if (view.visible && restart) sources.start("inventory");
      update();
    },
    setQuery(query) {
      if (!disposed && !view.suspended && query !== view.query) {
        view = { ...view, query };
        update();
      }
    },
    setTeamScopes(scopes) {
      if (!disposed && !view.suspended) sources.setTeams(scopes);
    },
    setLocalPackageFilter(id) {
      if (!disposed && !view.suspended) sources.setFilter(id);
    },
    refresh() {
      if (view.visible) sources.refresh();
    },
    retry(id) {
      if (view.visible) sources.retry(id);
    },
    loadMore(id) {
      if (view.visible) sources.more(id);
    },
    backToFirstResults() {
      if (view.visible) sources.back();
    },
    continueHead(ref) {
      if (sources.live(ref)) sources.more(ref.source.scope, ref);
    },
    compareHead: sources.compare,
    retryTeams() {
      if (view.visible) sources.retryTeams();
    },
    dispose() {
      setVisible(false);
      disposed = true;
      listeners.clear();
    },
  };
}
