import type { SkillOperationId, SkillOperationStatus } from "@t3tools/contracts/skillOperations";
import type {
  ActivePromptCreateSkillInput,
  ActivePromptDeleteSkillResult,
  ActivePromptReadSkillInput,
  EnvironmentId,
  ProjectHarnessPinsView,
  ProjectId,
  ProviderDriverKind,
  SkillInventoryPage,
  SkillInventoryRow,
  SkillReadFileResult,
  SkillS0EditContext,
  ThreadId,
  ThreadInstructionsReadResult,
} from "@t3tools/contracts";
import type {
  ConnectRegistryRevisionSummary,
  ConnectRegistryScope,
} from "@t3tools/contracts/connectRegistry";
import type {
  LibraryComponentId,
  LibraryPackageId,
  LibraryProjectSelection,
  LibraryRevisionId,
  LibrarySelectionEntry,
  LibrarySelectionPreview,
} from "@t3tools/contracts/library";
import type {
  LibraryCheckoutPin,
  LibraryRevisionView,
  LibrarySkillSummaryPage,
} from "@t3tools/contracts/libraryRpc";
import type {
  resolveSkillsPins,
  SkillsLaunchContext,
  SkillsResolvedLaunch,
  SkillsTab,
} from "../skillsManager.ts";
import type {
  ConnectSkillsActionRef,
  ConnectSkillsPublishReview,
  ConnectSkillsPullReview,
  ConnectSkillsScopeRef,
  ConnectSkillsSpace,
  ConnectSkillsStore,
} from "./connectRegistry.ts";
import type { CommandCheck, CommandName, CreatableSkillInstance } from "./skillsAuthority.ts";
import type {
  SkillsRowRef,
  SkillsRowView,
  SkillsShellAdapter,
  SkillsShellSnapshot,
  SkillsSourceId,
  SkillsSourceView,
} from "./skillsManager.ts";

export type LocalRef = Extract<SkillsRowRef, { kind: "local" }>;
export type PinScope = "thread" | "project" | "environment" | "driver";

export interface SkillsManagerLaunchContext extends SkillsLaunchContext {
  readonly connectScope?: ConnectRegistryScope;
  readonly fileViewer?: SkillsFileViewer;
}

export type SkillsConnectToolsLaunch =
  | {
      readonly kind: "pending";
      readonly scope: ConnectRegistryScope;
      readonly spaceLabel: SkillsConnectSpaceLabel;
      readonly reason: "signed-out" | "checking" | "unavailable";
    }
  | {
      readonly kind: "rejected";
      readonly scope: ConnectRegistryScope;
      readonly spaceLabel: SkillsConnectSpaceLabel;
      readonly reason: "no-public-config" | "space-not-found" | "denied";
    };

