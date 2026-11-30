import {
  ActivePromptSkillName,
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  SERVER_OWNED_PROJECT_OVERRIDE_KEYS,
  SkillInventoryError,
  SKILL_INVENTORY_DELIVERY_CHANNELS,
  SKILL_INVENTORY_DISABLED_REASONS,
  SKILL_INVENTORY_ORIGINS,
  SKILL_INVENTORY_PROVENANCES,
  SKILL_INVENTORY_STATES,
  activePromptSkillCreationRoots,
  isManagedSettingPath,
  resolveProjectProviderInstanceEnabled,
  sessionGrantsScope,
  type ActivePromptCatalogCopy,
  type ActivePromptCreateSkillInput,
  type ActivePromptDeleteSkillResult,
  type ActivePromptReadSkillInput,
  type AuthSessionState,
  type EnvironmentId,
  type ProjectHarnessPinsView,
  type ProjectId,
  type ProviderDriverKind,
  type ServerConfig,
  type ServerSettingsPatch,
  type SkillInventoryPage,
  type SkillInventoryRow,
  type SkillInventoryTarget,
  type SkillReadFileResult,
  type SkillS0EditContext,
  type ThreadInstructionsReadResult,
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
import {
  LibraryOperationError,
  type LibraryCheckoutPin,
  type LibraryRevisionView,
  type LibrarySkillSummaryRecord,
} from "@t3tools/contracts/libraryRpc";
import type { WsConnectTeamRole } from "@t3tools/contracts/wsConnectAuth";
import { clearProjectSettingsOverrides } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  activePromptCopyMatchesFilePath,
  localActivePromptCatalog,
  unpinsAfterActivePromptDelete,
} from "../providerSkills.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  resolveSkillsLaunch,
  resolveSkillsPins,
  validateSkillsPinEdit,
  type SkillsHeldState,
  type SkillsLaunchContext,
  type SkillsResolvedLaunch,
  type SkillsTab,
} from "../skillsManager.ts";
import {
  createConnectSkillsWorkflow,
  type ConnectRegistryWorkflowOptions,
  type ConnectSkillsActionRef,
  type ConnectSkillsChunk,
  type ConnectSkillsContinuation,
  type ConnectSkillsObservation,
  type ConnectSkillsPublishReview,
  type ConnectSkillsPullReview,
  type ConnectSkillsResult,
  type ConnectSkillsScopeRef,
  type ConnectSkillsSpace,
  type ConnectSkillsStore,
} from "./connectRegistry.ts";
import type { createLibraryCommands } from "./library.ts";
import { checkoutLockAction } from "./libraryCheckout.ts";
import { canCommitLibrarySelection } from "./libraryWorkflow.ts";
import { runAtomCommand, squashAtomCommandFailure, type AtomCommand } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";
import { reuseUnchanged } from "./serverConfigProjection.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";
import type { createThreadEnvironmentAtoms } from "./threadCommands.ts";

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

type Server = ReturnType<typeof createServerEnvironmentAtoms>;
type Library = ReturnType<typeof createLibraryCommands>;
type Commands = Pick<
  Server,
  | "listSkillInventory"
  | "readSkillInventoryFile"
  | "listLibrarySkillSummaries"
  | "getProjectHarnessPins"
  | "setProjectHarnessPins"
  | "readThreadInstructions"
  | "readActivePromptSkill"
  | "writeActivePromptSkill"
  | "deleteActivePromptSkill"
  | "createActivePromptSkill"
  | "updateSettings"
> &
  Omit<Library, "authorMcpPackage"> &
  Pick<ReturnType<typeof createThreadEnvironmentAtoms>, "setActivePrompts">;

type Authorization = {
  readonly socket: object;
  readonly route: object;
  readonly session: AuthSessionState;
  readonly config: ServerConfig;
};
interface SkillsEnvironment {
  readonly config: ServerConfig | null;
  readonly authorization: Authorization | null;
}

type CommandName = keyof Commands;
type CommandInput<K extends CommandName> = Parameters<Commands[K]["run"]>[1]["input"];
type CommandCheck = <K extends CommandName>(
  name: K,
  input?: CommandInput<K>,
  destination?: EnvironmentId,
) => boolean;

const capabilityFor: Record<CommandName, (config: ServerConfig) => boolean> = {
  listSkillInventory: (c) => c.environment.capabilities.skillInventory === true,
  readSkillInventoryFile: (c) => c.environment.capabilities.skillInventory === true,
  readActivePromptSkill: (c) =>
    c.environment.capabilities.activePromptsCatalog === true &&
    c.environment.capabilities.skillInventory !== true,
  writeActivePromptSkill: (c) => c.environment.capabilities.activePromptsManage === true,
  deleteActivePromptSkill: (c) => c.environment.capabilities.activePromptsManage === true,
  createActivePromptSkill: (c) => c.environment.capabilities.activePromptsManage === true,
  setActivePrompts: (c) => c.environment.capabilities.activePrompts === true,
  updateSettings: (c) => c.environment.capabilities.activePrompts === true,
  getProjectHarnessPins: (c) => c.environment.capabilities.projectDriverPromptPins === true,
  setProjectHarnessPins: (c) => c.environment.capabilities.projectDriverPromptPins === true,
  readThreadInstructions: (c) => c.environment.capabilities.threadInstructionsRead === true,
  listLibrarySkillSummaries: (c) => c.librarySkillSummaries === 1,
  list: (c) => c.libraryManagement === 1,
  readRevision: (c) => c.librarySkillSummaries === 1 || c.libraryManagement === 1,
  inspect: (c) => c.libraryManagement === 1,
  import: (c) => c.libraryManagement === 1,
  getSelection: (c) => c.libraryManagement === 1,
  previewSelection: (c) => c.libraryManagement === 1,
  commitSelection: (c) => c.libraryManagement === 1,
  previewExport: (c) => c.libraryPortable === 1,
  exportRevision: (c) => c.libraryPortable === 1,
  importRevision: (c) => c.libraryPortable === 1,
  previewTransfer: (c) => c.libraryPortable === 1,
  transfer: (c) => c.libraryPortable === 1,
  inspectSource: (c) => c.librarySources === 1,
  importSource: (c) => c.librarySources === 1,
  inspectCheckout: (c) => c.libraryCheckoutLock === 1,
  writeCheckoutLock: (c) => c.libraryCheckoutLock === 1,
};

function allowsCommand(
  name: CommandName,
  authority: Authorization | null,
  input: unknown,
  grantedByCommand: () => boolean,
) {
  if (
    !authority ||
    !authority.session.authenticated ||
    authority.session.teamHost ||
    !capabilityFor[name](authority.config)
  )
    return false;
  const { config, session } = authority;
  if (
    name === "inspectCheckout" &&
    input &&
    typeof input === "object" &&
    "threadId" in input &&
    input.threadId !== undefined &&
    config.libraryCheckoutThreadInspect !== 1
  )
    return false;
  if (name === "setActivePrompts" && !sessionGrantsScope(session, AuthOrchestrationOperateScope))
    return false;
  if (name === "updateSettings" && !sessionGrantsScope(session, AuthSettingsWriteScope))
    return false;
  if (
    (name === "writeActivePromptSkill" || name === "deleteActivePromptSkill") &&
    !sessionGrantsScope(session, AuthFilesystemReadScope)
  )
    return false;
  return grantedByCommand();
}

function environmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  server: Pick<Server, "configValueAtom">,
) {
  const sessions = createEnvironmentSessionAtoms(runtime);
  const bootstraps = Atom.family((socket: RpcSession) => runtime.atom(socket.initialConfig));
  return Atom.family((id: EnvironmentId) =>
    Atom.make((get): SkillsEnvironment => {
      const config = get(server.configValueAtom(id));
      const socket = Option.getOrNull(
        AsyncResult.getOrElse(get(sessions.transportSessionAtom(id)), () =>
          Option.none<RpcSession>(),
        ),
      );
      // Saved routes include linked ordinary hosts. Team Host leases never enter this projection.
      const route = Option.getOrNull(get(sessions.preparedConnectionValueAtom(id)));
      if (!socket || !route) return { config, authorization: null };
      const bootstrap = get(bootstraps(socket));
      const checked = get(sessions.socketSessionStateAtom(id));
      return {
        config,
        authorization:
          bootstrap._tag === "Success" &&
          bootstrap.value.environment.environmentId === id &&
          checked._tag === "Success" &&
          checked.value.socket === socket &&
          "session" in checked.value
            ? { socket, route, config: bootstrap.value, session: checked.value.session }
            : null,
      };
    }),
  );
}

type LocalRef = Extract<SkillsRowRef, { kind: "local" }>;
type InventoryRef = Extract<SkillsRowRef, { kind: "inventory" }>;
type FileBinding = SkillS0EditContext;
type PinScope = "thread" | "project" | "environment" | "driver";
type RevisionKey = { readonly packageId: LibraryPackageId; readonly revisionId: LibraryRevisionId };

export type SkillsDetail =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly reason: string }
  | {
      readonly kind: "inventory";
      readonly row: SkillsRowView;
      readonly content: string | null;
      readonly status: SkillReadFileResult["status"] | "held";
      readonly truncated: boolean;
      readonly binding: FileBinding | null;
    }
  | {
      readonly kind: "pins";
      readonly scope: PinScope;
      readonly driver?: ProviderDriverKind;
      readonly stored: readonly string[] | null;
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
type SkillsSourceProgress = {
  readonly reason: string | null;
  readonly mode: "held" | "skills" | "packages";
  readonly inventory?: Pick<
    SkillInventoryPage,
    "coverage" | "checkout" | "instances" | "instancesTruncated"
  >;
};
type SkillsResult<A = void> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: string };

