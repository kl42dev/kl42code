import { checkoutPromptsAtom, checkoutVersion } from "./libraryCheckout.ts";
import { createSkillsOperations } from "./skillsOperations.ts";
import { createSkillsOperationOffers } from "./skillsOperationOffers.ts";
import {
  activePromptSkillKey,
  type EnvironmentId,
  type SkillInventoryTarget,
} from "@t3tools/contracts";
import type {
  ConnectRegistryRevisionSummary,
  ConnectRegistryScope,
  ConnectRegistrySkillSummaryStatus,
} from "@t3tools/contracts/connectRegistry";
import type {
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import type { WsConnectTeamRole } from "@t3tools/contracts/wsConnectAuth";
import { Atom, type AtomRegistry } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { wsConnectOriginAtom } from "../relay/wsConnectSession.ts";
import {
  resolveSkillsLaunch,
  resolveSkillsPins,
  type CheckoutPrompts,
  type SkillsHeldState,
  type SkillsLaunchContext,
  type SkillsResolvedLaunch,
  type SkillsTab,
} from "../skillsManager.ts";
import {
  createConnectSkillsWorkflow,
  type ConnectRegistryWorkflowOptions,
  type ConnectSkillsActionRef,
  type ConnectSkillsScopeRef,
  type ConnectSkillsStore,
} from "./connectRegistry.ts";
import {
  createSkillsAuthority,
  destinationCatalog,
  environmentAtoms,
  skillPlacementReady,
  skillCreationPath,
  type Authorization,
  type Commands,
  type DestinationCatalog,
  type Library,
  type Server,
  type SkillsEnvironment,
} from "./skillsAuthority.ts";
import { createSkillsActions } from "./skillsActions.ts";
import { sameSkillsTarget } from "./skillsActionPanel.ts";
import { configuredPins } from "./skillsPinEdits.ts";
import { createSkillsSources } from "./skillsSources.ts";
import { inventoryCopyIdentity, reuseProjectedArray } from "./skillsSourceRows.ts";
import { reuseUnchanged } from "./serverConfigProjection.ts";

import {
  skillCapability,
  type SkillsFileReceipt,
  type SkillsManagerParityAdapter,
  type SkillsManagerLaunchContext,
  type SkillsManagerSnapshot,
  type SkillsManagerRow,
  type SkillsInventoryPin,
  type SkillsTabCount,
  type SkillsTargetId,
} from "./skillsManagerTypes.ts";
export type * from "./skillsManagerTypes.ts";
/** @public Computes a path from a creation location captured with the draft. */
export { skillCreationPath } from "./skillsAuthority.ts";

export type SkillsSourceId = "inventory" | "local" | ConnectRegistryScope;
export type SkillsOwner = SkillsSourceId | "connect-account";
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
  readonly deliveryBadge: "delivered-by-t3" | null;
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

interface ShellInputs {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly context: SkillsManagerLaunchContext;
  readonly held: (context: SkillsLaunchContext) => Atom.Atom<SkillsHeldState>;
  readonly environment: (
    environmentId: EnvironmentId,
    withConfig?: boolean,
  ) => Atom.Atom<SkillsEnvironment>;
  readonly commands: Commands;
  readonly destinations?: DestinationCatalog;
  readonly hasCloudPublicConfig?: boolean | undefined;
  readonly randomBytes?: ((length: number) => Uint8Array) | undefined;
  readonly connect: (
    portableAvailable: (environmentId: EnvironmentId) => boolean,
  ) => ConnectSkillsStore;
}

/** @public Shared entry point for web and native Skills shells. */
export function createSkillsManager<R, E>(options: {
  readonly runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly context: SkillsManagerLaunchContext;
  readonly held: ShellInputs["held"];
  readonly server: Server;
  readonly library: Library;
  readonly threads: Pick<Commands, "setActivePrompts">;
  readonly hasCloudPublicConfig?: boolean;
  readonly randomBytes?: (length: number) => Uint8Array;
  readonly connect: Omit<
    ConnectRegistryWorkflowOptions,
    "registry" | "portableAvailable" | "commands"
  >;
}): SkillsManagerParityAdapter {
  const { runtime, registry, context, held, server, library, threads } = options;
  const destinations = destinationCatalog(runtime);
  return createSkillsShellAdapter({
    registry,
    context,
    held,
    commands: { ...server, ...library, ...threads },
    environment: environmentAtoms(runtime, server, destinations),
    destinations,
    hasCloudPublicConfig: options.hasCloudPublicConfig,
    randomBytes: options.randomBytes,
    connect: (portableAvailable) =>
      createConnectSkillsWorkflow({
        ...options.connect,
        registry,
        portableAvailable,
        commands: library,
      }),
  });
}

const defaultTab = (context: SkillsManagerLaunchContext): SkillsTab =>
  context.requestedTab ??
  (context.connectScope
    ? "connect"
    : context.savedThreadId
      ? "thread"
      : context.draftProjectId
        ? "project"
        : "environment");
const tabs = ["thread", "project", "environment", "library", "connect"] as const;
const wantsDefaultTools = (context: SkillsManagerLaunchContext) =>
  !context.connectScope && context.packageTools === true;
function tabReason(tab: SkillsTab, launch: SkillsResolvedLaunch) {
  if (tab === "thread" && !launch.thread) return "needs-thread";
  if (tab === "project" && !launch.project && !launch.choices.length) return "needs-project";
  return null;
}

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

export interface SkillsView {
  readonly checkoutPrompts?: CheckoutPrompts | undefined;
  readonly context: SkillsManagerLaunchContext;
  readonly launch: SkillsResolvedLaunch;
  readonly tab: SkillsTab;
  readonly visible: boolean;
  readonly suspended?: true;
  readonly query: string;
}

export function createSkillsShellAdapter(input: ShellInputs): SkillsManagerParityAdapter {
  const { registry } = input;
  const connectConfig = Atom.make(
    (get) => input.hasCloudPublicConfig === true || get(wsConnectOriginAtom) !== null,
  );
  const connectConfigured = () => registry.get(connectConfig);
  let view: SkillsView = {
    context: input.context,
    launch: resolveSkillsLaunch(input.context, { projects: [] }),
    tab: defaultTab(input.context),
    visible: false,
    query: "",
  };
  let disposed = false;
  let unwatch: (() => void) | undefined;
  let snapshot: SkillsManagerSnapshot;
  let fileReceipt: SkillsFileReceipt | null = null;
  const listeners = new Set<() => void>();
  const read = () => view;
  const authority = createSkillsAuthority(
    input,
    () => ({ id: view.context.environmentId, launch: view.launch, visible: view.visible }),
    onAuthorityChanged,
  );
  const sources = createSkillsSources(
    read,
    authority,
    onSourcesChanged,
    (id, evicted) => (evicted ? actions.evict(id) : actions.invalidate(id)),
    connectConfigured,
  );
  const selectedDriver = () => {
    const { launch, context } = view;
    return (
      authority.value().config?.providers.find((p) => p.instanceId === launch.instanceId)?.driver ??
      (launch.thread === null ? context.requestedDriver : undefined)
    );
  };
  const targetId = (): SkillsTargetId => {
    const { context, launch, tab } = view;
    return JSON.stringify([
      context.environmentId,
      launch.kind,
      launch.inventoryTarget,
      launch.project?.projectId ?? null,
      launch.project?.workspaceRoot ?? null,
      launch.checkout,
      launch.cwd,
      launch.instanceId,
      tab,
      context.requestedDriver,
    ]) as SkillsTargetId;
  };
  const offers = createSkillsOperationOffers(read, authority, sources, () => actions.busy());
  const operations = createSkillsOperations(
    read,
    authority,
    offers,
    sources,
    update,
    () => {
      void actions.methods.rereadFile();
    },
    () => actions.busy(),
    targetId,
    input.randomBytes,
  );
  const actions: ReturnType<typeof createSkillsActions> = createSkillsActions(
    read,
    authority,
    sources,
    update,
    selectedDriver,
    targetId,
    offers.detailOffers,
    operations,
    (receipt) => {
      fileReceipt = receipt;
      update();
    },
  );
  const rowViews = new WeakMap<
    SkillsRowView,
    {
      readonly value: SkillsManagerRow;
      readonly pins: readonly SkillsInventoryPin[] | undefined;
    }
  >();
  const detailViews = new WeakMap<
    object,
    Partial<Record<"current" | "checking" | "stale", NonNullable<SkillsManagerSnapshot["detail"]>>>
  >();
  const suspensionViews = new WeakMap<object, object>();
  const suspendedCapability = skillCapability("suspended");
  function suspendCapabilities(value: unknown): unknown {
    if (typeof value !== "object" || value === null) return value;
    const cached = suspensionViews.get(value);
    if (cached) return cached;
    const entries = Object.entries(value);
    if (
      entries.length === 2 &&
      "enabled" in value &&
      typeof value.enabled === "boolean" &&
      "reason" in value &&
      (typeof value.reason === "string" || value.reason === null)
    )
      return value.reason === "not-applicable" ? value : suspendedCapability;
    let unchanged = true;
    const next = entries.map(([key, child]: [string, unknown]) => {
      const projected = suspendCapabilities(child);
      unchanged &&= child === projected;
      return [key, projected] as const;
    });
    const projected = unchanged
      ? value
      : Array.isArray(value)
        ? next.map(([, child]) => child)
        : Object.fromEntries(next);
    suspensionViews.set(value, projected);
    suspensionViews.set(projected, projected);
    return projected;
  }
  function groupReason() {
    if (!view.visible && !view.suspended) return "hidden";
    if (!view.context.draftProjectId || view.launch.choices.length <= 1) return "not-applicable";
    return view.suspended ? "suspended" : null;
  }
  function onAuthorityChanged() {
    actions.sourceChanged();
    update();
  }
  function onSourcesChanged() {
    sources.render();
    onAuthorityChanged();
  }
  function update() {
    offers.beginProjection();
    const previous = snapshot;
    const frozen = view.suspended && previous?.context === view.context ? previous : undefined;
    const { launch, tab } = view;
    const settings = authority.pinCountSettings();
    const driver =
      settings &&
      (selectedDriver() ??
        (launch.instanceId && settings.providerInstances[launch.instanceId]?.driver));
    const projectId = launch.project?.projectId ?? null;
    const driverOverrides =
      projectId === null
        ? undefined
        : settings?.projectSettingsOverrides[projectId]?.activePromptSkillsByDriver;
    const inheritanceKnown =
      !settings?.activePromptsEnabled ||
      driver !== undefined ||
      !launch.instanceId ||
      !Object.keys(driverOverrides ?? {}).length;
    const threadPins =
      settings &&
      launch.thread &&
      (inheritanceKnown || launch.thread.activePromptSkills !== undefined)
        ? resolveSkillsPins(
            settings,
            projectId,
            driver,
            launch.thread.activePromptSkills,
            view.checkoutPrompts,
          )
        : null;
    const pinCount = (pins: ReturnType<typeof resolveSkillsPins> | null): SkillsTabCount | null =>
      pins && { kind: "pins", value: pins.effective.length };
    const deliveryRow = sources.deliveryRows(
      tab === "thread" ? launch.thread?.providerInstanceId : undefined,
      threadPins?.effective ?? [],
    );
    const rawRows = sources.readRows();
    const {
      detail,
      detailStatus,
      busy,
      packageTools,
      actionPermissions,
      toolsTarget,
      reopenLocalTools,
      connectToolsLaunch,
      controls,
      pinEditors,
      pinEdits,
      removeConfiguredPin,
      filePins,
      localSelectionEdits,
      publishTo,
    } = actions.snapshot(deliveryRow);
    const projectTarget = tab === "environment" ? null : launch.project;
    const instances = view.visible
      ? authority.creatableInstances(tab === "environment" ? null : launch.cwd)
      : [];
    const createReason =
      actions.createBlocked() ??
      authority.createReason() ??
      (instances.length ? null : "no-providers");
    const create = skillCapability(createReason);
    const edited = view.visible ? actions.edited() : null;
    const evidence = edited && configuredPins(edited).length ? sources.inventoryEvidence() : null;
    const { counts, teams, ...sourceState } = sources.snapshot();
    const tabCounts = {
      ...counts,
      thread: pinCount(threadPins),
      project: pinCount(
        settings && projectId !== null && inheritanceKnown
          ? resolveSkillsPins(settings, projectId, driver, undefined, view.checkoutPrompts)
          : null,
      ),
      environment: pinCount(settings ? resolveSkillsPins(settings, null, undefined) : null),
    };
    const inactive = view.suspended ? "suspended" : view.visible ? null : "hidden";
    const surface = skillCapability(inactive);
    const rowPin = actions.pinAffordance();
    const remote = actions.remoteAffordance();
    const rowCapabilities = actions.rowCapabilities();
    const rendered =
      frozen?.rows ??
      reuseProjectedArray(rawRows, previous?.rows, (entry) => {
        const { package: parent } = entry;
        const row = deliveryRow(entry.view);
        const prior = rowViews.get(row);
        const options = row.ref.kind === "inventory" ? rowPin(entry, prior?.pins) : undefined;
        const open = skillCapability(rowCapabilities.open(row.ref));
        const tools = skillCapability(rowCapabilities.tools(row.ref, parent?.source));
        const connectActions = reuseProjectedArray(
          row.chips,
          prior?.value.connectActions,
          ({ ref }, previous) => remote(ref, previous),
        );
        if (
          prior &&
          prior.pins === options &&
          prior.value.open === open &&
          prior.value.tools === tools &&
          prior.value.connectActions === connectActions
        )
          return prior.value;
        const result: SkillsManagerRow = {
          ...row,
          open,
          tools,
          connectActions,
          ...(parent && { spaceLabel: parent.spaceLabel }),
          ...(options?.length === 1 && { pin: options[0]! }),
          ...(options && options.length > 1 && { pinChoices: options }),
          ...(row.ref.kind === "inventory" && {
            copyIdentity: inventoryCopyIdentity(entry, row.ref),
          }),
        };
        rowViews.set(row, { value: result, pins: options });
        return result;
      });
    const rawDetail = actions.currentDetail();
    let projectedDetail = detail;
    if (detail && rawDetail && !frozen) {
      const state = detailStatus ?? "current";
      const cached = detailViews.get(rawDetail) ?? {};
      projectedDetail = reuseUnchanged(cached[state] ?? cached.current, detail);
      cached[state] = projectedDetail;
      detailViews.set(rawDetail, cached);
    }
    const pins = view.visible
      ? resolveSkillsPins(
          authority.settings(),
          tab === "environment" ? null : (launch.project?.projectId ?? null),
          tab === "thread" || tab === "project" ? selectedDriver() : undefined,
          tab === "thread" ? launch.thread?.activePromptSkills : undefined,
          tab === "thread" || tab === "project" ? view.checkoutPrompts : undefined,
        )
      : resolveSkillsPins(undefined, null, undefined);
    let receipt = fileReceipt;
    if (receipt?.kind === "created" && receipt.createdCopy.kind === "discovered") {
      const { createdCopy } = receipt;
      const open = skillCapability(actions.files.createdCopyReadReason(createdCopy.ref));
      if (open !== createdCopy.open)
        receipt = reuseUnchanged(previous?.fileReceipt, {
          ...receipt,
          createdCopy: { ...createdCopy, open },
        });
    }
    const placement = operations.snapshot();
    const { checkoutPrompts: _checkoutPrompts, ...surfaceView } = view;
    const projected: SkillsManagerSnapshot = {
      ...surfaceView,
      ...(detailStatus && { detailStatus }),
      detail:
        frozen?.detail?.kind === rawDetail?.kind
          ? (frozen?.detail ?? projectedDetail)
          : projectedDetail,
      busy: busy || operations.busy(),
      fileReceipt: receipt,
      operation: frozen ? frozen.operation : placement.operation,
      operationHistory: frozen ? frozen.operationHistory : placement.operationHistory,
      scopeOperations:
        frozen?.scopeOperations ?? reuseUnchanged(previous?.scopeOperations, offers.scopeOffers()),
      unlistedPlacements:
        frozen?.unlistedPlacements ??
        reuseUnchanged(previous?.unlistedPlacements, offers.unlisted()),
      unlistedPlacementsTruncated:
        frozen?.unlistedPlacementsTruncated ?? offers.placementsTruncated(),
      packageTools,
      toolsTarget,
      reopenLocalTools: frozen
        ? frozen.reopenLocalTools
        : reuseUnchanged(previous?.reopenLocalTools, reopenLocalTools),
      connectToolsLaunch: frozen
        ? frozen.connectToolsLaunch
        : reuseUnchanged(previous?.connectToolsLaunch, connectToolsLaunch),
      controls:
        frozen?.controls ??
        reuseUnchanged(previous?.controls, {
          ...controls,
          openOperationHistory: operations.historyCapability(),
          createSkill: create,
          changeContext: skillCapability(),
          show: skillCapability(view.visible || view.suspended ? "already-visible" : null),
          hide: skillCapability(view.visible || view.suspended ? null : "hidden"),
          suspend: surface,
          refresh: surface,
          revalidate: surface,
          search: skillCapability(view.suspended ? "suspended" : null),
          setTeams: skillCapability(inactive ?? sources.connectReason()),
          retryTeams: skillCapability(sources.retryTeamsReason()),
          setLocalPackageFilter: skillCapability(sources.localFilterReason()),
          backToFirstResults: skillCapability(
            inactive ?? (sourceState.window ? null : "no-earlier-results"),
          ),
          returnToGroup: skillCapability(groupReason()),
          dismissFileReceipt: skillCapability(fileReceipt ? null : "no-receipt"),
        }),
      pinEditors: frozen?.pinEditors ?? reuseUnchanged(previous?.pinEditors, pinEditors),
      pinEdits: frozen?.pinEdits ?? reuseUnchanged(previous?.pinEdits, pinEdits),
      filePins: frozen?.filePins ?? reuseUnchanged(previous?.filePins, filePins),
      localSelectionEdits:
        frozen?.localSelectionEdits ??
        reuseUnchanged(previous?.localSelectionEdits, localSelectionEdits),
      tabs: reuseUnchanged(
        previous?.tabs,
        tabs.map((id, index) => ({
          id,
          selected: tab === id,
          available: !tabReason(id, launch),
          select: skillCapability(inactive ?? tabReason(id, launch)),
          count: frozen ? (frozen.tabs[index]?.count ?? null) : tabCounts[id],
        })),
      ),
      projectChoices: reuseUnchanged(
        previous?.projectChoices,
        launch.choices.map((project) => ({ project, select: surface })),
      ),
      target:
        frozen?.target ??
        reuseUnchanged(previous?.target, {
          id: targetId(),
          environmentId: view.context.environmentId,
          environmentLabel: view.visible
            ? authority.environmentLabel()
            : view.context.environmentId,
          project: projectTarget,
          checkout:
            projectTarget && launch.checkout && launch.cwd
              ? { kind: launch.checkout, path: launch.cwd }
              : null,
        }),
      ...reuseUnchanged(previous, sourceState),
      ...(frozen && {
        sources: frozen.sources,
        sourceProgress: frozen.sourceProgress,
        window: frozen.window,
        localPackageFilterEdit: frozen.localPackageFilterEdit,
        teamDirectoryRetry: frozen.teamDirectoryRetry,
      }),
      teams:
        frozen?.teams ??
        reuseUnchanged(
          previous?.teams,
          teams.map((team) => ({
            ...team,
            tools: skillCapability(actions.spaceToolsReason(team.ref)),
            publish: publishTo(team.ref),
          })),
        ),
      rows: rendered,
      emptyReason: frozen
        ? frozen.emptyReason
        : rendered.length
          ? null
          : sources.emptyReason(sourceState.sources),
      pinTarget:
        frozen?.pinTarget ??
        reuseUnchanged(
          previous?.pinTarget,
          edited
            ? {
                scope: edited.scope,
                ...(edited.driver && { driver: edited.driver }),
              }
            : null,
        ),
      configuredPins:
        frozen?.configuredPins ??
        reuseUnchanged(
          previous?.configuredPins,
          (edited ? configuredPins(edited) : []).map(
            (key) =>
              ({
                key,
                remove: removeConfiguredPin(key),
                status:
                  edited?.scope !== "environment" &&
                  view.checkoutPrompts &&
                  [...view.checkoutPrompts.skills, ...view.checkoutPrompts.instructions].some(
                    (name) => activePromptSkillKey(name) === activePromptSkillKey(key),
                  )
                    ? "present"
                    : evidence === null
                      ? "unknown"
                      : evidence.has(activePromptSkillKey(key))
                        ? "present"
                        : "missing",
              }) as const,
          ),
        ),
      paused: frozen?.paused ?? (view.visible && authority.paused()),
      locked: frozen?.locked ?? (view.visible && authority.locked()),
      pins: frozen?.pins ?? reuseUnchanged(previous?.pins, pins),
      creatableInstances:
        frozen?.creatableInstances ??
        reuseUnchanged(
          previous?.creatableInstances,
          instances.map((instance) => ({
            ...instance,
            create,
            locations: {
              user: { ...instance.locations.user, create },
              project: {
                ...(instance.locations.project ?? { root: null, pathPrecision: null }),
                create: skillCapability(
                  createReason ?? (instance.locations.project ? null : "needs-project"),
                ),
              },
            },
            pinAfterCreate: actions.files.pinAfterCreate(instance.driver),
          })),
        ),
      permissions: reuseUnchanged(previous?.permissions, {
        ...authority.permissions(actions.canAct()),
        ...actionPermissions,
      }),
    };
    offers.endProjection();
    const next = view.suspended
      ? (suspendCapabilities(projected) as SkillsManagerSnapshot)
      : projected;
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
    const inspect = input.commands.inspectCheckout;
    const values = Atom.make((get) => {
      const current = get(environment);
      const data = get(held);
      const launch = resolveSkillsLaunch(context, data);
      const checkoutPrompts =
        current.restricted || !current.authorization || current.authorization.session.teamHost
          ? undefined
          : get(
              checkoutPromptsAtom(
                inspect,
                current.config,
                context.environmentId,
                launch.project?.projectId,
                launch.checkout === "worktree" ? launch.thread?.threadId : undefined,
                launch.thread?.worktreePath,
              ),
            );
      return { environment: current, held: data, configured: get(connectConfig), checkoutPrompts };
    });
    let previous: ReturnType<(typeof values)["read"]> | undefined;
    const sync = () => {
      if (!view.visible || view.context !== context) return;
      const next = registry.get(values);
      const launch = resolveSkillsLaunch(context, next.held);
      const before = view.launch;
      const changed =
        !previous ||
        !sameAuthorization(previous.environment.authorization, next.environment.authorization) ||
        !sameSkillsTarget(before, launch) ||
        previous.environment.restricted !== next.environment.restricted;
      view = {
        ...view,
        checkoutPrompts: next.checkoutPrompts,
        launch: reuseUnchanged(before, launch),
      };
      const providersChanged =
        previous?.environment.config?.providers !== next.environment.config?.providers;
      const placementChanged =
        previous &&
        skillPlacementReady(previous.environment, context.environmentId) !==
          skillPlacementReady(next.environment, context.environmentId);
      if (previous && !sameSkillsTarget(before, launch)) operations.reset();
      else if (
        previous &&
        (previous.environment.authorization?.socket !== next.environment.authorization?.socket ||
          previous.environment.authorization?.route !== next.environment.authorization?.route ||
          placementChanged)
      )
        operations.connectionChanged();
      const connectChanged = previous && previous.configured !== next.configured;
      previous = next;
      if (connectChanged) {
        if (next.configured) sources.open(input.connect(actions.portable));
        else sources.disableConnect();
      }
      if (changed) {
        actions.launchChanged(before);
        sources.start();
      } else if (
        placementChanged ||
        (providersChanged && sources.snapshot().sourceProgress.inventory?.mode === "held")
      )
        sources.start("inventory");
      else onAuthorityChanged();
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
      actions.resume();
      authority.watchDestinations();
      bind();
      if (view.visible) {
        if (connectConfigured()) sources.open(input.connect(actions.portable));
        else sources.disableConnect();
      }
    } else {
      unwatch?.();
      unwatch = undefined;
      authority.clear();
      if (suspending) operations.suspend();
      else operations.reset(true);
      if (!suspending) {
        actions.reset(
          wantsDefaultTools(view.context) && view.context.requestedTab !== "connect",
          undefined,
          { keepClosedTools: true },
        );
        view = { ...view, launch: resolveSkillsLaunch(view.context, { projects: [] }) };
      }
      sources.close(suspending);
      if (suspending) actions.suspend();
      sources.render();
    }
    update();
  }
  const setVisible = (visible: boolean) => setSurface(visible ? "visible" : "hidden");
  function setContext(context: SkillsManagerLaunchContext) {
    if (disposed || reuseUnchanged(view.context, context) === view.context) return;
    const previous = view.context;
    const newConnectScope =
      context.connectScope === previous.connectScope ? undefined : context.connectScope;
    const carriedConnectTools =
      previous.requestedTab === "connect" &&
      context.requestedTab === "connect" &&
      wantsDefaultTools(previous);
    view = {
      ...view,
      context,
      tab: defaultTab(context),
      launch: resolveSkillsLaunch(context, { projects: [] }),
    };
    operations.reset();
    actions.reset(wantsDefaultTools(context) && !carriedConnectTools, newConnectScope);
    sources.setFilter(null, false);
    if (view.visible) bind();
    update();
  }
  update();
  return {
    ...actions.methods,
    ...operations.methods,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    createFilePath(instanceId, scope, name) {
      const instance = snapshot.creatableInstances.find((entry) => entry.instanceId === instanceId);
      return skillCreationPath(instance?.locations[scope] ?? null, name);
    },
    dismissFileReceipt() {
      fileReceipt = null;
      update();
    },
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
    returnToGroup() {
      if (!groupReason())
        setContext({ ...view.context, draftProjectId: null, requestedTab: "project" });
    },
    setTab(tab) {
      if (
        disposed ||
        view.suspended ||
        tab === view.tab ||
        (view.visible && tabReason(tab, view.launch))
      )
        return;
      const restart = (tab === "environment") !== (view.tab === "environment");
      operations.reset();
      view = { ...view, tab };
      actions.reset(false, undefined, { keepClosedTools: true });
      if (view.visible && restart) sources.start("inventory");
      else onSourcesChanged();
    },
    setQuery(query) {
      if (!disposed && !view.suspended && query !== view.query) {
        view = { ...view, query };
        sources.render();
        update();
      }
    },
    setTeamScopes(scopes) {
      if (!disposed && !view.suspended) sources.setTeams(scopes);
    },
    setTeamScope(scope, selected) {
      if (view.visible && !sources.connectReason()) sources.setTeamScope(scope, selected);
    },
    setLocalPackageFilter(id) {
      if (!disposed && !view.suspended && (!view.visible || !sources.localFilterReason()))
        sources.setFilter(id);
    },
    refresh() {
      if (view.visible) {
        registry.update(checkoutVersion(view.context.environmentId), (n) => n + 1);
        sources.refresh();
      }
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