export type SkillsDetail =
  | { readonly kind: "loading" }
  | {
      readonly kind: "error";
      readonly reason: SkillsFailure;
      readonly operation: SkillsDetailOperation;
    }
  | {
      readonly kind: "inventory";
      readonly row: SkillsRowView;
      readonly copyIdentity: SkillsCopyIdentity;
      readonly createdCopyRef?: SkillsCreatedCopyRef;
      readonly content: string | null;
      readonly status: SkillReadFileResult["status"] | "held";
      readonly truncated: boolean;
      readonly binding: SkillS0EditContext | null;
      readonly saveError?: "conflict";
      readonly validUtf8?: boolean | null;
      readonly observations?: SkillInventoryRow["observations"];
      readonly displayPath?: string;
      readonly openFile: SkillsFileOpenOffer | null;
      readonly cleanupTarget?: SkillsPinTarget | null;
      readonly reread?: SkillsCapability;
    }
  | (SkillsPinsView & {
      readonly configured?: readonly string[];
      readonly effective?: readonly string[];
      readonly policyLocked?: boolean;
      readonly edits?: SkillsPinEdits;
    })
  | {
      readonly kind: "connect";
      readonly row: SkillsRowView;
      readonly action: ConnectSkillsActionRef | null;
      readonly spaceLabel?: SkillsConnectSpaceLabel;
      readonly tools?: SkillsCapability;
      readonly remoteActions?: readonly SkillsConnectActions[];
    }
  | { readonly kind: "instructions"; readonly value: ThreadInstructionsReadResult }
  | {
      readonly kind: "local";
      readonly ref: LocalRef;
      readonly revision: LibraryRevisionView;
      readonly selection: LibraryProjectSelection | null;
      readonly checkout: LibraryCheckoutPin | null;
      readonly tools?: SkillsCapability;
      readonly selected?: SkillsSelectedComponents;
      readonly selectionEdits?: Readonly<
        Record<SkillsSelectionEditIntent | "commit" | "discard", SkillsCapability>
      >;
      readonly removeSelectionEntries?: readonly (LibrarySelectionEntry & {
        readonly remove: SkillsCapability;
      })[];
      readonly review?: {
        readonly entries: readonly LibrarySelectionEntry[];
        readonly preview: LibrarySelectionPreview;
        readonly target: SkillsTargetId;
      };
    }
  | {
      readonly kind: "checkout";
      readonly registered: boolean;
      readonly checkoutKind: "registered" | "worktree";
      readonly path: string;
      readonly pin: LibraryCheckoutPin | null;
      readonly pinUnavailableReason: SkillsCheckoutPinUnavailable | null;
      readonly lockAction: SkillsCheckoutLockAction | null;
      readonly lockDiagnostic: SkillsCheckoutLockDiagnostic;
    }
  | {
      readonly kind: "package";
      readonly target: SkillsPackageTarget;
      readonly revisions: readonly ConnectRegistryRevisionSummary[];
      readonly nextCursor: string | null;
      readonly error: SkillsFailure | null;
      readonly actions: readonly ConnectSkillsActionRef[];
      readonly tools: SkillsCapability;
      readonly spaceLabel?: SkillsConnectSpaceLabel;
      readonly remoteActions?: readonly SkillsConnectActions[];
    }
  | {
      readonly kind: "pull";
      readonly review: ConnectSkillsPullReview;
      readonly destination: EnvironmentId;
      readonly destinationLabel: string;
      readonly spaceLabel: SkillsConnectSpaceLabel;
    }
  | {
      readonly kind: "publish";
      readonly review: ConnectSkillsPublishReview;
      readonly sourceEnvironmentLabel: string;
      readonly spaceLabel: SkillsConnectSpaceLabel;
    };

export type SkillsPackageTarget =
  | { readonly kind: "local"; readonly ref: LocalRef | null }
  | {
      readonly kind: "connect";
      readonly scope: ConnectSkillsScopeRef["scope"] | null;
      readonly source: ConnectSkillsScopeRef | null;
      readonly packageId: LibraryPackageId | null;
      readonly revisionId: LibraryRevisionId | null;
    };

export type SkillsCheckoutPinUnavailable = "denied" | "unsupported";

export interface SkillsCheckoutLockAction {
  readonly kind: "generate" | "regenerate";
  readonly capability: SkillsCapability;
}

export type SkillsCheckoutLockDiagnostic =
  | Exclude<LibraryCheckoutPin["status"], "invalid" | "conflict">
  | SkillsCheckoutPinUnavailable
  | "unknown"
  | "worktree-missing"
  | "unreadable-lock"
  | "invalid-lock"
  | "blocked-mcp"
  | "selection-conflict";

export type SkillsDetailOperation =
  | { readonly kind: "row"; readonly ref: SkillsRowRef }
  | { readonly kind: "created-copy"; readonly ref: SkillsCreatedCopyRef }
  | { readonly kind: "pins"; readonly driver: ProviderDriverKind }
  | { readonly kind: "instructions" }
  | { readonly kind: "checkout"; readonly registered: boolean }
  | {
      readonly kind: "pull";
      readonly ref: ConnectSkillsActionRef;
      readonly destination: EnvironmentId;
    }
  | {
      readonly kind: "publish";
      readonly ref: LocalRef;
      readonly destination: ConnectSkillsScopeRef;
    };
export type SkillsSourceProgressReason =
  | SkillsFailure
  | SkillInventoryPage["coverage"]
  | LibrarySkillSummaryPage["status"];
export type SkillsSourceProgress = {
  readonly reason: SkillsSourceProgressReason | null;
  readonly mode: "held" | "skills" | "packages";
  readonly inventory?: Pick<
    SkillInventoryPage,
    "coverage" | "checkout" | "instances" | "instancesTruncated"
  >;
};
export type SkillsResult<A = void> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: SkillsFailure };