export interface SkillsManagerSnapshot extends SkillsShellSnapshot {
  readonly launch: SkillsResolvedLaunch;
  readonly detail: SkillsDetail | null;
  readonly busy: boolean;
  readonly visible: boolean;
  readonly query: string;
  readonly window: number;
  readonly localPackageFilter: LibraryPackageId | null;
  readonly teamScopes: readonly ConnectRegistryScope[];
  readonly teams: readonly Pick<ConnectSkillsSpace, "ref" | "displayName" | "role" | "status">[];
  readonly teamsStatus: ReturnType<ConnectSkillsStore["getSnapshot"]>["teamsStatus"];
  readonly sourceProgress: Readonly<Partial<Record<SkillsSourceId, SkillsSourceProgress>>>;
  readonly pins: ReturnType<typeof resolveSkillsPins>;
  readonly permissions: Readonly<
    Record<
      CommandName | "saveFile" | "deleteFile" | "writeLock" | "confirmPull" | "confirmPublish",
      boolean
    >
  >;
}

export interface SkillsManagerAdapter extends SkillsShellAdapter {
  readonly getSnapshot: () => SkillsManagerSnapshot;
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
    SkillsResult<{ readonly name: string; readonly discovered: boolean; readonly pinned: boolean }>
  >;
  saveFile(content: string): Promise<SkillsResult>;
  deleteFile(): Promise<SkillsResult<ActivePromptDeleteSkillResult>>;
  previewSelection(entries: readonly LibrarySelectionEntry[]): Promise<SkillsResult>;
  commitSelection(): Promise<SkillsResult>;
  writeLock(): Promise<SkillsResult>;
  previewPull(ref: ConnectSkillsActionRef, destination: EnvironmentId): Promise<SkillsResult>;
  previewPublish(ref: LocalRef, destination: ConnectSkillsScopeRef): Promise<SkillsResult>;
  confirmRelayReview(): Promise<SkillsResult>;
  removeRevision(ref: ConnectSkillsActionRef): Promise<SkillsResult>;
  retryTeams(): void;
  canUsePackageTools: CommandCheck;
}

interface RecordRow {
  readonly view: SkillsRowView;
  readonly search: string;
  readonly inventory?: SkillInventoryRow;
  readonly legacy?: {
    readonly input: ActivePromptReadSkillInput;
    readonly copy: ActivePromptCatalogCopy;
  };
  readonly remotePackage?: {
    readonly source: ConnectSkillsScopeRef;
    readonly packageId: LibraryPackageId;
  };
}

function recordRow(
  id: string,
  ref: SkillsRowRef,
  name: string,
  description?: string | null,
  badges: readonly string[] = [],
  keys: readonly (string | null)[] = [],
  chips: readonly SkillsRemoteChip[] = [],
): RecordRow {
  const excerpt = description?.slice(0, 256).replace(/[\uD800-\uDBFF]$/u, "") || null;
  return {
    view: { id, ref, name, description: excerpt, badges, chips },
    search: [name, excerpt, ...keys].join("\n").toLowerCase(),
  };
}

function knownTag(tags: readonly string[], value: string): boolean {
  return tags.includes(value);
}

function verifiedTags(row: SkillInventoryRow): boolean {
  return (
    knownTag(SKILL_INVENTORY_ORIGINS, row.origin) &&
    knownTag(SKILL_INVENTORY_STATES, row.state) &&
    knownTag(SKILL_INVENTORY_PROVENANCES, row.provenance) &&
    row.observations.every(
      (observation) =>
        knownTag(SKILL_INVENTORY_PROVENANCES, observation.provenance) &&
        (observation.disabledReason === undefined ||
          knownTag(SKILL_INVENTORY_DISABLED_REASONS, observation.disabledReason)) &&
        observation.deliveryChannels.every((channel) =>
          knownTag(SKILL_INVENTORY_DELIVERY_CHANNELS, channel),
        ),
    )
  );
}

function inventoryRows(
  environmentId: EnvironmentId,
  target: SkillInventoryTarget,
  page: SkillInventoryPage,
) {
  return page.rows.map((inventory): RecordRow => {
    const {
      copyId,
      identityMode,
      kind,
      state,
      origin,
      provenance,
      protected: protectedCopy,
    } = inventory;
    return {
      ...recordRow(
        JSON.stringify(["inventory", environmentId, copyId]),
        { kind: "inventory", environmentId, target, snapshotId: page.snapshotId, copyId },
        inventory.name,
        inventory.description,
        [
          verifiedTags(inventory) ? provenance : "unverified",
          ...(identityMode === "lexical" ? ["held"] : []),
          ...(kind === "virtual" ? ["virtual"] : []),
          ...(protectedCopy ? ["protected"] : []),
          ...(state !== "active" ? ["unknown-state"] : []),
          ...(origin === "supplemental" ? ["supplemental"] : []),
        ],
        [copyId, ...inventory.observations.map((entry) => entry.pinKey)],
      ),
      inventory,
    };
  });
}

function localRow(
  environmentId: EnvironmentId,
  key: RevisionKey,
  packageName: string | null,
  componentId: LibraryComponentId | null,
  name: string,
  description: string | undefined,
  badges: readonly string[],
) {
  const { packageId, revisionId } = key;
  return recordRow(
    JSON.stringify(["local", environmentId, packageId, revisionId, componentId]),
    { kind: "local", environmentId, packageId, revisionId, componentId },
    name,
    description,
    badges,
    [packageId, revisionId, componentId, packageName],
  );
}

function localSummaryRow(environmentId: EnvironmentId, item: LibrarySkillSummaryRecord) {
  return item.kind === "skill"
    ? localRow(
        environmentId,
        item,
        item.packageName,
        item.componentId,
        item.skillName,
        item.description,
        [],
      )
    : localRow(
        environmentId,
        item,
        item.packageName,
        null,
        item.packageName ?? item.packageId,
        undefined,
        [item.status],
      );
}

type HeadCursor = Extract<ConnectSkillsContinuation, { kind: "head-skills" }>;
type RemoteSummary = Pick<
  ConnectRegistryRevisionSummary,
  "name" | "publishedAt" | "summaryStatus" | "skills" | "skillsComplete"
> & { readonly publisher?: ConnectRegistryRevisionSummary["publisher"] | null };

function remoteRows(
  space: ConnectSkillsSpace,
  key: RevisionKey,
  head: RemoteSummary,
  cursor: string | null,
) {
  const ref: ConnectSkillsActionRef = {
    source: space.ref,
    packageId: key.packageId,
    revisionId: key.revisionId,
  };
  const chip: SkillsRemoteChip = {
    ref,
    role: space.role,
    displayName: space.displayName,
    publisher: head.publisher ?? null,
    publishedAt: head.publishedAt,
    summaryStatus: head.summaryStatus ?? "unknown",
    skillsComplete: head.skillsComplete === true,
    skillsNextCursor: cursor,
  };
  const make = (
    componentId: LibraryComponentId | null,
    name: string,
    description?: string,
    badges?: readonly string[],
  ) =>
    recordRow(
      JSON.stringify(["connect", key.packageId, key.revisionId, componentId]),
      { kind: "connect", actions: [ref], componentId },
      name,
      description,
      badges,
      [key.packageId, key.revisionId, componentId, head.name],
      [chip],
    );
  return head.skills?.length
    ? head.skills.map((skill) => make(skill.componentId, skill.name, skill.description))
    : [
        make(null, head.name ?? key.packageId, undefined, [
          head.summaryStatus !== "ok"
            ? (head.summaryStatus ?? "unknown")
            : head.skillsComplete
              ? "empty"
              : "incomplete",
        ]),
      ];
}

interface Page {
  readonly rows: readonly RecordRow[];
  offset: number;
}

interface Lane {
  readonly id: SkillsSourceId;
  rows: RecordRow[];
  page: Page | null;
  cursor: string | null;
  readonly heads: Map<LibraryPackageId, HeadCursor>;
  pending: boolean;
  status: SkillsSourceStatus;
  progress: SkillsSourceProgress;
  snapshotId: string | null;
  space?: ConnectSkillsSpace;
}

function makeLane(id: SkillsSourceId, mode: SkillsSourceProgress["mode"]): Lane {
  return {
    id,
    rows: [],
    page: null,
    cursor: null,
    heads: new Map(),
    pending: false,
    status: "loading",
    progress: { reason: null, mode },
    snapshotId: null,
  };
}

const WINDOW_SIZE = 1_000;
const AUTO_PAGES = 4;
const PAGE_LIMIT = 100;
const isInventoryError = Schema.is(SkillInventoryError);
const isLibraryError = Schema.is(LibraryOperationError);
const isSkillName = Schema.is(ActivePromptSkillName);
const staleReply = { ok: false, error: "stale" } as const;
const denied = { ok: false, error: "denied" } as const;
const done = { ok: true, value: undefined } as const;

function reason(error: unknown): string {
  if (isInventoryError(error) || isLibraryError(error)) return error.reason;
  if (error && typeof error === "object") {
    if ("error" in error && typeof error.error === "string") return error.error;
    if ("reason" in error && typeof error.reason === "string") return error.reason;
    if ("code" in error && typeof error.code === "string") return error.code;
  }
  return "operation-failed";
}

function isInvalidCursor(error: string): boolean {
  return error === "cursor-invalid" || error === "cursor-expired" || error === "snapshot-changed";
}

function more(lane: Lane) {
  return lane.page !== null || lane.cursor !== null || lane.heads.size > 0;
}

type HeadEvidence = {
  readonly source: ConnectSkillsScopeRef;
  readonly packageId: LibraryPackageId;
  readonly revisionId: LibraryRevisionId;
  readonly ids: Set<LibraryComponentId>;
  readonly publishedAt: string;
  complete: boolean;
};

function connectStatus(lane: Lane): SkillsSourceStatus {
  const status = lane.space?.status;
  if (status === "denied") return "denied";
  if (status === "unavailable" || status === "admission-refused") return "unavailable";
  if (status === "error" || lane.status === "error") return "error";
  if (status === "loading" || status === "idle" || lane.pending) return "loading";
  return lane.heads.size > 0 ? "truncated" : lane.status;
}

interface ShellInputs {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly context: SkillsLaunchContext;
  readonly held: (context: SkillsLaunchContext) => Atom.Atom<SkillsHeldState>;
  readonly environment: (environmentId: EnvironmentId) => Atom.Atom<SkillsEnvironment>;
  readonly commands: Commands;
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
  return createSkillsShellAdapter({
    registry,
    context,
    held,
    commands: { ...server, ...library, ...threads },
    environment: environmentAtoms(runtime, server),
    connect: (portableAvailable) =>
      createConnectSkillsWorkflow({
        ...options.connect,
        registry,
        portableAvailable,
        commands: library,
      }),
  });
}