export const skillsUnavailableReasons = [
  "busy",
  "hidden",
  "suspended",
  "checking",
  "stale",
  "unavailable",
  "unsupported",
  "denied",
  "inactive-lane",
  "no-more",
  "signed-out",
  "space-not-found",
  "no-public-config",
  "unselected",
  "needs-project",
  "needs-pin-scope",
  "no-providers",
  "driver-mismatch",
  "needs-thread",
  "needs-detail",
  "needs-choice",
  "read-only",
  "paused-add",
  "policy-locked",
  "pin-limit",
  "invalid-pins",
  "no-pins",
  "already-inherited",
  "catalog-pending",
  "catalog-failed",
  "missing-copy",
  "no-review",
  "blocked-selection",
  "too-large",
  "already-selected",
  "not-applicable",
  "already-visible",
  "no-receipt",
  "no-earlier-results",
  "window-full",
  "lock-current",
  "lock-needs-inspection",
  "lock-unwritable",
  "not-selected",
] as const;
export type SkillsUnavailable = (typeof skillsUnavailableReasons)[number];

export const skillsOperationFailures = [
  "operation-failed",
  "target-changed",
  "offline",
  "incompatible",
  "cursor-invalid",
  "cursor-expired",
  "snapshot-changed",
  "revision-gone",
  "cancelled",
  "destination-denied",
  "target-unavailable",
  "project-unavailable",
  "revision-unavailable",
  "checkout-unavailable",
  "source-changed",
  "selection-stale",
  "lock-changed",
  "io-error",
  "conflict",
  "already-exists",
  "invalid-name",
  "reduce-pins",
] as const;
export type SkillsFailure = SkillsUnavailable | (typeof skillsOperationFailures)[number];

const failureNames: ReadonlySet<string> = new Set([
  ...skillsOperationFailures,
  ...skillsUnavailableReasons,
]);
const failureAliases = new Map<string, SkillsFailure>([
  ["not_found", "missing-copy"],
  ["not_editable", "read-only"],
  ["already_exists", "already-exists"],
  ["invalid_name", "invalid-name"],
  ["missing_workspace", "needs-project"],
  ["too_large", "too-large"],
  ["io_error", "io-error"],
  ["unsupported-driver", "unsupported"],
  ["settings-unavailable", "unavailable"],
]);
function isSkillsFailure(value: string): value is SkillsFailure {
  return failureNames.has(value);
}
export const failure = (e: unknown): SkillsFailure => {
  if (typeof e !== "object" || e === null) return "operation-failed";
  if ("_tag" in e && e._tag === "EnvironmentAuthorizationError") return "denied";
  for (const key of ["reason", "error", "code"] as const) {
    const value = (e as Partial<Record<typeof key, unknown>>)[key];
    if (typeof value !== "string") continue;
    const alias = failureAliases.get(value);
    if (alias) return alias;
    if (isSkillsFailure(value)) return value;
  }
  return "operation-failed";
};

export type SkillsCapability =
  | { readonly enabled: true; readonly reason: null }
  | { readonly enabled: false; readonly reason: SkillsUnavailable };

const enabled = { enabled: true, reason: null } as const;
const disabled = new Map<SkillsUnavailable, SkillsCapability>();
export function skillCapability(reason?: SkillsUnavailable | null): SkillsCapability {
  if (!reason) return enabled;
  const previous = disabled.get(reason);
  if (previous) return previous;
  const capability = { enabled: false, reason } as const;
  disabled.set(reason, capability);
  return capability;
}

export type SkillsTargetId = string & { readonly __skillsTarget: unique symbol };

export type SkillsLocalToolsReopen = {
  readonly capability: SkillsCapability;
  readonly packageId: LibraryPackageId;
  readonly revisionId: LibraryRevisionId;
  readonly displayName: string;
};

export type SkillsFileViewer = "none" | "thread" | "thread-and-draft";

export type SkillsFileOpenOfferId = string & { readonly __skillsFileOpenOffer: unique symbol };

export type SkillsFileOpenOffer = {
  readonly id: SkillsFileOpenOfferId;
  readonly viewer: "thread" | "draft";
  readonly capability: SkillsCapability;
};

export type SkillsFileOpenTarget =
  | {
      readonly kind: "thread";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly path: string;
    }
  | {
      readonly kind: "draft";
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
      readonly cwd: string;
      readonly path: string;
    };

export interface SkillsDraftTarget {
  readonly id: SkillsTargetId;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly project: SkillsResolvedLaunch["project"];
  readonly checkout: {
    readonly kind: NonNullable<SkillsResolvedLaunch["checkout"]>;
    readonly path: string;
  } | null;
}

export interface SkillsPinTarget {
  readonly scope: PinScope;
  readonly driver?: ProviderDriverKind;
}