type CommandValue<K extends CommandName> = Effect.Success<ReturnType<Commands[K]["run"]>>;
interface Panel {
  readonly lifetime: AbortController;
  readonly owners: readonly SkillsSourceId[];
  readonly destination?: { readonly id: EnvironmentId; readonly authorization: Authorization };
  stopWatching?: () => void;
  detail: SkillsDetail;
  busy: boolean;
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

export function createSkillsShellAdapter(input: ShellInputs): SkillsManagerAdapter {
  const { registry, commands } = input;
  let context = input.context;
  let tab = defaultTab(context);
  let packageTools = context.packageTools === true;
  let visible = false;
  let disposed = false;
  let query = "";
  let filter: LibraryPackageId | null = null;
  let window = 0;
  let automatic = 0;
  let nextLane = 0;
  let teamScopes: readonly ConnectRegistryScope[] = [];
  let observation: ConnectSkillsObservation | null = null;
  let panel: Panel | null = null;
  let launch = resolveSkillsLaunch(context, { projects: [] });
  let env: SkillsEnvironment | null = null;
  let listenInputs: (() => void) | undefined;
  let listenConnect: (() => void) | undefined;
  let connect: ConnectSkillsStore | undefined;
  let account: ReturnType<ConnectSkillsStore["getSnapshot"]>["account"] = null;
  let demanded: readonly ConnectRegistryScope[] = [];
  const listeners = new Set<() => void>();
  const lanes = new Map<SkillsSourceId, Lane>();
  const counts = new Map<string, number>();
  const evidence = new Map<string, HeadEvidence>();
  const currentHeads = new Map<string, LibraryRevisionId>();
  const requests = new Map<Lane, AbortController>();
  let rowsChanged = true;
  let merged: readonly RecordRow[] = [];
  let snapshot: SkillsManagerSnapshot;
  const settings = () =>
    env?.authorization?.session.authenticated && !env.authorization.session.teamHost
      ? env.config?.settings
      : undefined;
  const paused = () => settings()?.activePromptsEnabled === false;
  const locked = () =>
    isManagedSettingPath(env?.config?.managedPolicy, "defaultActivePromptSkills") ||
    (paused() && isManagedSettingPath(env?.config?.managedPolicy, "activePromptsEnabled"));
  const targeted = () => launch.inventoryTarget !== null;
  const selectedDriver = () => {
    const driver = env?.config?.providers.find(
      ({ instanceId }) => instanceId === launch.instanceId,
    )?.driver;
    return driver ?? (launch.thread === null ? context.requestedDriver : undefined);
  };
  const pins = () =>
    resolveSkillsPins(
      settings(),
      tab === "environment" ? null : (launch.project?.projectId ?? null),
      tab === "thread" || tab === "project" ? selectedDriver() : undefined,
      tab === "thread" ? launch.thread?.activePromptSkills : undefined,
    );
  const authority = (id: EnvironmentId) =>
    visible ? registry.get(input.environment(id)).authorization : null;
  const allowed: CommandCheck = (name, payload, id = context.environmentId) =>
    visible &&
    targeted() &&
    allowsCommand(name, authority(id), payload, () => {
      const command = commands[name];
      return !("permissionAtom" in command) || registry.get(command.permissionAtom(id, payload));
    });

  async function call<K extends CommandName>(
    name: K,
    payload: CommandInput<K>,
    signal: AbortSignal,
  ): Promise<CommandValue<K>> {
    const environmentId = context.environmentId;
    const command = commands[name] as AtomCommand<
      { readonly input: CommandInput<K>; readonly environmentId: EnvironmentId },
      CommandValue<K>,
      unknown
    >;
    if (signal.aborted) throw staleReply;
    if (!allowed(name, payload)) throw { reason: "denied" };
    const result = await runAtomCommand(
      registry,
      command,
      { environmentId, input: payload },
      { reportFailure: false, signal },
    );
    if (signal.aborted) throw staleReply;
    if (result._tag !== "Success") throw squashAtomCommandFailure(result);
    return result.value;
  }

  function closePanel() {
    if (!panel) return;
    const current = panel;
    panel = null;
    current.lifetime.abort();
    current.stopWatching?.();
    const detail = current.detail;
    if (detail.kind === "pull" || detail.kind === "publish")
      connect?.cancelReview(detail.review.reviewId);
  }

  function takeCount(row: RecordRow) {
    const id = row.view.id;
    const count = counts.get(id) ?? 0;
    if (count <= 1) counts.delete(id);
    else counts.set(id, count - 1);
  }

  function dropLane(id: SkillsSourceId) {
    const lane = lanes.get(id);
    if (!lane) return;
    lanes.delete(id);
    requests.get(lane)?.abort();
    requests.delete(lane);
    for (const row of lane.rows) takeCount(row);
    if (panel?.owners.includes(lane.id)) closePanel();
    rowsChanged = true;
  }

  function clearLanes() {
    closePanel();
    pinEditor = null;
    for (const id of lanes.keys()) dropLane(id);
    evidence.clear();
    currentHeads.clear();
    window = 0;
    automatic = 0;
    nextLane = 0;
  }

  function drain(lane: Lane) {
    const page = lane.page;
    if (!page) return;
    while (page.offset < page.rows.length) {
      const entry = page.rows[page.offset]!;
      const key = entry.view.id;
      const count = counts.get(key) ?? 0;
      if (count === 0 && counts.size >= WINDOW_SIZE) return;
      counts.set(key, count + 1);
      lane.rows.push(entry);
      page.offset++;
      rowsChanged = true;
    }
    lane.page = null;
  }

  function advance() {
    closePanel();
    window++;
    const initial: ("inventory" | "local")[] = [];
    for (const [lane, controller] of requests) {
      if ((lane.id === "inventory" || lane.id === "local") && lane.status === "loading")
        initial.push(lane.id);
      controller.abort();
      lane.pending = false;
    }
    requests.clear();
    rowsChanged = true;
    counts.clear();
    for (const lane of lanes.values()) {
      lane.rows = [];
      drain(lane);
    }
    for (const id of initial) restart(id);
  }

  function setPage(lane: Lane, rows: readonly RecordRow[], cursor?: string | null) {
    if (cursor !== undefined) lane.cursor = cursor;
    lane.page = { rows, offset: 0 };
    drain(lane);
  }

  function mapChips(lane: Lane, change: (chip: SkillsRemoteChip) => SkillsRemoteChip) {
    const map = (row: RecordRow): RecordRow => {
      const chips = row.view.chips.map(change);
      return sameArray(row.view.chips, chips) ? row : { ...row, view: { ...row.view, chips } };
    };
    lane.rows = lane.rows.map(map);
    if (lane.page) lane.page = { ...lane.page, rows: lane.page.rows.map(map) };
    rowsChanged = true;
  }

  function mergeRows() {
    if (!rowsChanged) return;
    const byId = new Map<string, RecordRow>();
    const previous = new Map(merged.map((entry) => [entry.view.id, entry]));
    for (const lane of lanes.values()) {
      for (const row of lane.rows) {
        const prior = byId.get(row.view.id);
        if (!prior) {
          byId.set(row.view.id, row);
        } else if (prior.view.ref.kind === "connect" && row.view.ref.kind === "connect") {
          const chips = [...prior.view.chips, ...row.view.chips];
          const cached = previous.get(row.view.id);
          byId.set(
            row.view.id,
            cached && sameArray(cached.view.chips, chips)
              ? cached
              : {
                  ...prior,
                  view: {
                    ...prior.view,
                    chips,
                    ref: { ...prior.view.ref, actions: chips.map(({ ref }) => ref) },
                  },
                },
          );
        }
      }
    }
    merged = [...byId.values()];
    rowsChanged = false;
  }

  function recordHead(
    space: ConnectSkillsSpace,
    key: RevisionKey,
    head: RemoteSummary,
    append: boolean,
  ) {
    const id = JSON.stringify([space.ref.scope, key.packageId, key.revisionId]);
    const previous = evidence.get(id);
    if (append && (!previous || previous.source !== space.ref)) return;
    const item: HeadEvidence = previous ?? {
      source: space.ref,
      packageId: key.packageId,
      revisionId: key.revisionId,
      publishedAt: head.publishedAt,
      ids: new Set(),
      complete: false,
    };
    if (!append) {
      item.ids.clear();
      item.complete = false;
    }
    if (head.summaryStatus === "ok") {
      for (const skill of head.skills ?? []) {
        if (item.ids.size < 1024) item.ids.add(skill.componentId);
      }
    }
    item.complete = head.summaryStatus === "ok" && (head.skillsComplete === true || item.complete);
    evidence.delete(id);
    evidence.set(id, item);
    if (!append) currentHeads.set(JSON.stringify([space.ref.scope, key.packageId]), key.revisionId);
    if (evidence.size > 8) {
      const removed = evidence.entries().next().value!;
      evidence.delete(removed[0]);
      const expiredKey = JSON.stringify([removed[1].source.scope, removed[1].packageId]);
      if (currentHeads.get(expiredKey) === removed[1].revisionId) currentHeads.delete(expiredKey);
    }
  }

  function setConnectPage(lane: Lane, space: ConnectSkillsSpace, chunk: ConnectSkillsChunk) {
    lane.status = "ready";
    lane.progress = { reason: null, mode: space.mode === "skills" ? "skills" : "packages" };
    const rows: RecordRow[] = [];
    if (chunk.kind === "packages") {
      for (const pkg of chunk.packages) {
        const head = pkg.head;
        if (!head) {
          rows.push({
            ...recordRow(
              JSON.stringify(["connect-package", space.ref.scope, pkg.packageId]),
              { kind: "connect", actions: [], componentId: null },
              pkg.packageId,
              null,
              ["package"],
            ),
            remotePackage: { source: space.ref, packageId: pkg.packageId },
          });
          continue;
        }
        const key = { packageId: pkg.packageId, revisionId: head.revisionId };
        recordHead(space, key, head, false);
        rows.push(...remoteRows(space, key, head, head.skillsNextCursor));
        if (head.skillsNextCursor !== null) {
          lane.heads.set(pkg.packageId, {
            kind: "head-skills",
            ...key,
            cursor: head.skillsNextCursor,
          });
        }
      }
      setPage(lane, rows, chunk.nextCursor);
    } else {
      if (chunk.nextCursor === null) lane.heads.delete(chunk.packageId);
      else
        lane.heads.set(chunk.packageId, {
          kind: "head-skills",
          packageId: chunk.packageId,
          revisionId: chunk.revisionId,
          cursor: chunk.nextCursor,
        });
      for (const revision of chunk.revisions) {
        recordHead(space, revision, revision, true);
        rows.push(...remoteRows(space, revision, revision, chunk.nextCursor));
        mapChips(lane, (chip) =>
          chip.ref.packageId === chunk.packageId && chip.ref.revisionId === chunk.revisionId
            ? {
                ...chip,
                skillsComplete: revision.skillsComplete === true,
                skillsNextCursor: chunk.nextCursor,
              }
            : chip,
        );
      }
      setPage(lane, rows);
    }
  }

  async function load(lane: Lane, initial: boolean, refresh = false, head?: HeadCursor) {
    if (!visible || lane.pending || lane.page || (counts.size >= WINDOW_SIZE && !initial)) return;
    const signalController = new AbortController();
    const signal = signalController.signal;
    requests.set(lane, signalController);
    lane.pending = true;
    const current = () => !signal.aborted && visible && lanes.get(lane.id) === lane;
    try {
      const cursor = initial ? undefined : (lane.cursor ?? undefined);
      if (lane.id === "inventory") {
        const target =
          tab === "environment" ? ({ kind: "environment" } as const) : launch.inventoryTarget!;
        const page = await call(
          "listSkillInventory",
          {
            target,
            limit: PAGE_LIMIT,
            ...(cursor === undefined ? {} : { cursor }),
            ...(refresh ? { refresh: true } : {}),
          },
          signal,
        );
        if (!current()) return;
        if (lane.snapshotId !== null && lane.snapshotId !== page.snapshotId)
          throw { reason: "snapshot-changed" };
        lane.snapshotId = page.snapshotId;
        const { coverage, checkout, instances, instancesTruncated } = page;
        lane.status =
          coverage === "partial-truncated" ||
          instancesTruncated ||
          page.rows.some((row) => row.aliasesTruncated || row.observationsTruncated)
            ? "truncated"
            : coverage === "held"
              ? "ready"
              : "partial";
        lane.progress = {
          reason: coverage,
          mode: "skills",
          inventory: { coverage, checkout, instances, instancesTruncated },
        };
        setPage(lane, inventoryRows(context.environmentId, target, page), page.nextCursor);
      } else if (lane.id === "local") {
        if (lane.progress.mode === "packages") {
          const packages = await call("list", {}, signal);
          if (!current()) return;
          lane.status = "ready";
          setPage(
            lane,
            packages.flatMap((pkg) => {
              const revision = pkg.revisions[0];
              return revision && (!filter || filter === pkg.packageId)
                ? [
                    localRow(
                      context.environmentId,
                      revision,
                      revision.name,
                      null,
                      revision.name ?? pkg.packageId,
                      undefined,
                      ["package"],
                    ),
                  ]
                : [];
            }),
            null,
          );
        } else {
          const page = await call(
            "listLibrarySkillSummaries",
            {
              limit: PAGE_LIMIT,
              ...(cursor === undefined ? {} : { cursor }),
              ...(filter === null ? {} : { packageId: filter }),
            },
            signal,
          );
          if (!current()) return;
          lane.status =
            page.status === "ready"
              ? "ready"
              : page.status === "indexing"
                ? "partial"
                : "truncated";
          lane.progress = { reason: page.status, mode: "skills" };
          setPage(
            lane,
            page.items.map((item) => localSummaryRow(context.environmentId, item)),
            page.nextCursor,
          );
        }
      } else {
        if (!lane.space || !connect) return;
        const continuation =
          head ?? (cursor !== undefined ? ({ kind: "packages", cursor } as const) : null);
        if (!continuation) return;
        const result = await connect.loadMore(lane.space.ref, continuation);
        if (!current()) return;
        if (!result.ok) throw { reason: result.error };
        setConnectPage(lane, lane.space, result.value);
      }
    } catch (error) {
      if (!current()) return;
      const failure = reason(error);
      if (!initial && isInvalidCursor(failure)) {
        restart(lane.id);
      } else {
        lane.status = failure === "denied" || failure === "scope-required" ? "denied" : "error";
        lane.progress = { ...lane.progress, reason: failure };
      }
    } finally {
      if (current()) {
        lane.pending = false;
        requests.delete(lane);
        update();
        pump();
      }
    }
  }

  function heldInventory(lane: Lane) {
    const target =
      tab === "environment" ? ({ kind: "environment" } as const) : launch.inventoryTarget!;
    const cwd = target.kind === "environment" ? null : launch.cwd;
    const held = localActivePromptCatalog(env?.config?.providers ?? [], cwd);
    lane.status = held.instances.some(({ status }) => status === "pending" || status === "failed")
      ? "partial"
      : "ready";
    lane.progress = { mode: "held", reason: "held" };
    const snapshotId = `held:${window}`;
    setPage(
      lane,
      held.skills.flatMap(({ name, copies }) =>
        copies.map((copy) => {
          const instanceId = copy.instanceIds[0] ?? copy.listings[0]?.instanceId;
          return {
            ...recordRow(
              JSON.stringify(["held", name, copy.id]),
              {
                kind: "inventory",
                environmentId: context.environmentId,
                target,
                copyId: copy.id,
                snapshotId,
              },
              name,
              copy.description,
              ["held", ...(copy.managed === undefined ? [] : [copy.managed])],
            ),
            ...(instanceId !== undefined && isSkillName(name)
              ? { legacy: { copy, input: { instanceId, cwd, skillName: name } } }
              : {}),
          };
        }),
      ),
    );
  }

  function startEnvironment(id: "inventory" | "local", refresh = false) {
    if (!targeted()) return;
    const auth = env?.authorization;
    const caps = auth?.config.environment.capabilities;
    const rich =
      id === "inventory" ? caps?.skillInventory === true : auth?.config.librarySkillSummaries === 1;
    const lane = makeLane(id, rich ? "skills" : id === "inventory" ? "held" : "packages");
    lanes.set(id, lane);
    if (rich && allowed(id === "inventory" ? "listSkillInventory" : "listLibrarySkillSummaries")) {
      void load(lane, true, refresh);
    } else if (
      id === "inventory" &&
      !rich &&
      auth &&
      !auth.session.teamHost &&
      sessionGrantsScope(auth.session, AuthOrchestrationReadScope)
    ) {
      heldInventory(lane);
    } else if (id === "local" && !rich && allowed("list")) {
      void load(lane, true);
    } else {
      lane.status = auth && (rich || auth.session.teamHost) ? "denied" : "unavailable";
    }
  }

  function syncConnect() {
    if (!visible || !connect) return;
    const shared = connect.getSnapshot();
    if (account !== shared.account) {
      account = shared.account;
      closePanel();
      pinEditor = null;
      evidence.clear();
      currentHeads.clear();
      const interrupted: ("inventory" | "local")[] = [];
      for (const lane of lanes.values()) {
        if (lane.id !== "inventory" && lane.id !== "local") dropLane(lane.id);
        else if (lane.pending) {
          interrupted.push(lane.id);
          dropLane(lane.id);
        }
      }
      for (const id of interrupted) startEnvironment(id);
    }
    for (const lane of lanes.values()) {
      if (lane.id !== "inventory" && lane.id !== "local" && !demanded.includes(lane.id))
        dropLane(lane.id);
    }
    for (const scope of demanded) {
      const space = shared.spaces.find(({ ref }) => ref.scope === scope);
      const before = lanes.get(scope)?.space;
      if (before === space && lanes.has(scope)) continue;
      const authorityChanged = before?.ref !== space?.ref;
      if (authorityChanged) {
        for (const [key, value] of evidence) if (value.source.scope === scope) evidence.delete(key);
      }
      if (authorityChanged || before?.first !== space?.first) {
        dropLane(scope);
        for (const key of currentHeads.keys()) {
          if (key.startsWith(JSON.stringify([scope]).slice(0, -1))) currentHeads.delete(key);
        }
      } else if (
        before?.role !== space?.role ||
        before?.displayName !== space?.displayName ||
        before?.stale !== space?.stale
      ) {
        const lane = lanes.get(scope);
        if (lane && panel?.owners.includes(lane.id)) closePanel();
        if (lane && space) {
          mapChips(lane, (chip) => ({ ...chip, displayName: space.displayName, role: space.role }));
        }
      }
      const lane =
        lanes.get(scope) ?? makeLane(scope, space?.mode === "skills" ? "skills" : "packages");
      lanes.set(scope, lane);
      if (space) lane.space = space;
      if (space?.first && (authorityChanged || before?.first !== space.first))
        setConnectPage(lane, space, space.first);
      else if (!space)
        lane.status = shared.account && scope === "private" ? "loading" : "unavailable";
    }
    update();
    pump();
  }

  function bindDemand() {
    if (!connect || !visible) return;
    const scopes = ["private" as const, ...teamScopes];
    if (observation && sameArray(demanded, scopes)) {
      syncConnect();
      return;
    }
    demanded = scopes;
    const demand = { visible: true, scopes };
    if (observation) observation.setDemand(demand);
    else {
      const next = connect.observeSkillSummaries(demand);
      if (visible) observation = next;
      else next.dispose();
    }
    syncConnect();
  }

  function restart(source: SkillsSourceId, refresh = false) {
    const space = lanes.get(source)?.space;
    dropLane(source);
    if (source === "inventory" || source === "local") startEnvironment(source, refresh);
    else if (space && connect) {
      const lane = makeLane(source, space.mode === "skills" ? "skills" : "packages");
      lane.space = space;
      lanes.set(source, lane);
      void connect.retrySpace(space.ref);
    }
    update();
  }

  function startSources(refresh = false) {
    if (!visible) return;
    if (!lanes.has("inventory")) startEnvironment("inventory", refresh);
    if (!lanes.has("local")) startEnvironment("local");
    bindDemand();
    update();
  }

  function requestMore(lane: Lane, head?: HeadCursor) {
    if (
      lane.pending ||
      lane.page ||
      lane.space?.stale ||
      (lane.space && lane.space.status !== "ready")
    )
      return false;
    const nextHead = head ?? lane.heads.values().next().value;
    if (!nextHead && lane.cursor === null) return false;
    void load(lane, false, false, nextHead);
    return true;
  }

  function pump() {
    if (!visible) return;
    if (
      window !== 0 ||
      counts.size >= WINDOW_SIZE ||
      automatic >= AUTO_PAGES ||
      [...lanes.values()].some((lane) => lane.pending)
    )
      return;
    const candidates = [...lanes.values()];
    for (let index = 0; index < candidates.length; index++) {
      const candidate = candidates[nextLane++ % candidates.length]!;
      if (candidate.status !== "error" && requestMore(candidate)) {
        automatic++;
        update();
        return;
      }
    }
  }

  function bindInputs() {
    listenInputs?.();
    const selected = context;
    const values = Atom.make((get) => ({
      held: get(input.held(selected)),
      env: get(input.environment(selected.environmentId)),
    }));
    const sync = () => {
      if (!visible || context !== selected) return;
      const next = registry.get(values);
      const resolved = resolveSkillsLaunch(context, next.held);
      const changed =
        launch.kind !== resolved.kind ||
        launch.cwd !== resolved.cwd ||
        launch.project?.workspaceRoot !== resolved.project?.workspaceRoot ||
        launch.project?.projectId !== resolved.project?.projectId ||
        launch.thread?.threadId !== resolved.thread?.threadId ||
        launch.instanceId !== resolved.instanceId ||
        !sameAuthorization(env?.authorization ?? null, next.env.authorization);
      const providersChanged = env?.config?.providers !== next.env.config?.providers;
      env = next.env;
      launch = resolved;
      if (changed || lanes.size === 0) {
        clearLanes();
        startSources();
      } else if (providersChanged && lanes.get("inventory")?.progress.mode === "held")
        restart("inventory");
      else update();
    };
    listenInputs = registry.subscribe(values, sync);
    sync();
  }

  function setVisible(next: boolean) {
    if (disposed || visible === next) return;
    visible = next;
    if (next) {
      connect ??= input.connect((id) => {
        const destination = panel?.destination;
        if (
          !destination ||
          destination.id !== id ||
          !sameAuthorization(destination.authorization, authority(id))
        )
          return false;
        return panel?.detail.kind === "pull"
          ? allowed("importRevision", undefined, id)
          : allowed("exportRevision", undefined, id);
      });
      listenConnect = connect.subscribe(syncConnect);
      account = connect.getSnapshot().account;
      bindInputs();
    } else {
      listenInputs?.();
      listenConnect?.();
      listenInputs = listenConnect = undefined;
      clearLanes();
      observation?.dispose();
      observation = null;
      demanded = [];
      env = null;
      account = null;
      launch = resolveSkillsLaunch(context, { projects: [] });
      update();
    }
  }

  function findRow(ref: SkillsRowRef) {
    mergeRows();
    return visible ? merged.find((row) => row.view.ref === ref) : undefined;
  }

  function exactSpace(ref: ConnectSkillsScopeRef) {
    const space = connect?.getSnapshot().spaces.find(({ ref: candidate }) => ref === candidate);
    return visible &&
      demanded.includes(ref.scope) &&
      space?.status === "ready" &&
      !space.stale &&
      space.role !== null
      ? space
      : null;
  }

  function pickSource(row: RecordRow, source?: ConnectSkillsScopeRef) {
    const refs = row.view.chips.map(({ ref }) => ref);
    const picked =
      source === undefined
        ? refs.length === 1
          ? refs[0]
          : undefined
        : refs.find(({ source: ref }) => ref === source);
    return picked && exactSpace(picked.source) ? picked : undefined;
  }

  function liveAction(ref: ConnectSkillsActionRef) {
    mergeRows();
    return (
      exactSpace(ref.source) !== null &&
      (merged.some(({ view }) => view.chips.some((chip) => chip.ref === ref)) ||
        (panel?.detail.kind === "package" && panel.detail.actions.includes(ref)))
    );
  }

  function newPanel(owners: readonly SkillsSourceId[] = [], destination?: Panel["destination"]) {
    closePanel();
    const current: Panel = {
      lifetime: new AbortController(),
      owners,
      detail: { kind: "loading" },
      busy: false,
      ...(destination === undefined ? {} : { destination }),
    };
    panel = current;
    if (destination) {
      current.stopWatching = registry.subscribe(
        input.environment(destination.id),
        ({ authorization }) => {
          if (panel === current && !sameAuthorization(destination.authorization, authorization)) {
            closePanel();
            update();
          }
        },
      );
    }
    return current;
  }

  function settle<A>(
    current: Panel,
    operation: (signal: AbortSignal) => Promise<A>,
  ): Promise<SkillsResult<A>> {
    if (!visible || panel !== current || current.busy) return Promise.resolve(denied);
    current.busy = true;
    update();
    const { signal } = current.lifetime;
    return new Promise((resolve) => {
      const cancel = () => resolve(staleReply);
      if (signal.aborted) {
        cancel();
        return;
      }
      signal.addEventListener("abort", cancel, { once: true });
      const finish = (outcome: SkillsResult<A>) => {
        signal.removeEventListener("abort", cancel);
        if (signal.aborted) return;
        current.busy = false;
        if (!outcome.ok && current.detail.kind === "loading")
          current.detail = { kind: "error", reason: outcome.error };
        update();
        resolve(outcome);
      };
      void operation(signal).then(
        (value) => finish({ ok: true, value }),
        (error: unknown) => finish({ ok: false, error: reason(error) }),
      );
    });
  }

  function useDetail<K extends SkillsDetail["kind"], A>(
    kind: K,
    run: (
      detail: Extract<SkillsDetail, { kind: K }>,
      panel: Panel,
      signal: AbortSignal,
    ) => Promise<A>,
  ) {
    const current = panel;
    const detail = current?.detail;
    if (!current || detail?.kind !== kind) return Promise.resolve(denied);
    return settle(current, (signal) =>
      run(detail as Extract<SkillsDetail, { kind: K }>, current, signal),
    );
  }

  function open(
    owners: readonly SkillsSourceId[],
    read: (signal: AbortSignal) => Promise<SkillsDetail>,
  ) {
    const current = newPanel(owners);
    return settle(current, async (signal) => {
      const detail = await read(signal);
      if (!signal.aborted) current.detail = detail;
    });
  }

  function legacyDetail(
    row: RecordRow,
    value: Awaited<ReturnType<typeof call<"readActivePromptSkill">>>,
  ): SkillsDetail {
    const exact =
      row.legacy &&
      value.filePath &&
      activePromptCopyMatchesFilePath(row.legacy.copy, value.filePath);
    const found = Boolean(exact && value.found);
    const binding =
      found &&
      row.legacy &&
      !value.truncated &&
      !row.legacy.copy.managed &&
      !value.managed &&
      value.fileId &&
      value.revision
        ? {
            ...row.legacy.input,
            fileId: value.fileId,
            revision: value.revision,
            canEdit: value.editable,
            canDelete: value.deletable,
          }
        : null;
    return {
      kind: "inventory",
      row: row.view,
      status: found ? "found" : (value.unavailableReason ?? "missing"),
      content: found ? value.rawContent : null,
      truncated: value.truncated,
      binding,
    };
  }

  function openInventory(row: RecordRow, ref: InventoryRef) {
    return open([ref.kind], async (signal) => {
      if (row.legacy && allowed("readActivePromptSkill", row.legacy.input)) {
        return legacyDetail(row, await call("readActivePromptSkill", row.legacy.input, signal));
      }
      const item = row.inventory;
      if (
        item?.kind !== "file" ||
        item.identityMode !== "canonical" ||
        !verifiedTags(item) ||
        !allowed("readSkillInventoryFile", ref)
      ) {
        return {
          kind: "inventory",
          row: row.view,
          status: item?.kind === "virtual" ? "virtual" : "held",
          content: null,
          truncated: false,
          binding: null,
        };
      }
      const { target, copyId, snapshotId } = ref;
      try {
        const value = await call("readSkillInventoryFile", { target, snapshotId, copyId }, signal);
        if (value.copyId !== copyId) throw { reason: "stale" };
        const verified = lanes.get("inventory")?.progress.inventory;
        if (value.status !== "found")
          return {
            kind: "inventory",
            row: row.view,
            status: value.status,
            content: null,
            truncated: false,
            binding: null,
          };
        return {
          kind: "inventory",
          row: row.view,
          status: "found",
          content: value.content,
          truncated: value.truncated,
          binding:
            !item.protected &&
            verified !== undefined &&
            verified.checkout !== "worktree-missing" &&
            verified.checkout !== "held" &&
            verified.coverage !== "partial-pending" &&
            verified.coverage !== "partial-no-fs-read" &&
            !value.truncated &&
            value.validUtf8
              ? (value.s0EditContext ?? null)
              : null,
        };
      } catch (error) {
        if (!signal.aborted && isInvalidCursor(reason(error))) restart("inventory");
        throw error;
      }
    });
  }

  function inspectCheckout(registered: boolean, signal: AbortSignal) {
    const projectId = launch.project?.projectId;
    const threadId =
      !registered && launch.checkout === "worktree" ? launch.thread?.threadId : undefined;
    if (!projectId) return null;
    const payload = { projectId, ...(threadId === undefined ? {} : { threadId }) };
    return allowed("inspectCheckout", payload) ? call("inspectCheckout", payload, signal) : null;
  }

  function openLocal(ref: LocalRef) {
    const { packageId, revisionId } = ref;
    return open([ref.kind], async (signal) => {
      const revision = await call("readRevision", { packageId, revisionId }, signal);
      if (revision.summary.packageId !== packageId || revision.summary.revisionId !== revisionId)
        throw { reason: "stale" };
      const projectId = launch.project?.projectId;
      const selection =
        projectId && allowed("getSelection")
          ? await call("getSelection", { projectId }, signal)
          : null;
      if (selection && selection.projectId !== projectId) throw staleReply;
      return {
        kind: "local",
        ref,
        revision,
        selection,
        checkout: await inspectCheckout(false, signal),
      };
    });
  }

  function scopePins(scope: PinScope, driver?: ProviderDriverKind) {
    const values = settings();
    const projectId = launch.project?.projectId;
    const project = projectId ? values?.projectSettingsOverrides[projectId] : undefined;
    const environment = values?.defaultActivePromptSkills ?? [];
    const projectPins = project?.defaultActivePromptSkills;
    if (scope === "environment") return { stored: environment, inherited: environment };
    if (scope === "project") return { stored: projectPins ?? null, inherited: environment };
    const driverPins =
      driver === undefined ? undefined : project?.activePromptSkillsByDriver?.[driver];
    return scope === "driver"
      ? { stored: driverPins ?? null, inherited: projectPins ?? environment }
      : {
          stored: launch.thread?.activePromptSkills ?? null,
          inherited: driverPins ?? projectPins ?? environment,
        };
  }

  function pinScopeAvailable(scope: PinScope) {
    if (scope === "driver") return launch.project !== null && allowed("setProjectHarnessPins");
    if (scope === "thread") return launch.thread !== null && allowed("setActivePrompts");
    return (scope !== "project" || launch.project !== null) && allowed("updateSettings");
  }

  async function readPins(
    driver: ProviderDriverKind,
    projectId: ProjectId,
    signal: AbortSignal,
  ): Promise<SkillsDetail> {
    let afterDriver: ProviderDriverKind | undefined;
    do {
      const editor = await call(
        "getProjectHarnessPins",
        { projectId, ...(afterDriver === undefined ? {} : { afterDriver }) },
        signal,
      );
      if (editor.projectId !== projectId) throw staleReply;
      const entry = editor.entries.find((candidate) => candidate.driver === driver);
      if (entry || editor.nextDriver === null || editor.nextDriver >= driver) {
        return {
          kind: "pins",
          scope: "driver",
          driver,
          stored: entry?.skillNames ?? null,
          lockedByPolicy: editor.lockedByPolicy,
        };
      }
      if (afterDriver !== undefined && editor.nextDriver <= afterDriver)
        throw { reason: "operation-failed" };
      afterDriver = editor.nextDriver;
    } while (!signal.aborted);
    throw staleReply;
  }

  async function writePins(
    current: Panel,
    detail: Extract<SkillsDetail, { kind: "pins" }>,
    names: readonly string[] | null,
    signal: AbortSignal,
  ) {
    const { scope, driver, lockedByPolicy } = detail;
    if (!pinScopeAvailable(scope)) throw { reason: "denied" };
    if ((locked() || lockedByPolicy) && (scope !== "driver" || names !== null))
      throw { reason: "policy-locked" };
    const values = scopePins(scope, driver ?? selectedDriver());
    const stored = scope === "driver" ? detail.stored : values.stored;
    const invalid = validateSkillsPinEdit(stored ?? values.inherited, names, paused());
    if (invalid) throw { reason: invalid };
    const projectId = launch.project?.projectId;
    if (scope === "driver" && driver && projectId) {
      try {
        const result = await call(
          "setProjectHarnessPins",
          { projectId, driver, skillNames: names, expectedOverride: stored },
          signal,
        );
        if (result.projectId !== projectId || result.driver !== driver) throw { reason: "stale" };
        const next = { ...detail, stored: result.configuredOverride };
        pinEditor = next;
        if (current.detail.kind === "pins") current.detail = next;
      } catch (error) {
        if (!signal.aborted && reason(error) === "conflict") {
          const next = await readPins(driver, projectId, signal);
          if (!signal.aborted && next.kind === "pins") {
            pinEditor = next;
            if (current.detail.kind === "pins") current.detail = next;
          }
        }
        throw error;
      }
    } else if (scope === "thread" && launch.thread) {
      await call(
        "setActivePrompts",
        { threadId: launch.thread.threadId, skillNames: names },
        signal,
      );
    } else {
      const currentSettings = settings();
      let patch: ServerSettingsPatch = { defaultActivePromptSkills: names ?? [] };
      if (scope === "project" && projectId && currentSettings) {
        const previous =
          names === null
            ? clearProjectSettingsOverrides(currentSettings, projectId, [
                "defaultActivePromptSkills",
              ])
            : {
                ...currentSettings.projectSettingsOverrides[projectId],
                defaultActivePromptSkills: names,
              };
        patch = {
          projectSettingsOverrides: {
            [projectId]:
              previous === null ? null : Struct.omit(previous, SERVER_OWNED_PROJECT_OVERRIDE_KEYS),
          },
        };
      }
      await call("updateSettings", { patch }, signal);
    }
  }

  async function changeFile(mode: "save" | "delete", content: string) {
    const current = panel;
    const binding = current?.detail.kind === "inventory" ? current.detail.binding : null;
    if (!current || !binding || (mode === "save" ? !binding.canEdit : !binding.canDelete))
      return Promise.resolve(denied);
    const {
      instanceId,
      cwd,
      skillName,
      fileId: expectedFileId,
      revision: expectedRevision,
    } = binding;
    const payload = { instanceId, cwd, skillName, expectedFileId, expectedRevision };
    const configured = editedPins();
    const result = await settle(current, async (signal) => {
      if (mode === "save") {
        await call("writeActivePromptSkill", { ...payload, content }, signal);
        return null;
      }
      const removed = await call("deleteActivePromptSkill", payload, signal);
      const before = configured?.stored;
      if (
        removed.deleted &&
        configured &&
        before?.includes(skillName) &&
        unpinsAfterActivePromptDelete(
          env?.authorization?.config.environment.capabilities.activePromptsCatalog === true,
          removed,
        ) &&
        pinScopeAvailable(configured.scope) &&
        !locked() &&
        (configured.scope === "driver" ||
          before === scopePins(configured.scope, selectedDriver()).stored)
      ) {
        const next = before.filter((name) => name !== skillName);
        if (validateSkillsPinEdit(before, next, paused()) === null)
          await writePins(current, configured, next, signal);
      }
      return removed;
    });
    if (panel === current && (result.ok || result.error === "conflict")) restart("inventory", true);
    return result;
  }

  function editedPins(): Extract<SkillsDetail, { kind: "pins" }> | null {
    // Keep the edited scope and CAS value on the panel that initiated the action.
    if (panel?.detail.kind === "pins") return panel.detail;
    if (pinEditor) {
      return pinEditor.scope === "driver"
        ? pinEditor
        : {
            ...pinEditor,
            stored: scopePins(pinEditor.scope, selectedDriver()).stored,
          };
    }
    if (tab === "thread" || tab === "project" || tab === "environment") {
      return { kind: "pins", scope: tab, stored: scopePins(tab, selectedDriver()).stored };
    }
    return null;
  }
  let pinEditor: Extract<SkillsDetail, { kind: "pins" }> | null = null;

  function openPackageTools(ref?: SkillsRowRef, source?: ConnectSkillsScopeRef) {
    if (!visible) return;
    const row = ref && findRow(ref);
    if (ref && !row) return;
    let target: SkillsPackageTarget;
    if (row && ref?.kind === "connect") {
      const picked = pickSource(row, source) ?? row.remotePackage;
      if (!picked || (source && source !== picked.source) || !exactSpace(picked.source)) return;
      target = { kind: "connect", source: picked.source, packageId: picked.packageId };
    } else if (source) {
      if (!exactSpace(source)) return;
      target = { kind: "connect", source, packageId: null };
    } else {
      if (
        !allowed("list") &&
        !allowed("previewExport") &&
        !allowed("inspectSource") &&
        !allowed("inspectCheckout")
      )
        return;
      target = { kind: "local", ref: ref?.kind === "local" ? ref : null };
    }
    packageTools = true;
    const current = newPanel([target.kind === "connect" ? target.source.scope : "local"]);
    current.detail = { kind: "package", target, nextCursor: null, revisions: [], actions: [] };
    if (target.kind === "connect" && target.packageId !== null) void loadPackageHistory(true);
    else update();
  }

  function loadPackageHistory(first = false) {
    return useDetail("package", async (detail, current, signal) => {
      if (!connect || detail.target.kind !== "connect" || (!first && detail.nextCursor === null))
        throw denied;
      const { source, packageId } = detail.target;
      if (!packageId || !exactSpace(source)) throw denied;
      const value = unwrap(
        await connect.openPackage(source, packageId, detail.nextCursor ?? undefined),
      );
      if (!signal.aborted)
        current.detail = {
          ...detail,
          ...value,
          actions: value.revisions.map(({ revisionId }) => ({ source, packageId, revisionId })),
        };
    });
  }

  function unwrap<A>(result: ConnectSkillsResult<A>): A {
    if (!result.ok) throw { reason: result.error };
    return result.value;
  }

  function beginReview(
    id: EnvironmentId,
    owners: readonly SkillsSourceId[],
    preview: () => Promise<
      ConnectSkillsResult<ConnectSkillsPullReview | ConnectSkillsPublishReview>
    >,
  ): Promise<SkillsResult> {
    const auth = authority(id);
    const store = connect;
    if (!auth || !store) return Promise.resolve(denied);
    const current = newPanel(owners, { id, authorization: auth });
    return settle(current, async (signal) => {
      const review = unwrap(await preview());
      if (signal.aborted) store.cancelReview(review.reviewId);
      else
        current.detail =
          "ref" in review ? { kind: "pull", review, destination: id } : { kind: "publish", review };
    });
  }

  function advancedMore(source: SkillsSourceId, exact?: ConnectSkillsActionRef) {
    if (!visible) return;
    const lane = lanes.get(source);
    if (!lane || !more(lane)) return;
    if (counts.size >= WINDOW_SIZE) {
      advance();
      if (counts.size > 0) {
        update();
        return;
      }
    }
    if (lane.page) {
      drain(lane);
      update();
      return;
    }
    const continuation = exact ? lane.heads.get(exact.packageId) : undefined;
    if (!exact || continuation?.revisionId === exact.revisionId) requestMore(lane, continuation);
    update();
  }

  function compareHead(ref: ConnectSkillsActionRef, componentId: LibraryComponentId) {
    const { source, packageId, revisionId } = ref;
    const next = currentHeads.get(JSON.stringify([source.scope, packageId]));
    if (!next || !exactSpace(source)) return "unknown";
    const before = evidence.get(JSON.stringify([source.scope, packageId, revisionId]));
    const after = evidence.get(JSON.stringify([source.scope, packageId, next]));
    if (!after || after.source !== source || !after.complete) return "unknown";
    if (after.ids.has(componentId)) return "present";
    const since = Date.parse(after.publishedAt) - Date.parse(before?.publishedAt ?? "");
    return before?.source === source &&
      before.ids.has(componentId) &&
      (since > 0 || (since === 0 && next < revisionId))
      ? "removed"
      : "unknown";
  }

  let displayBasis: readonly RecordRow[] | undefined;
  function displayRows() {
    if (snapshot?.tab === tab && snapshot.query === query && displayBasis === merged)
      return snapshot.rows;
    displayBasis = merged;
    const text = query.trim().toLowerCase();
    const kind = tab === "library" ? "local" : tab === "connect" ? "connect" : "inventory";
    const rows = [];
    for (const { view, search } of merged)
      if (text ? search.includes(text) : view.ref.kind === kind) rows.push(view);
    return snapshot && sameArray(rows, snapshot.rows) ? snapshot.rows : rows;
  }

  function update() {
    for (const lane of lanes.values()) drain(lane);
    mergeRows();
    const previous = snapshot;
    const currentPins = pins();
    const currentDetail = panel?.detail ?? null;
    const file = currentDetail?.kind === "inventory" ? currentDetail.binding : null;
    const display = displayRows();
    const sources = [...lanes.values()].map((lane): SkillsSourceView => ({
      id: lane.id,
      label: lane.space?.displayName ?? lane.id,
      status: lane.space ? connectStatus(lane) : lane.pending ? "loading" : lane.status,
      hasMore: more(lane),
      stale: lane.space?.stale ?? false,
    }));
    const permissions = Object.fromEntries(
      (Object.keys(capabilityFor) as CommandName[]).map((name) => [name, allowed(name)]),
    ) as Record<CommandName, boolean>;
    const shared = visible ? connect?.getSnapshot() : undefined;
    const next: SkillsManagerSnapshot = {
      context,
      tab,
      visible,
      query,
      window,
      packageTools,
      teamScopes,
      localPackageFilter: filter,
      launch: reuseUnchanged(previous?.launch, launch),
      rows: display,
      sources: reuseUnchanged(previous?.sources, sources),
      busy: panel?.busy ?? false,
      detail:
        currentDetail?.kind === "pins" && currentDetail.scope !== "driver"
          ? reuseUnchanged(previous?.detail, {
              ...currentDetail,
              stored: scopePins(currentDetail.scope, selectedDriver()).stored,
            } as const)
          : currentDetail,
      paused: paused(),
      locked: locked(),
      pins: reuseUnchanged(previous?.pins, currentPins),
      sourceProgress: reuseUnchanged(
        previous?.sourceProgress,
        Object.fromEntries(
          [...lanes.values()].map((lane) => [
            lane.id,
            lane.space?.error ? { ...lane.progress, reason: lane.space.error } : lane.progress,
          ]),
        ),
      ),
      teamsStatus: shared?.teamsStatus ?? "idle",
      teams: (shared?.spaces ?? []).map(({ ref, displayName, role, status }, index) => {
        const team = previous?.teams[index];
        return team?.ref === ref &&
          team.displayName === displayName &&
          team.role === role &&
          team.status === status
          ? team
          : { ref, displayName, role, status };
      }),
      permissions: reuseUnchanged(previous?.permissions, {
        ...permissions,
        setActivePrompts: permissions.setActivePrompts && launch.thread !== null,
        readThreadInstructions: permissions.readThreadInstructions && launch.thread !== null,
        setProjectHarnessPins: permissions.setProjectHarnessPins && launch.project !== null,
        saveFile: file?.canEdit === true && permissions.writeActivePromptSkill,
        deleteFile: file?.canDelete === true && permissions.deleteActivePromptSkill,
        writeLock:
          currentDetail?.kind === "checkout" &&
          currentDetail.registered &&
          checkoutLockAction(currentDetail.pin) !== null &&
          permissions.writeCheckoutLock,
        confirmPull:
          currentDetail?.kind === "pull" &&
          allowed("importRevision", undefined, currentDetail.destination),
        confirmPublish:
          currentDetail?.kind === "publish" &&
          !currentDetail.review.tooLarge &&
          allowed("exportRevision", undefined, currentDetail.review.environmentId),
      }),
    };
    const nextTeams =
      previous && sameArray(previous.teams, next.teams) ? previous.teams : next.teams;
    if (
      previous &&
      (Object.keys(next) as (keyof SkillsManagerSnapshot)[]).every(
        (key) => previous[key] === (key === "teams" ? nextTeams : next[key]),
      )
    )
      return;
    publish(nextTeams === next.teams ? next : { ...next, teams: nextTeams });
  }

  function publish(next: SkillsManagerSnapshot) {
    snapshot = next;
    for (const listener of listeners) listener();
  }

  function resetView(refresh: boolean) {
    clearLanes();
    startSources(refresh);
    if (refresh && account && connect) void connect.refresh(account);
    update();
  }

  update();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    setVisible,
    setContext(next) {
      if (disposed || reuseUnchanged(context, next) === context) return;
      clearLanes();
      context = next;
      tab = defaultTab(context);
      packageTools = context.packageTools === true;
      filter = null;
      if (visible) bindInputs();
      else launch = resolveSkillsLaunch(context, { projects: [] });
      update();
    },
    selectProject(projectId) {
      if (!visible || !launch.choices.some((choice) => choice.projectId === projectId)) return;
      this.setContext({ ...context, draftProjectId: projectId, requestedTab: tab });
    },
    setTab(next) {
      if (!disposed && tab !== next) {
        tab = next;
        packageTools = false;
        resetView(false);
      }
    },
    setQuery(next) {
      if (disposed || query === next) return;
      query = next;
      if (panel) {
        closePanel();
        update();
      } else {
        publish({ ...snapshot, query, rows: displayRows() });
      }
    },
    setTeamScopes(next) {
      if (disposed) return;
      const scopes = [...new Set(next.filter((scope) => scope !== "private"))].slice(-4);
      if (!sameArray(scopes, teamScopes)) {
        teamScopes = scopes;
        bindDemand();
        update();
      }
    },
    setLocalPackageFilter(next) {
      if (disposed || filter === next) return;
      filter = next;
      if (visible) restart("local");
      update();
    },
    openPackageTools,
    closePackageTools() {
      packageTools = false;
      closePanel();
      update();
    },
    canUsePackageTools: (name, payload, id) =>
      packageTools &&
      (panel?.detail.kind !== "package" || panel.detail.target.kind === "local") &&
      allowed(name, payload, id),
    openDetail(ref, source) {
      const row = findRow(ref);
      if (!row) return;
      if (ref.kind === "inventory") void openInventory(row, ref);
      else if (ref.kind === "local") void openLocal(ref);
      else {
        const picked = pickSource(row, source);
        const current = newPanel(row.view.chips.map(({ ref: action }) => action.source.scope));
        current.detail = { kind: "connect", row: row.view, action: picked ?? null };
        update();
      }
    },
    closeDetail() {
      closePanel();
      update();
    },
    refresh: () => {
      if (visible) resetView(true);
    },
    backToFirstResults: () => {
      if (visible) resetView(false);
    },
    retry(source) {
      if (visible) restart(source, source === "inventory");
    },
    retryTeams() {
      if (visible && account) void connect?.retryTeams(account);
    },
    loadMore: advancedMore,
    continueHead(ref) {
      if (liveAction(ref)) advancedMore(ref.source.scope, ref);
    },
    compareHead,
    loadPackageHistory: () => loadPackageHistory(),
    openPins(scope, driver) {
      if (!visible || !targeted()) return Promise.resolve(denied);
      pinEditor = null;
      if (scope !== "driver") {
        if (
          (scope === "thread" && launch.thread === null) ||
          (scope === "project" && launch.project === null)
        )
          return Promise.resolve(denied);
        const current = newPanel();
        pinEditor = { kind: "pins", scope, stored: null };
        current.detail = pinEditor;
        update();
        return Promise.resolve(done);
      }
      const projectId = launch.project?.projectId;
      if (!driver || !projectId) return Promise.resolve(denied);
      return open([], async (signal) => {
        const detail = await readPins(driver, projectId, signal);
        if (!signal.aborted && detail.kind === "pins") pinEditor = detail;
        return detail;
      });
    },
    openInstructions() {
      const thread = launch.thread;
      if (!visible || !thread || !allowed("readThreadInstructions")) return Promise.resolve(denied);
      return open([], async (signal) => ({
        kind: "instructions",
        value: await call("readThreadInstructions", { threadId: thread.threadId }, signal),
      }));
    },
    openCheckout(registered = false) {
      const project = launch.project;
      if (!visible || !project || (registered && !packageTools)) return Promise.resolve(denied);
      const path = registered ? project.workspaceRoot : (launch.cwd ?? project.workspaceRoot);
      return open([], async (signal) => ({
        kind: "checkout",
        registered,
        path,
        pin: await inspectCheckout(registered, signal),
      }));
    },
    setPins: (names) =>
      useDetail("pins", (detail, current, signal) => writePins(current, detail, names, signal)),
    async createSkill(value, pinOnCreate = false) {
      const provider = env?.config?.providers.find(
        ({ instanceId }) => instanceId === value.instanceId,
      );
      const roots = activePromptSkillCreationRoots(provider?.driver);
      const cwd = tab === "environment" || launch.kind === "scratch" ? null : launch.cwd;
      const values = settings();
      if (
        !visible ||
        !provider?.enabled ||
        !values ||
        !roots ||
        (value.scope === "project" && (launch.project === null || cwd === null)) ||
        !resolveProjectProviderInstanceEnabled(
          values,
          launch.project?.projectId ?? null,
          value.instanceId,
        )
      )
        return Promise.resolve(denied);
      const edited = editedPins();
      const current = panel ?? newPanel(["inventory"]);
      const outcome = await settle(current, async (signal) => {
        const result = await call("createActivePromptSkill", { ...value, cwd }, signal);
        const configured =
          edited?.stored ??
          (edited && scopePins(edited.scope, edited.driver ?? selectedDriver()).inherited);
        let pinned = false;
        if (
          pinOnCreate &&
          edited &&
          configured &&
          result.discovered &&
          !paused() &&
          !locked() &&
          pinScopeAvailable(edited.scope) &&
          !configured.includes(result.name)
        ) {
          const next = [...configured, result.name];
          if (validateSkillsPinEdit(configured, next, false) === null) {
            await writePins(current, edited, next, signal);
            pinned = true;
          }
        }
        return { name: result.name, discovered: result.discovered, pinned };
      });
      if (panel === current && outcome.ok) restart("inventory", true);
      return outcome;
    },
    saveFile: async (content) => {
      const result = await changeFile("save", content);
      return result.ok ? done : result;
    },
    deleteFile: async () => {
      const result = await changeFile("delete", "");
      return result.ok && result.value
        ? { ok: true, value: result.value }
        : result.ok
          ? staleReply
          : result;
    },
    previewSelection: (entries) =>
      useDetail("local", async (detail, current, signal) => {
        const { review: _prior, ...previous } = detail;
        const selection = detail.selection;
        if (!selection) throw denied;
        current.detail = previous;
        const submitted = structuredClone(entries);
        const preview = await call(
          "previewSelection",
          { projectId: selection.projectId, entries: submitted },
          signal,
        );
        if (
          preview.projectId !== selection.projectId ||
          preview.baseGeneration !== selection.generation
        ) {
          current.detail = {
            ...previous,
            selection: await call("getSelection", { projectId: selection.projectId }, signal),
          };
          throw { reason: "selection-stale" };
        }
        current.detail = { ...previous, review: { entries: submitted, preview } };
      }),
    commitSelection: () =>
      useDetail("local", async (detail, current, signal) => {
        const { review, ...previous } = detail;
        if (!review || !canCommitLibrarySelection(review.preview)) throw denied;
        current.detail = previous;
        const { entries, preview } = review;
        const selection = await call(
          "commitSelection",
          { projectId: preview.projectId, entries, expectedGeneration: preview.baseGeneration },
          signal,
        );
        current.detail = { ...previous, selection };
      }),
    writeLock: () =>
      useDetail("checkout", async (detail, current, signal) => {
        const projectId = launch.project?.projectId;
        const pin = detail.pin;
        if (
          !packageTools ||
          !detail.registered ||
          !projectId ||
          pin?.lockGeneration == null ||
          pin.selectionDigest === null ||
          checkoutLockAction(pin) === null
        )
          throw denied;
        current.detail = {
          ...detail,
          pin: await call(
            "writeCheckoutLock",
            {
              projectId,
              expectedGeneration: pin.lockGeneration,
              expectedSelectionDigest: pin.selectionDigest,
            },
            signal,
          ),
        };
      }),
    previewPull(ref, destination) {
      if (!connect || !liveAction(ref) || !allowed("importRevision", undefined, destination))
        return Promise.resolve(denied);
      return beginReview(destination, [ref.source.scope], () => connect!.previewPull(ref));
    },
    previewPublish(ref, destination) {
      const space = exactSpace(destination);
      if (
        !connect ||
        !findRow(ref) ||
        !space ||
        !allowed("previewExport", undefined, ref.environmentId)
      )
        return Promise.resolve(denied);
      return beginReview(ref.environmentId, ["local", destination.scope], () =>
        connect!.previewPublish(destination, ref.environmentId, ref.packageId, ref.revisionId),
      );
    },
    confirmRelayReview() {
      const current = panel;
      const detail = current?.detail;
      if (!current || !connect || (detail?.kind !== "pull" && detail?.kind !== "publish"))
        return Promise.resolve(denied);
      if (
        detail.kind === "pull" &&
        (!exactSpace(detail.review.ref.source) ||
          !allowed("importRevision", undefined, detail.destination))
      )
        return Promise.resolve(denied);
      if (
        detail.kind === "publish" &&
        (detail.review.tooLarge ||
          !exactSpace(detail.review.destination) ||
          !allowed("exportRevision", undefined, detail.review.environmentId))
      )
        return Promise.resolve(denied);
      const store = connect;
      return settle(current, async () =>
        unwrap(
          detail.kind === "pull"
            ? await store.confirmPull(detail.review, detail.destination)
            : await store.confirmPublish(detail.review),
        ),
      );
    },
    removeRevision(ref) {
      const role = exactSpace(ref.source)?.role;
      if (!connect || !liveAction(ref) || (role !== "owner" && role !== "admin"))
        return Promise.resolve(denied);
      const current = panel ?? newPanel();
      return settle(current, async () => unwrap(await connect!.removeRevision(ref)));
    },
    dispose() {
      setVisible(false);
      disposed = true;
      listeners.clear();
    },
  };
}