export interface SkillsPinEdits {
  readonly add: SkillsCapability;
  readonly turnOff: SkillsCapability;
  readonly reset: SkillsCapability;
  readonly clear: SkillsCapability;
}

export interface SkillsPinsView extends SkillsPinTarget {
  readonly kind: "pins";
  readonly stored: readonly string[] | null;
  readonly inherited: readonly string[];
  readonly inheritedSource: ReturnType<typeof resolveSkillsPins>["source"];
  readonly lockedByPolicy?: ProjectHarnessPinsView["lockedByPolicy"];
}

export interface SkillsInventoryPin {
  readonly key: string;
  readonly pinned: boolean;
  readonly toggle: SkillsCapability;
}

export interface SkillsCopyIdentity {
  readonly name: string;
  readonly provenance: SkillInventoryRow["provenance"];
  readonly copyId: string;
  readonly path?: string;
}

export interface SkillsManagerRow extends SkillsRowView {
  readonly spaceLabel?: SkillsConnectSpaceLabel;
  readonly copyIdentity?: SkillsCopyIdentity;
  readonly pin?: SkillsInventoryPin;
  readonly pinChoices?: readonly SkillsInventoryPin[];
  readonly open: SkillsCapability;
  readonly tools: SkillsCapability;
  readonly connectActions: readonly SkillsConnectActions[];
}

export type SkillsConnectSpaceLabel =
  | { readonly kind: "account" | "personal" | "legacy-team" | "unresolved-team" }
  | { readonly kind: "team"; readonly displayName: string };

export interface SkillsConnectActions {
  readonly ref: ConnectSkillsActionRef;
  readonly open: SkillsCapability;
  readonly tools: SkillsCapability;
  readonly continueHead: SkillsCapability;
  readonly remove: SkillsCapability;
  readonly pull: readonly {
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly capability: SkillsCapability;
  }[];
}

export interface SkillsManagerSource extends SkillsSourceView {
  readonly spaceLabel: SkillsConnectSpaceLabel | null;
  readonly active: boolean;
  readonly continuation: SkillsCapability;
  readonly retry: SkillsCapability;
}

export type SkillsTabCount =
  | { readonly kind: "pins"; readonly value: number }
  | { readonly kind: "loaded"; readonly value: number; readonly more?: true };

export interface SkillsTabOption {
  readonly id: SkillsTab;
  readonly available: boolean;
  readonly selected: boolean;
  readonly select: SkillsCapability;
  readonly count: SkillsTabCount | null;
}

export interface SkillsLocalPackageFilterEdit {
  readonly applied: LibraryPackageId | null;
  readonly apply: SkillsCapability;
  readonly clear: SkillsCapability | null;
}

export type SkillsControlName =
  | "openOperationHistory"
  | "changeContext"
  | "show"
  | "hide"
  | "suspend"
  | "refresh"
  | "revalidate"
  | "search"
  | "setTeams"
  | "retryTeams"
  | "setLocalPackageFilter"
  | "backToFirstResults"
  | "returnToGroup"
  | "closeDetail"
  | "openLocalTools"
  | "openConnectTools"
  | "closePackageTools"
  | "openInstructions"
  | "openCheckout"
  | "openRegisteredCheckout"
  | "writeLock"
  | "loadPackageHistory"
  | "saveFile"
  | "createSkill"
  | "deleteFile"
  | "rereadFile"
  | "retryDetail"
  | "dismissFileReceipt"
  | "confirmRelayReview"
  | "previewSelection"
  | "setPins";

export type SkillsDeletedPin =
  | { readonly kind: "removed" | "not-pinned" | "kept-copy" | "kept-unknown" | "kept-not-deleted" }
  | { readonly kind: "failed"; readonly reason: SkillsFailure };
export type SkillsCreationPinSkipReason = SkillsUnavailable | "not-requested" | "not-discovered";
export type SkillsCreatedPin =
  | { readonly kind: "pinned" }
  | { readonly kind: "failed"; readonly reason: SkillsFailure }
  | { readonly kind: "not-attempted"; readonly reason: SkillsCreationPinSkipReason };
export interface SkillsCreatedCopyRef {
  readonly target: SkillsTargetId;
  readonly input: ActivePromptReadSkillInput;
  readonly filePath: string;
  readonly scope: ActivePromptCreateSkillInput["scope"];
}
export type SkillsCreatedCopy =
  | {
      readonly kind: "discovered";
      readonly ref: SkillsCreatedCopyRef;
      readonly open: SkillsCapability;
    }
  | { readonly kind: "not-discovered-yet" };

export type SkillsFileReceipt = (
  | { readonly kind: "saved" }
  | { readonly kind: "conflict"; readonly operation: "save" | "delete" }
  | {
      readonly kind: "failed";
      readonly operation: "create" | "save" | "delete";
      readonly reason: SkillsFailure;
    }
  | { readonly kind: "deleted" | "not-deleted"; readonly pin: SkillsDeletedPin }
  | {
      readonly kind: "created";
      readonly discovered: boolean;
      readonly pin: SkillsCreatedPin;
      readonly createdCopy: SkillsCreatedCopy;
    }
) & { readonly target: SkillsTargetId; readonly name: string; readonly targetLabel: string };

export interface SkillsCreationOption {
  readonly root: string | null;
  readonly pathPrecision: SkillsCreationPathPrecision | null;
  readonly create: SkillsCapability;
}
export type SkillsCreationPathPrecision =
  | "exact"
  | "home-relative"
  | "host-override"
  | "windows-home"
  | "server-relative";

export type SkillsSelectionIntent = "component" | "whole" | "remove-component" | "remove-package";
export type SkillsSelectionEditIntent = SkillsSelectionIntent | "clear";
export type SkillsSelectedComponents =
  | { readonly kind: "none" | "whole" }
  | { readonly kind: "components"; readonly ids: readonly LibraryComponentId[] };

export interface SkillsManagerSnapshot extends SkillsShellSnapshot {
  readonly operation: SkillsOperationView | null;
  readonly operationHistory: SkillsOperationHistoryView | null;
  readonly scopeOperations: readonly SkillsOperationOffer[];
  readonly unlistedPlacements: readonly SkillsUnlistedPlacement[];
  readonly unlistedPlacementsTruncated: boolean;
  readonly context: SkillsManagerLaunchContext;
  readonly connectToolsLaunch: SkillsConnectToolsLaunch | null;
  readonly target: SkillsDraftTarget;
  readonly rows: readonly SkillsManagerRow[];
  readonly sources: readonly SkillsManagerSource[];
  readonly tabs: readonly SkillsTabOption[];
  readonly projectChoices: readonly {
    readonly project: NonNullable<SkillsResolvedLaunch["project"]>;
    readonly select: SkillsCapability;
  }[];
  readonly launch: SkillsResolvedLaunch;
  readonly detail: SkillsProjectedDetail | null;
  readonly busy: boolean;
  readonly visible: boolean;
  readonly suspended?: true;
  readonly detailStatus?: "checking" | "stale";
  readonly query: string;
  readonly window: number;
  readonly localPackageFilter: LibraryPackageId | null;
  readonly localPackageFilterEdit: SkillsLocalPackageFilterEdit | null;
  readonly teamScopes: readonly ConnectRegistryScope[];
  readonly teams: readonly (Pick<
    ConnectSkillsSpace,
    "ref" | "displayName" | "role" | "status" | "stale"
  > & {
    readonly spaceLabel: SkillsConnectSpaceLabel;
    readonly selected: boolean;
    readonly select: SkillsCapability;
    readonly tools: SkillsCapability;
    readonly publish: SkillsCapability;
  })[];
  readonly teamsStatus: ReturnType<ConnectSkillsStore["getSnapshot"]>["teamsStatus"];
  readonly teamDirectoryRetry: SkillsCapability | null;
  readonly sourceProgress: Readonly<Partial<Record<SkillsSourceId, SkillsSourceProgress>>>;
  readonly pins: ReturnType<typeof resolveSkillsPins>;
  readonly pinTarget: SkillsPinTarget | null;
  readonly configuredPins: readonly {
    readonly key: string;
    readonly status: "present" | "missing" | "unknown";
    readonly remove: SkillsCapability;
  }[];
  readonly fileReceipt: SkillsFileReceipt | null;
  readonly toolsTarget: SkillsPackageTarget | null;
  readonly reopenLocalTools: SkillsLocalToolsReopen | null;
  readonly controls: Readonly<Record<SkillsControlName, SkillsCapability>>;
  readonly pinEditors: readonly (SkillsPinTarget & { readonly open: SkillsCapability })[];
  readonly pinEdits: SkillsPinEdits;
  readonly filePins: readonly SkillsInventoryPin[];
  readonly localSelectionEdits: Readonly<
    Record<SkillsSelectionEditIntent | "commit" | "discard", SkillsCapability>
  >;
  readonly emptyReason:
    | "signed-out"
    | "loading"
    | "no-match"
    | "nothing-here"
    | "unavailable"
    | null;
  readonly creatableInstances: readonly (Omit<CreatableSkillInstance, "locations"> & {
    readonly create: SkillsCapability;
    readonly locations: Readonly<Record<"user" | "project", SkillsCreationOption>>;
    readonly pinAfterCreate: SkillsCapability;
  })[];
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
  setContext(context: SkillsManagerLaunchContext): void;
  selectProject(projectId: ProjectId): void;
  returnToGroup(): void;
  setTeamScope(scope: ConnectSkillsScopeRef["scope"], selected: boolean): void;
  backToFirstResults(): void;
  continueHead(ref: ConnectSkillsActionRef): void;
  compareHead(
    ref: ConnectSkillsActionRef,
    componentId: LibraryComponentId,
  ): "present" | "removed" | "unknown";
  closePackageTools(): void;
  retryDetail(): Promise<SkillsResult>;
  openConnectTools(scope?: ConnectSkillsScopeRef["scope"]): void;
  openLocalTools(): void;
  loadPackageHistory(): Promise<SkillsResult>;
  openPins(scope: PinScope, driver?: ProviderDriverKind): Promise<SkillsResult>;
  openInstructions(): Promise<SkillsResult>;
  openCheckout(registered?: boolean): Promise<SkillsResult>;
  setPins(names: readonly string[] | null): Promise<SkillsResult>;
  addPin(key: string): Promise<SkillsResult>;
  removePin(key: string): Promise<SkillsResult>;
  togglePin(ref: SkillsRowRef, key?: string): Promise<SkillsResult>;
  turnOffPins(): Promise<SkillsResult>;
  resetPins(): Promise<SkillsResult>;
  clearPins(): Promise<SkillsResult>;
  createSkill(
    input: Omit<ActivePromptCreateSkillInput, "cwd">,
    pinOnCreate: boolean | undefined,
    target: SkillsTargetId,
  ): Promise<
    SkillsResult<{
      readonly name: string;
      readonly discovered: boolean;
      readonly pinned: boolean;
      readonly pinError?: SkillsFailure;
      readonly createdCopy: SkillsCreatedCopy;
    }>
  >;
  openCreatedSkill(ref: SkillsCreatedCopyRef): Promise<SkillsResult>;
  saveFile(content: string, target: SkillsTargetId): Promise<SkillsResult>;
  deleteFile(): Promise<
    SkillsResult<ActivePromptDeleteSkillResult & { readonly pinError?: SkillsFailure }>
  >;
  rereadFile(): Promise<SkillsResult>;
  dismissFileReceipt(): void;
  createFilePath(
    instanceId: ActivePromptCreateSkillInput["instanceId"],
    scope: ActivePromptCreateSkillInput["scope"],
    name: string,
  ): string | null;
  previewSelection(entries: readonly LibrarySelectionEntry[]): Promise<SkillsResult>;
  previewSelectionIntent(intent: SkillsSelectionEditIntent): Promise<SkillsResult>;
  previewRemoveSelection(
    entry: Pick<LibrarySelectionEntry, "packageId" | "revisionId">,
  ): Promise<SkillsResult>;
  discardSelectionReview(): void;
  commitSelection(target: SkillsTargetId): Promise<SkillsResult>;
  writeLock(): Promise<SkillsResult>;
  previewPull(ref: ConnectSkillsActionRef, destination: EnvironmentId): Promise<SkillsResult>;
  previewPublish(ref: LocalRef, destination: ConnectSkillsScopeRef): Promise<SkillsResult>;
  confirmRelayReview(): Promise<SkillsResult>;
  removeRevision(ref: ConnectSkillsActionRef): Promise<SkillsResult>;
  retryTeams(): void;
  canUsePackageTools: CommandCheck;
}

export interface SkillsManagerParityAdapter
  extends SkillsManagerAdapter, SkillsManagerOperationAdapter {
  reopenLocalTools(): SkillsResult;
  openInventoryFile(offerId: SkillsFileOpenOfferId): SkillsResult<SkillsFileOpenTarget>;
}

export type SkillsOperationOfferId = string & { readonly __skillsOperationOffer: unique symbol };
export type SkillsOperationConfirmToken = string & {
  readonly __skillsOperationConfirm: unique symbol;
};

export type SkillsOperationUnavailable =
  | SkillsUnavailable
  | "invalid-name"
  | "link-needs-registered"
  | "no-placement";
export type SkillsOperationCapability =
  | { readonly enabled: true; readonly reason: null }
  | { readonly enabled: false; readonly reason: SkillsOperationUnavailable };
export type SkillsOperationResult =
  | { readonly ok: true; readonly value: undefined }
  | { readonly ok: false; readonly error: SkillsFailure | SkillsOperationUnavailable };

export type SkillsOperationIntent =
  | "setup"
  | "install"
  | "update"
  | "remove-copy"
  | "unlink"
  | "relink"
  | "forget";
export type SkillsOperationMode = "copy" | "link";
export type SkillsOperationDirection = "forward" | "undo" | "repair";
export type SkillsRepairDisposition = "restore" | "restore-saved" | "acknowledge";

export type SkillsOperationDestinationView =
  | { readonly kind: "environment" }
  | { readonly kind: "project"; readonly projectName: string }
  | { readonly kind: "thread-checkout"; readonly projectName: string };

export interface SkillsOperationOffer {
  readonly id: SkillsOperationOfferId;
  readonly intent: SkillsOperationIntent;
  readonly destination: SkillsOperationDestinationView;
  readonly skillName: string | null;
  readonly modes: readonly {
    readonly mode: SkillsOperationMode;
    readonly capability: SkillsOperationCapability;
  }[];
  readonly claudeAliasOption: boolean;
  readonly capability: SkillsOperationCapability;
}

export interface SkillsUnlistedPlacement {
  readonly id: string;
  readonly name:
    | { readonly kind: "package"; readonly displayName: string }
    | { readonly kind: "library-skill" };
  readonly mode: SkillsOperationMode;
  readonly intent: "active" | "unlinked";
  readonly observation: "present" | "missing" | "conflict" | "unverified";
  readonly operations: readonly SkillsOperationOffer[];
}

export type SkillsOperationReasonGroup =
  | "permission"
  | "unavailable-here"
  | "link-unavailable"
  | "needs-owned-git"
  | "git-tracked"
  | "git-ignore"
  | "claude-alias"
  | "occupied"
  | "edited-copy"
  | "changed"
  | "invalid-skill"
  | "revision-unavailable"
  | "storage"
  | "capacity"
  | "busy"
  | "review-expired"
  | "review-used"
  | "already-current"
  | "already-configured"
  | "undo-unavailable"
  | "repair-required"
  | "checkout-gone"
  | "unsupported-platform"
  | "worker"
  | "restored"
  | "other";

export interface SkillsOperationTitle {
  readonly intent: SkillsOperationIntent;
  readonly direction: SkillsOperationDirection;
  readonly mode: SkillsOperationMode | null;
  readonly disposition: SkillsRepairDisposition | null;
}

export interface SkillsOperationTargetView {
  readonly leaf: string;
  readonly path: string;
  readonly before: "absent" | "directory" | "file" | "link" | "other";
  readonly after: "absent" | "directory" | "file" | "link" | "other";
  readonly revisionChange: boolean;
  readonly gitEffect:
    | "none"
    | "stageable-copy"
    | "stageable-alias"
    | "protected-link"
    | "leaf-rule-removal";
  readonly undoAvailable: boolean;
  readonly notice: SkillsOperationReasonGroup | null;
}

export type SkillsOperationView =
  | { readonly state: "preparing"; readonly title: SkillsOperationTitle }
  | {
      readonly state: "ready";
      readonly title: SkillsOperationTitle;
      readonly confirmToken: SkillsOperationConfirmToken;
      readonly targets: readonly SkillsOperationTargetView[];
      readonly undoAvailable: boolean;
      readonly choices: {
        readonly modes: SkillsOperationOffer["modes"];
        readonly selectedMode: SkillsOperationMode | null;
        readonly dispositions: readonly {
          readonly value: SkillsRepairDisposition;
          readonly capability: SkillsOperationCapability;
        }[];
        readonly selectedDisposition: SkillsRepairDisposition | null;
        readonly claudeAlias: {
          readonly value: boolean;
          readonly capability: SkillsOperationCapability;
        } | null;
      };
      readonly overwritesLocalEdits: boolean;
      readonly linkNotice: { readonly claudeAliasMissing: boolean } | null;
      readonly switchToCopy: SkillsOperationCapability | null;
      readonly setupKeepsDirectories: boolean;
      readonly repair: {
        readonly releasesOwnership: boolean;
        readonly dropsSavedUndo: boolean;
        readonly checkoutGone: boolean;
        readonly checkoutUnregistered: boolean;
        readonly manualClear: boolean;
      } | null;
      readonly retryNotice: "busy" | null;
      readonly confirm: SkillsOperationCapability;
    }
  | { readonly state: "submitting"; readonly title: SkillsOperationTitle }
  | {
      readonly state: "refused" | "unchanged";
      readonly title: SkillsOperationTitle;
      readonly reason: SkillsOperationReasonGroup;
      readonly correctiveCommand: string | null;
      readonly switchToCopy: SkillsOperationCapability | null;
      readonly overwriteEdited: SkillsOperationCapability | null;
      readonly dispositions: readonly {
        readonly value: SkillsRepairDisposition;
        readonly capability: SkillsOperationCapability;
      }[];
      readonly previewAgain: SkillsOperationCapability;
    }
  | {
      readonly state: "settled";
      readonly title: SkillsOperationTitle;
      readonly opId: SkillOperationId;
      readonly status:
        | "pending"
        | "applied"
        | "conflict"
        | "partial"
        | "repair-required"
        | "retired";
      readonly targets: readonly {
        readonly status: "applied" | "conflict" | "partial" | "repair-required" | "not-attempted";
        readonly reason: SkillsOperationReasonGroup | null;
      }[];
      readonly undo: SkillsOperationCapability | null;
      readonly repair: SkillsOperationCapability | null;
      readonly openHistory: SkillsOperationCapability;
      readonly refresh: SkillsOperationCapability | null;
    }
  | {
      readonly state: "interrupted";
      readonly title: SkillsOperationTitle;
      readonly kind: "expired" | "nothing-changed" | "unknown";
      readonly reason: SkillsOperationReasonGroup | null;
      readonly tryAgain: SkillsOperationCapability | null;
      readonly previewAgain: SkillsOperationCapability;
      readonly openHistory: SkillsOperationCapability;
    };

export interface SkillsOperationHistoryItem {
  readonly opId: SkillOperationId;
  readonly title: SkillsOperationTitle;
  readonly status: SkillOperationStatus;
  readonly createdAt: number;
  readonly finishedAt: number | null;
  readonly targetReason: SkillsOperationReasonGroup | null;
  readonly undo: SkillsOperationCapability | null;
  readonly repair: SkillsOperationCapability | null;
  readonly refresh: SkillsOperationCapability;
}
export interface SkillsOperationHistoryView {
  readonly status: "loading" | "ready" | "error";
  readonly error: SkillsFailure | null;
  readonly items: readonly SkillsOperationHistoryItem[];
  readonly more: SkillsOperationCapability | null;
}

export interface SkillsManagerOperationAdapter {
  openOperation(
    offer: SkillsOperationOfferId,
    choice?: { readonly mode?: SkillsOperationMode; readonly claudeAlias?: boolean },
  ): Promise<SkillsOperationResult>;
  setOperationChoice(choice: {
    readonly mode?: SkillsOperationMode;
    readonly disposition?: SkillsRepairDisposition;
    readonly claudeAlias?: boolean;
    readonly overwriteEdited?: boolean;
  }): Promise<SkillsOperationResult>;
  switchOperationToCopy(): Promise<SkillsOperationResult>;
  confirmOperation(token: SkillsOperationConfirmToken): Promise<SkillsOperationResult>;
  retryOperation(): Promise<SkillsOperationResult>;
  previewOperationAgain(): Promise<SkillsOperationResult>;
  refreshOperation(opId: SkillOperationId): Promise<SkillsOperationResult>;
  previewOperationUndo(
    opId: SkillOperationId,
    purpose: "undo" | "repair",
  ): Promise<SkillsOperationResult>;
  closeOperation(): void;
  openOperationHistory(): Promise<SkillsOperationResult>;
  loadMoreOperationHistory(): Promise<SkillsOperationResult>;
  closeOperationHistory(): void;
}

export function skillOperationCapability(
  reason?: SkillsOperationUnavailable | null,
): SkillsOperationCapability {
  return reason ? { enabled: false, reason } : enabled;
}

type PlacementDetail = Extract<SkillsDetail, { kind: "local" | "inventory" }>;
export type SkillsProjectedDetail =
  | Exclude<SkillsDetail, PlacementDetail>
  | (PlacementDetail & { readonly operations: readonly SkillsOperationOffer[] });
