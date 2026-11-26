import { RegistryContext } from "@effect/atom-react";
import { threadTasksFixtures } from "@t3tools/client-runtime/state/thread-tasks-fixtures";
import type { AgentTasksSectionProps } from "./AgentTasksSection";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import type { LinkedThreadView } from "@t3tools/client-runtime/linked-thread";
import type { EnvironmentThreadStructure } from "@t3tools/client-runtime/state/models";
import {
  EMPTY_SHELL_STATE,
  presentThreadShell,
  shellThreadSequencesFromSnapshot,
  type EnvironmentShellState,
} from "@t3tools/client-runtime/state/shell";
import {
  createEnvironmentThreadDetailAtoms,
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import {
  selectThreadToolkitPolicySummary,
  type ThreadToolsDirectReadRequest,
} from "@t3tools/client-runtime/state/thread-tools";
import {
  threadToolsReadFixtures,
  threadToolsRevisionFixture,
  type ThreadToolsReadFixture,
} from "@t3tools/client-runtime/state/thread-tools-fixtures";
import {
  AuthStandardClientScopes,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  WS_METHODS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  THREAD_TOOLS_READ_METHOD,
  ThreadId,
  type AuthSessionState,
  type ContextPolicyCapability,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
  type ServerConfig,
  type ThreadContextPolicy,
  type ThreadToolsReadInput,
  type ThreadToolsSnapshot,
  type ToolkitPolicySummary,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, createContext, use, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionTransientError,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";

import { makeRawThreadShell } from "../../test-fixtures";
import { isAgentInspectorReadActive, resolveDirectFixtureState } from "./agentTools.logic";

class MockDispatchError extends Schema.TaggedError<MockDispatchError>()("MockDispatchError", {
  message: Schema.String,
}) {}

interface MockPaneSheetProps {
  readonly isOpen: boolean;
  readonly children?: ReactNode;
  readonly onWillAppear?: () => void;
  readonly onDidAppear?: () => void;
  readonly onWillDisappear?: () => void;
  readonly onDidDisappear?: () => void;
  readonly onDismiss?: () => void;
  readonly onNativeDismiss?: () => void;
}

const { mocks } = vi.hoisted(() => {
  const indexAtoms = new Map<
    EnvironmentId,
    Atom.Writable<ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>>
  >();
  const shellStateAtoms = new Map<EnvironmentId, Atom.Writable<EnvironmentShellState>>();
  const detailStructureAtoms = new Map<string, Atom.Writable<EnvironmentThreadStructure | null>>();
  const detailSequenceAtoms = new Map<string, Atom.Writable<number>>();
  const threadStateAtoms = new Map<
    string,
    Atom.Writable<AsyncResult.AsyncResult<EnvironmentThreadState>>
  >();
  const backingThreadStateAtoms = new Map<
    string,
    Atom.Writable<AsyncResult.AsyncResult<EnvironmentThreadState>>
  >();
  const warmThreadStateAtoms = new Map<string, Atom.Atom<EnvironmentThreadState | null>>();
  const warmEntriesByRegistry = new WeakMap<
    AtomRegistry.AtomRegistry,
    Map<
      string,
      {
        owner: object | undefined;
        state: EnvironmentThreadState | null;
        readonly listeners: Set<(value: EnvironmentThreadState | null) => void>;
      }
    >
  >();
  const linkedViewAtoms = new Map<string, Atom.Writable<LinkedThreadView | null>>();

  return {
    mocks: {
      registry: null as AtomRegistry.AtomRegistry | null,
      indexAtoms,
      shellStateAtoms,
      detailStructureAtoms,
      detailSequenceAtoms,
      threadStateAtoms,
      backingThreadStateAtoms,
      warmThreadStateAtoms,
      warmEntriesByRegistry,
      linkedViewAtoms,
      detailStructures: new Map<string, EnvironmentThreadStructure>(),
      directEnvironmentCalls: [] as Array<EnvironmentId>,
      makeDirectSupervisor: null as
        | (() => Effect.Effect<EnvironmentSupervisor.EnvironmentSupervisor["Service"]>)
        | null,
      serverConfigAtoms: new Map<EnvironmentId, Atom.Writable<ServerConfig | null>>(),
      sessionStateAtoms: new Map<
        EnvironmentId,
        Atom.Writable<AsyncResult.AsyncResult<AuthSessionState>>
      >(),
      lastPaneSheetProps: null as MockPaneSheetProps | null,
      remoteRuntimeByEnv: new Map<EnvironmentId, { readonly serverConfig: ServerConfig | null }>(),
      contextPolicyPermittedAtom: null as Atom.Writable<boolean> | null,
      contextPolicyFalseAtom: null as Atom.Writable<boolean> | null,
      contextPolicyPermissionCalls: [] as Array<EnvironmentId | null>,
      dispatchedCommands: [] as Array<{
        readonly environmentId: EnvironmentId;
        readonly input: {
          readonly type: string;
          readonly commandId: CommandId;
          readonly threadId: ThreadId;
          readonly contextPolicy: ThreadContextPolicy | null;
        };
      }>,
      dispatchCommandResult: null as
        | (() => Effect.Effect<unknown, MockDispatchError | ConnectionTransientError>)
        | null,
      announcements: [] as Array<string>,
      appState: "active" as "active" | "background" | "inactive",
      appStateListeners: new Set<(state: "active" | "background" | "inactive") => void>(),
    },
  };
});

function getServerConfigAtom(environmentId: EnvironmentId) {
  let atom = mocks.serverConfigAtoms.get(environmentId);
  if (atom === undefined) {
    atom = Atom.make<ServerConfig | null>(null);
    mocks.serverConfigAtoms.set(environmentId, atom);
  }
  return atom;
}

function getSessionStateAtom(environmentId: EnvironmentId) {
  let atom = mocks.sessionStateAtoms.get(environmentId);
  if (atom === undefined) {
    atom = Atom.make<AsyncResult.AsyncResult<AuthSessionState>>(
      AsyncResult.initial<AuthSessionState>(),
    );
    mocks.sessionStateAtoms.set(environmentId, atom);
  }
  return atom;
}

function threadRefKey(ref: ScopedThreadRef): string {
  return `${ref.environmentId}:${ref.threadId}`;
}

function getIndexAtom(environmentId: EnvironmentId) {
  let atom = mocks.indexAtoms.get(environmentId);
  if (atom === undefined) {
    atom = Atom.make<ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>>(new Map());
    mocks.indexAtoms.set(environmentId, atom);
  }
  return atom;
}

function getShellStateAtom(environmentId: EnvironmentId) {
  let atom = mocks.shellStateAtoms.get(environmentId);
  if (atom === undefined) {
    atom = Atom.make<EnvironmentShellState>(EMPTY_SHELL_STATE);
    mocks.shellStateAtoms.set(environmentId, atom);
  }
  return atom;
}

function getDetailStructureAtom(ref: ScopedThreadRef) {
  const key = threadRefKey(ref);
  let atom = mocks.detailStructureAtoms.get(key);
  if (atom === undefined) {
    atom = Atom.make<EnvironmentThreadStructure | null>(null);
    mocks.detailStructureAtoms.set(key, atom);
  }
  return atom;
}

function getDetailSequenceAtom(ref: ScopedThreadRef) {
  const key = threadRefKey(ref);
  let atom = mocks.detailSequenceAtoms.get(key);
  if (atom === undefined) {
    atom = Atom.make(0);
    mocks.detailSequenceAtoms.set(key, atom);
  }
  return atom;
}

function getWarmEntry(registry: AtomRegistry.AtomRegistry, key: string) {
  let entries = mocks.warmEntriesByRegistry.get(registry);
  if (entries === undefined) {
    entries = new Map();
    mocks.warmEntriesByRegistry.set(registry, entries);
  }
  let entry = entries.get(key);
  if (entry === undefined) {
    entry = { owner: undefined, state: null, listeners: new Set() };
    entries.set(key, entry);
  }
  return entry;
}

function publishWarmThreadState(
  registry: AtomRegistry.AtomRegistry,
  key: string,
  owner: object,
  nextState: EnvironmentThreadState,
) {
  const entry = mocks.warmEntriesByRegistry.get(registry)?.get(key);
  if (entry === undefined || entry.owner !== owner || entry.state === nextState) return;
  entry.state = nextState;
  for (const listener of Array.from(entry.listeners)) listener(nextState);
}

function clearWarmThreadState(registry: AtomRegistry.AtomRegistry, key: string, owner: object) {
  const entry = mocks.warmEntriesByRegistry.get(registry)?.get(key);
  if (entry === undefined || entry.owner !== owner) return;
  entry.owner = undefined;
  if (entry.state !== null) {
    entry.state = null;
    for (const listener of Array.from(entry.listeners)) listener(null);
  }
  if (entry.listeners.size === 0) {
    mocks.warmEntriesByRegistry.get(registry)?.delete(key);
  }
}

function getThreadStateAtom(environmentId: EnvironmentId, threadId: ThreadId) {
  const key = `${environmentId}:${threadId}`;
  let atom = mocks.threadStateAtoms.get(key);
  if (atom === undefined) {
    let backing = mocks.backingThreadStateAtoms.get(key);
    if (backing === undefined) {
      backing = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
        AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE),
      );
      mocks.backingThreadStateAtoms.set(key, backing);
    }
    const lifecycleAtom = Atom.make((get) => {
      const registry = get.registry;
      const owner = {};
      const entry = getWarmEntry(registry, key);
      entry.owner = owner;
      get.addFinalizer(() => clearWarmThreadState(registry, key, owner));
      return owner;
    }).pipe(Atom.setIdleTTL(0));
    atom = Atom.writable(
      (get) => {
        const owner = get(lifecycleAtom);
        const result = get(backing);
        publishWarmThreadState(
          get.registry,
          key,
          owner,
          AsyncResult.getOrElse(result, () => EMPTY_ENVIRONMENT_THREAD_STATE),
        );
        return result;
      },
      (ctx, next: AsyncResult.AsyncResult<EnvironmentThreadState>) => {
        ctx.set(backing, next);
      },
    ).pipe(Atom.setIdleTTL(0));
    mocks.threadStateAtoms.set(key, atom);
  }
  return atom;
}

function getWarmThreadStateAtom(environmentId: EnvironmentId, threadId: ThreadId) {
  const key = `${environmentId}:${threadId}`;
  let atom = mocks.warmThreadStateAtoms.get(key);
  if (atom === undefined) {
    atom = Atom.make((get): EnvironmentThreadState | null => {
      const registry = get.registry;
      const entry = getWarmEntry(registry, key);
      const notify = (value: EnvironmentThreadState | null) => get.setSelf(value);
      entry.listeners.add(notify);
      get.addFinalizer(() => {
        entry.listeners.delete(notify);
        if (entry.owner === undefined && entry.state === null && entry.listeners.size === 0) {
          mocks.warmEntriesByRegistry.get(registry)?.delete(key);
        }
      });
      return entry.state;
    }).pipe(Atom.setIdleTTL(0));
    mocks.warmThreadStateAtoms.set(key, atom);
  }
  return atom;
}

function getLinkedViewAtom(key: string) {
  let atom = mocks.linkedViewAtoms.get(key);
  if (atom === undefined) {
    atom = Atom.make<LinkedThreadView | null>(null);
    mocks.linkedViewAtoms.set(key, atom);
  }
  return atom;
}

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: {
    get currentState() {
      return mocks.appState;
    },
    addEventListener: (
      _event: string,
      listener: (state: "active" | "background" | "inactive") => void,
    ) => {
      mocks.appStateListeners.add(listener);
      return {
        remove: () => {
          mocks.appStateListeners.delete(listener);
        },
      };
    },
  },
  AccessibilityInfo: {
    announceForAccessibility: (message: string) => {
      mocks.announcements.push(message);
    },
    announceForAccessibilityWithOptions: (message: string) => {
      mocks.announcements.push(message);
    },
  },
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
    accessibilityState,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityState?: { expanded?: boolean; disabled?: boolean };
  }) => (
    <button
      type="button"
      aria-label={accessibilityLabel}
      aria-expanded={accessibilityState?.expanded}
      disabled={disabled ?? accessibilityState?.disabled}
      onClick={onPress}
    >
      {children}
    </button>
  ),
  TextInput: ({
    value,
    onChangeText,
    editable,
    accessibilityLabel,
  }: {
    value?: string;
    onChangeText?: (next: string) => void;
    editable?: boolean;
    accessibilityLabel?: string;
  }) => (
    <input
      aria-label={accessibilityLabel}
      disabled={editable === false}
      value={value ?? ""}
      onChange={(event) => onChangeText?.(event.target.value)}
    />
  ),
}));
vi.mock("../../components/ui/SegmentedControl", () => ({
  SegmentedControl: <Value extends string>({
    options,
    selected,
    size = "default",
    disabled,
    onSelect,
  }: {
    options: readonly { readonly value: Value; readonly label: string }[];
    selected: Value;
    size?: string;
    disabled?: boolean;
    onSelect: (value: Value) => void;
  }) => (
    <div role="radiogroup" data-size={size} data-disabled={String(Boolean(disabled))}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === selected}
          disabled={disabled}
          onClick={() => onSelect(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../../components/ui/AppBar", () => ({
  AppBar: ({ title }: { title: string }) => <h1>{title}</h1>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({
    children,
    accessibilityRole,
  }: {
    children?: ReactNode;
    accessibilityRole?: string;
  }) => (accessibilityRole === "header" ? <h2>{children}</h2> : <span>{children}</span>),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    accessibilityLabel,
    disabled,
    size = "default",
    onPress,
  }: {
    label: string;
    accessibilityLabel?: string;
    disabled?: boolean;
    size?: string;
    onPress?: () => void;
  }) => (
    <button
      type="button"
      data-size={size}
      aria-label={accessibilityLabel ?? label}
      disabled={disabled}
      onClick={onPress}
    >
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: () => {} }));
vi.mock("../../components/ui/IconButton", () => ({ IconButton: () => null }));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
}));
vi.mock("../../lib/clock", () => ({ useDeadlinePassed: () => false }));
vi.mock("../../lib/copyTextWithHaptic", () => ({ tryCopyTextWithHaptic: async () => true }));
vi.mock("../../lib/uuid", () => {
  let nextId = 0;
  return {
    uuidv4: () => {
      nextId += 1;
      return `uuid-${nextId}`;
    },
  };
});
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaInsetsContext: createContext({ top: 0, right: 0, bottom: 0, left: 0 }),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock("../../native/sheet-surface", () => ({
  formSheetDetents: (...detents: number[]) => detents,
}));
vi.mock("../../components/ui/PaneSheet", () => ({
  PaneSheet: (props: MockPaneSheetProps) => {
    mocks.lastPaneSheetProps = props;
    return (
      <div data-testid="pane-sheet" data-open={String(props.isOpen)}>
        {props.children}
      </div>
    );
  },
}));
vi.mock("../layout/inspector-host", () => ({
  InspectorPanes: ({
    content,
  }: {
    readonly content: {
      readonly active: string;
      readonly panes: ReadonlyArray<{ readonly key: string; readonly render: () => ReactNode }>;
    } | null;
  }) => {
    const active = content?.panes.find((pane) => pane.key === content.active);
    return <div data-testid="inspector-panes">{active?.render() ?? null}</div>;
  },
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: <A,>(atom: Atom.Atom<A>) => mocks.registry!.get(atom),
    getNodes: () => mocks.registry!.getNodes(),
  },
}));
vi.mock("../../connection/runtime", () => {
  const registryService: Partial<EnvironmentRegistry.EnvironmentRegistry["Service"]> = {
    run: (_id, effect) =>
      mocks.makeDirectSupervisor === null
        ? Effect.die("unexpected direct runtime run")
        : mocks
            .makeDirectSupervisor()
            .pipe(
              Effect.flatMap((supervisor) =>
                Effect.provideService(
                  effect,
                  EnvironmentSupervisor.EnvironmentSupervisor,
                  supervisor,
                ),
              ),
            ),
    followStream: (_id, stream) =>
      mocks.makeDirectSupervisor === null
        ? Stream.empty
        : Stream.unwrap(
            mocks
              .makeDirectSupervisor()
              .pipe(
                Effect.map((supervisor) =>
                  Stream.provideService(
                    stream,
                    EnvironmentSupervisor.EnvironmentSupervisor,
                    supervisor,
                  ),
                ),
              ),
          ),
  };
  return {
    connectionAtomRuntime: Atom.runtime(
      Layer.succeed(
        EnvironmentRegistry.EnvironmentRegistry,
        registryService as EnvironmentRegistry.EnvironmentRegistry["Service"],
      ),
    ),
  };
});
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    configValueAtom: (environmentId: EnvironmentId) =>
      Atom.make((get) => {
        mocks.directEnvironmentCalls.push(environmentId);
        return get(getServerConfigAtom(environmentId));
      }),
  },
}));
vi.mock("../../state/entities", () => ({
  useQuietThreadShell: (ref: ScopedThreadRef | null) => {
    if (ref === null) return null;
    const raw = mocks.registry?.get(getIndexAtom(ref.environmentId)).get(ref.threadId) ?? null;
    return raw === null ? null : presentThreadShell(ref.environmentId, raw);
  },
}));
vi.mock("../../state/use-thread-detail", () => ({
  useQuietThreadStructure: (ref: ScopedThreadRef | null) =>
    ref === null ? null : (mocks.detailStructures.get(threadRefKey(ref)) ?? null),
  useThreadSynchronized: () => true,
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteEnvironmentRuntime: (environmentId: EnvironmentId) =>
    mocks.remoteRuntimeByEnv.get(environmentId) ?? null,
  useSavedRemoteConnection: () => ({ environmentLabel: "Mac Studio" }),
}));
vi.mock("../../state/orchestration", () => ({
  orchestrationEnvironment: {
    v2: {
      dispatchCommand: {
        label: "mock-dispatch-command",
        permissionAtom: (environmentId: EnvironmentId | null) => {
          mocks.contextPolicyPermissionCalls.push(environmentId);
          if (mocks.contextPolicyFalseAtom === null) {
            mocks.contextPolicyFalseAtom = Atom.make(false);
          }
          if (mocks.contextPolicyPermittedAtom === null) {
            mocks.contextPolicyPermittedAtom = Atom.make(false);
          }
          return environmentId === null
            ? mocks.contextPolicyFalseAtom
            : mocks.contextPolicyPermittedAtom;
        },
        run: (
          _registry: unknown,
          request: {
            readonly environmentId: EnvironmentId;
            readonly input: {
              readonly type: string;
              readonly commandId: CommandId;
              readonly threadId: ThreadId;
              readonly contextPolicy: ThreadContextPolicy | null;
            };
          },
        ) => {
          mocks.dispatchedCommands.push(request);
          return mocks.dispatchCommandResult === null
            ? Effect.succeed({ sequence: 1 })
            : mocks.dispatchCommandResult();
        },
      },
    },
  },
}));
vi.mock("../../state/threads", () => {
  const warmDetails = createEnvironmentThreadDetailAtoms(getThreadStateAtom, {
    warmStateAtom: getWarmThreadStateAtom,
  });
  return {
    environmentThreadShells: {
      environmentThreadIndexAtom: (environmentId: EnvironmentId) => getIndexAtom(environmentId),
      quietThreadShellAtom: (ref: ScopedThreadRef) =>
        Atom.map(getIndexAtom(ref.environmentId), (index) => {
          const raw = index.get(ref.threadId) ?? null;
          return raw === null ? null : presentThreadShell(ref.environmentId, raw);
        }),
    },
    environmentThreadDetails: {
      quietThreadAtom: (ref: ScopedThreadRef) => getDetailStructureAtom(ref),
      warmQuietThreadAtom: (ref: ScopedThreadRef) => warmDetails.warmQuietThreadAtom(ref),
      warmDeletedAtom: (ref: ScopedThreadRef) => warmDetails.warmDeletedAtom(ref),
      sequenceAtom: (ref: ScopedThreadRef) => getDetailSequenceAtom(ref),
      threadRowSequenceAtom: (ref: ScopedThreadRef) => getDetailSequenceAtom(ref),
      warmThreadRowSequenceAtom: (ref: ScopedThreadRef) =>
        warmDetails.warmThreadRowSequenceAtom(ref),
    },
    environmentThreads: {
      stateAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
        getThreadStateAtom(environmentId, threadId),
      warmStateAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
        getWarmThreadStateAtom(environmentId, threadId),
    },
  };
});
vi.mock("../../state/shell", () => ({
  environmentShell: {
    stateValueAtom: (environmentId: EnvironmentId) => getShellStateAtom(environmentId),
  },
}));
vi.mock("../../state/peerLinks", () => ({
  peerLinkEnvironment: {
    lastThreadView: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
    }) =>
      getLinkedViewAtom(
        `${target.environmentId}:${target.input.environmentId}:${target.input.threadId}`,
      ),
  },
}));
vi.mock("expo-crypto", () => ({
  randomUUID: () => "00000000-0000-4000-8000-000000000001",
}));
vi.mock("./AgentTasksSection", async () => {
  const { useDirectThreadTasks, useLinkedThreadTasks } = await import("../../state/threadTasks");
  return {
    AgentTasksSection: (props: AgentTasksSectionProps) => {
      const direct = useDirectThreadTasks(props.mode === "direct" ? props : null);
      const linked = useLinkedThreadTasks(props.mode === "linked" ? props : null);
      const state = props.mode === "direct" ? direct.state : linked.state;
      return <div data-task-status={state.sync.kind}>{state.mode === props.mode && "Tasks"}</div>;
    },
  };
});
vi.mock("../../state/session", () => ({
  environmentSession: {
    initialConfigValueAtom: getServerConfigAtom,
    sessionStateAtom: (environmentId: EnvironmentId) =>
      Atom.make((get) => {
        mocks.directEnvironmentCalls.push(environmentId);
        return get(getSessionStateAtom(environmentId));
      }),
  },
}));

import { environmentSessionGenerationAtom } from "@t3tools/client-runtime/state/runtime";
import { connectionAtomRuntime } from "../../connection/runtime";
import { deriveLayout, deriveWorkspacePaneLayout } from "../../lib/layout";
import { WorkspacePaneStateContext } from "../layout/adaptive-workspace-context";
import { InspectorColumnVisibleContext } from "../layout/inspector-bar-store";
import {
  nextInspectorSheetRoute,
  resolveInspectorSheetOpen,
  resolveNativeColumnInspector,
  type InspectorContent,
} from "../layout/inspector-panes";
import {
  InspectorSheetContext,
  InspectorSheetOpenContext,
  WorkspaceInspectorSheet,
} from "../layout/workspace-inspector-sheet";
import { AgentInspector, AgentInspectorWhileVisible, LinkedAgentInspector } from "./AgentInspector";

const sampleTimestamp = DateTime.makeUnsafe("2026-11-24T12:00:00.000Z");
const sampleProjectId = ProjectId.make("project-tools");
const sampleProviderInstanceId = ProviderInstanceId.make("claudeAgent");
const sampleModelSelection = {
  instanceId: sampleProviderInstanceId,
  model: "claude-sonnet",
} as const;

function withToolkitPolicySummary<T extends object>(
  thread: T,
  summary: ToolkitPolicySummary | undefined,
): T {
  return summary === undefined ? thread : ({ ...thread, toolkitPolicySummary: summary } as T);
}

function makeThreadShell(
  overrides: Partial<OrchestrationV2ThreadShell> & {
    readonly id: ThreadId;
    readonly toolkitPolicySummary?: ToolkitPolicySummary | undefined;
  },
): OrchestrationV2ThreadShell {
  const { toolkitPolicySummary, ...rest } = overrides;
  return withToolkitPolicySummary(
    makeRawThreadShell({
      projectId: sampleProjectId,
      title: "Inspect tools",
      providerInstanceId: sampleProviderInstanceId,
      modelSelection: sampleModelSelection,
      createdAt: sampleTimestamp,
      updatedAt: sampleTimestamp,
      ...rest,
    }),
    toolkitPolicySummary,
  );
}

function makeThreadProjection(thread: OrchestrationV2ThreadShell): OrchestrationV2ThreadProjection {
  const toolkitPolicySummary = selectThreadToolkitPolicySummary(thread);
  return {
    thread: withToolkitPolicySummary(
      {
        id: thread.id,
        projectId: thread.projectId,
        title: thread.title,
        providerInstanceId: thread.providerInstanceId,
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        branch: thread.branch,
        worktreePath: thread.worktreePath,
        activeProviderThreadId: thread.activeProviderThreadId,
        lineage: thread.lineage,
        forkedFrom: thread.forkedFrom,
        createdAt: thread.createdAt,
        updatedAt: thread.updatedAt,
        archivedAt: thread.archivedAt,
        settledOverride: thread.settledOverride,
        settledAt: thread.settledAt,
        lastVisitedAt: thread.lastVisitedAt ?? null,
        pinnedAt: thread.pinnedAt ?? null,
        deletedAt: thread.deletedAt,
        createdBy: thread.createdBy,
        creationSource: thread.creationSource,
      },
      toolkitPolicySummary,
    ),
    messages: [],
    turnItems: [],
    visibleTurnItems: [],
    runs: [],
    attempts: [],
    providerThreads: [],
    providerSessions: [],
    providerTurns: [],
    runtimeRequests: [],
    plans: [],
    nodes: [],
    subagents: [],
    checkpoints: [],
    checkpointScopes: [],
    contextHandoffs: [],
    contextTransfers: [],
    updatedAt: sampleTimestamp,
  };
}

function makeShellSnapshot(input: {
  readonly sequence?: number;
  readonly threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly archivedThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
}): OrchestrationV2ShellSnapshot {
  return {
    schemaVersion: 2,
    snapshotSequence: input.sequence ?? 1,
    projects: [],
    threads: [...(input.threads ?? [])],
    archivedThreads: [...(input.archivedThreads ?? [])],
  };
}

function setupMocks() {
  const actEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = actEnv.IS_REACT_ACT_ENVIRONMENT;
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;

  const registry = AtomRegistry.make();
  mocks.registry = registry;
  mocks.indexAtoms.clear();
  mocks.shellStateAtoms.clear();
  mocks.detailStructureAtoms.clear();
  mocks.detailSequenceAtoms.clear();
  mocks.threadStateAtoms.clear();
  mocks.backingThreadStateAtoms.clear();
  mocks.warmThreadStateAtoms.clear();
  mocks.linkedViewAtoms.clear();
  mocks.detailStructures.clear();
  mocks.directEnvironmentCalls = [];
  mocks.makeDirectSupervisor = null;
  mocks.serverConfigAtoms.clear();
  mocks.sessionStateAtoms.clear();
  mocks.lastPaneSheetProps = null;
  mocks.remoteRuntimeByEnv.clear();
  mocks.contextPolicyPermittedAtom = Atom.make(false);
  mocks.contextPolicyFalseAtom = Atom.make(false);
  mocks.contextPolicyPermissionCalls = [];
  mocks.dispatchedCommands = [];
  mocks.dispatchCommandResult = null;
  mocks.announcements = [];
  mocks.appState = "active";
  mocks.appStateListeners.clear();

  const container = document.createElement("div");
  const root = createRoot(container);

  const setEnvironmentThreads = (
    environmentId: EnvironmentId,
    input: {
      readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
      readonly archivedThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
      readonly sequence?: number;
      readonly threadSequences?: ReadonlyMap<ThreadId, number>;
    },
  ) => {
    const snapshot = makeShellSnapshot(input);
    const index = new Map(input.threads.map((thread) => [thread.id, thread] as const));
    registry.set(getIndexAtom(environmentId), index);
    registry.set(getShellStateAtom(environmentId), {
      ...EMPTY_SHELL_STATE,
      status: "live",
      snapshot: Option.some(snapshot),
      threadSequences: input.threadSequences ?? shellThreadSequencesFromSnapshot(snapshot),
    });
  };

  const setThreadDetail = (
    ref: ScopedThreadRef,
    thread: OrchestrationV2ThreadShell,
    sequence = 1,
  ) => {
    const projection = makeThreadProjection(thread);
    const structure: EnvironmentThreadStructure = {
      environmentId: ref.environmentId,
      projection,
    };
    mocks.detailStructures.set(threadRefKey(ref), structure);
    registry.set(getDetailStructureAtom(ref), structure);
    registry.set(getDetailSequenceAtom(ref), sequence);
  };

  const setLinkedProjection = (
    target: {
      readonly viaEnvironmentId: EnvironmentId;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
    },
    summary: ToolkitPolicySummary | undefined,
  ) => {
    const thread = makeThreadShell({
      id: target.threadId,
      ...(summary === undefined ? {} : { toolkitPolicySummary: summary }),
    });
    const key = `${target.viaEnvironmentId}:${target.environmentId}:${target.threadId}`;
    registry.set(getLinkedViewAtom(key), {
      thread: {
        projection: makeThreadProjection(thread),
        status: "live",
        error: null,
        hasEarlierHistory: false,
      } as unknown as LinkedThreadView["thread"],
      error: null,
      history: { loading: false, failed: false },
      loadEarlier: () => {},
    });
  };

  return {
    registry,
    container,
    setEnvironmentThreads,
    setThreadDetail,
    setLinkedProjection,
    render(element: ReactNode) {
      act(() =>
        root.render(
          <RegistryContext.Provider value={registry}>{element}</RegistryContext.Provider>,
        ),
      );
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
      mocks.registry = null;
      actEnv.IS_REACT_ACT_ENVIRONMENT = previous;
    },
  };
}

type DirectFixture = Extract<ThreadToolsReadFixture, { readonly target: "direct" }>;

function makeFixturePort(initialFixture: DirectFixture, onRefresh = vi.fn()) {
  const calls: Array<ThreadToolsDirectReadRequest> = [];
  const createPort = (fixture: DirectFixture) => (request: ThreadToolsDirectReadRequest) => {
    calls.push(request);
    return {
      state: resolveDirectFixtureState(fixture, request.expanded),
      refresh: onRefresh,
    };
  };
  let port = createPort(initialFixture);
  return {
    get port() {
      return port;
    },
    calls,
    onRefresh,
    setFixture(next: DirectFixture) {
      port = createPort(next);
    },
  };
}

it("mounts collapsed Tools at the bottom of AgentInspector, reads only on expand, and drops owner data on downgrade or inactive layout", () => {
  using screen = setupMocks();
  const threadRef = {
    environmentId: EnvironmentId.make("tools-owner"),
    threadId: ThreadId.make("thread-tools-fixture"),
  };
  screen.setEnvironmentThreads(threadRef.environmentId, {
    threads: [makeThreadShell({ id: threadRef.threadId })],
  });
  const fixturePort = makeFixturePort(threadToolsReadFixtures.ownerWarm);

  screen.render(
    <AgentInspector
      threadRef={threadRef}
      projectPath="/repo"
      compactDisabled={false}
      onSendCommand={async () => null}
      directToolsPort={fixturePort.port}
    />,
  );

  // Starts collapsed below Session, Context, Stats and does not expand the direct port.
  const headings = [...screen.container.querySelectorAll("h2")].map((node) => node.textContent);
  expect(headings).toEqual(["Session", "Context", "Stats"]);
  expect(fixturePort.calls.at(-1)).toEqual({
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
    expanded: false,
  });
  expect(screen.container.textContent).not.toContain("@scope/name:connector");

  // Expanding Tools triggers an expanded read for this exact target.
  const disclosure = screen.container.querySelector(
    'button[aria-label="Tools"]',
  ) as HTMLButtonElement | null;
  expect(disclosure).not.toBeNull();
  act(() => disclosure!.click());
  expect(fixturePort.calls.at(-1)).toEqual({
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
    expanded: true,
  });
  expect(screen.container.textContent).toContain("@scope/name:connector");

  // Marking the layout inactive (e.g., folded sheet closing) stops reads while keeping the last rendered body through exit.
  screen.render(
    <AgentInspector
      threadRef={threadRef}
      projectPath="/repo"
      compactDisabled={false}
      onSendCommand={async () => null}
      active={false}
      directToolsPort={fixturePort.port}
    />,
  );
  expect(fixturePort.calls.at(-1)?.expanded).toBe(false);
  expect(screen.container.textContent).toContain("@scope/name:connector");

  // Re-activating restores expanded view, then a grant downgrade in the shared query drops owner payload immediately.
  screen.render(
    <AgentInspector
      threadRef={threadRef}
      projectPath="/repo"
      compactDisabled={false}
      onSendCommand={async () => null}
      active
      directToolsPort={fixturePort.port}
    />,
  );
  expect(screen.container.textContent).toContain("@scope/name:connector");

  fixturePort.setFixture(threadToolsReadFixtures.withoutReadScope);
  screen.render(
    <AgentInspector
      threadRef={threadRef}
      projectPath="/repo"
      compactDisabled={false}
      onSendCommand={async () => null}
      active
      directToolsPort={fixturePort.port}
    />,
  );
  expect(screen.container.textContent).toContain("This session cannot read thread tools.");
  expect(screen.container.textContent).not.toContain("@scope/name:connector");
});

it("shows passive SSE summary in LinkedAgentInspector with zero direct RPC calls even when expanded", () => {
  using screen = setupMocks();
  const target = {
    viaEnvironmentId: EnvironmentId.make("via-env"),
    environmentId: EnvironmentId.make("tools-owner"),
    threadId: ThreadId.make("thread-tools-fixture"),
    label: "Mac Studio",
    title: "Remote work",
  };
  screen.setLinkedProjection(target, threadToolsReadFixtures.linked.state.summary);

  screen.render(<LinkedAgentInspector target={target} />);

  // Collapsed header can show known off count without calling any direct read port.
  expect(mocks.directEnvironmentCalls).toEqual([]);
  const disclosure = screen.container.querySelector(
    'button[aria-expanded="false"]',
  ) as HTMLButtonElement | null;
  expect(disclosure?.getAttribute("aria-label")).toBe("Tools, 2 off");

  act(() => disclosure!.click());
  expect(mocks.directEnvironmentCalls).toEqual([]);
  expect(screen.container.textContent).toContain("Browser preview");
  expect(screen.container.textContent).toContain(
    "Connect to Mac Studio to inspect full thread tools.",
  );

  // Older peer with absent summary shows unknown and never fabricates a Default badge.
  act(() => screen.setLinkedProjection(target, undefined));
  expect(screen.container.textContent).toContain("Toolkit status is unknown on this linked view.");
  expect(screen.container.textContent).not.toContain("Default");
  expect(mocks.directEnvironmentCalls).toEqual([]);
});

it("keeps folded sheet presentation mounted during dismissal while releasing an in-flight read and ignoring late completion", () => {
  using screen = setupMocks();
  const threadRef = {
    environmentId: EnvironmentId.make("tools-owner"),
    threadId: ThreadId.make("thread-tools-fixture"),
  };
  screen.setEnvironmentThreads(threadRef.environmentId, {
    threads: [makeThreadShell({ id: threadRef.threadId })],
  });
  let inFlightState: import("@t3tools/client-runtime/state/thread-tools-fixtures").ThreadToolsReadState =
    { status: "loading" };
  let activeReadGeneration = 0;
  let released = false;
  const calls: Array<ThreadToolsDirectReadRequest> = [];
  const createDeferredPort =
    (state: import("@t3tools/client-runtime/state/thread-tools-fixtures").ThreadToolsReadState) =>
    (request: ThreadToolsDirectReadRequest) => {
      calls.push(request);
      if (!request.expanded) {
        if (activeReadGeneration > 0) released = true;
        return { state: { status: "collapsed" as const } };
      }
      if (activeReadGeneration === 0) activeReadGeneration = 1;
      return { state };
    };
  let deferredPort = createDeferredPort(inFlightState);
  const renderInFoldedSheet = (sheetOpen: boolean) => {
    const active = isAgentInspectorReadActive({
      inSheet: true,
      sheetOpen,
      columnSupported: false,
      auxiliaryPaneVisible: false,
      nativeColumnVisible: false,
    });
    screen.render(
      <AgentInspector
        threadRef={threadRef}
        projectPath="/repo"
        compactDisabled={false}
        onSendCommand={async () => null}
        active={active}
        directToolsPort={deferredPort}
      />,
    );
  };

  renderInFoldedSheet(true);
  const disclosure = screen.container.querySelector(
    'button[aria-label="Tools"]',
  ) as HTMLButtonElement | null;
  expect(disclosure).not.toBeNull();
  act(() => disclosure!.click());
  expect(calls.at(-1)?.expanded).toBe(true);
  expect(screen.container.textContent).toContain("Loading thread tools…");

  // Sheet close begins: AgentInspector stays mounted for the dismiss animation, read releases immediately,
  // and the last rendered loading banner stays visible while late completion is ignored.
  renderInFoldedSheet(false);
  expect(released).toBe(true);
  expect(calls.at(-1)?.expanded).toBe(false);
  expect(screen.container.textContent).toContain("Session");
  expect(screen.container.textContent).toContain("Loading thread tools…");

  // Deferred read settles late while the dismissing sheet is still mounted: closing view ignores it.
  inFlightState = threadToolsReadFixtures.ownerWarm.state;
  deferredPort = createDeferredPort(inFlightState);
  renderInFoldedSheet(false);
  expect(screen.container.textContent).toContain("Loading thread tools…");
  expect(screen.container.textContent).not.toContain("@scope/name:connector");
  expect(screen.container.textContent).not.toContain("Active T3 tool connection");
});

it("stops reads at programmatic close and native dismissal start while preserving the body, restores on cancelled native dismissal or reopen, and keeps other panes working", () => {
  using screen = setupMocks();
  const threadRef = {
    environmentId: EnvironmentId.make("tools-owner"),
    threadId: ThreadId.make("thread-tools-fixture"),
  };
  screen.setEnvironmentThreads(threadRef.environmentId, {
    threads: [makeThreadShell({ id: threadRef.threadId })],
  });
  const fixturePort = makeFixturePort(threadToolsReadFixtures.ownerWarm);

  function SheetBoundAgentInspector() {
    const inSheet = use(InspectorSheetContext) !== null;
    const sheetOpen = use(InspectorSheetOpenContext);
    const active = isAgentInspectorReadActive({
      inSheet,
      sheetOpen,
      columnSupported: false,
      auxiliaryPaneVisible: false,
      nativeColumnVisible: false,
    });
    return (
      <AgentInspector
        threadRef={threadRef}
        projectPath="/repo"
        compactDisabled={false}
        onSendCommand={async () => null}
        active={active}
        directToolsPort={fixturePort.port}
      />
    );
  }

  const afterClose = vi.fn();
  function OtherInspectorPane() {
    const close = use(InspectorSheetContext);
    return (
      <div>
        <span>Files pane body</span>
        <button type="button" onClick={() => close?.(afterClose)}>
          Close files pane
        </button>
      </div>
    );
  }

  const onClose = vi.fn();
  const renderSheet = (open: boolean, activePane: "agent" | "files" = "agent") =>
    screen.render(
      <WorkspaceInspectorSheet
        open={open}
        onClose={onClose}
        content={{
          active: activePane,
          panes: [
            { key: "agent", render: () => <SheetBoundAgentInspector /> },
            { key: "files", render: () => <OtherInspectorPane /> },
          ],
        }}
      />,
    );

  // Open folded sheet and expand Tools to load owner body.
  renderSheet(true);
  const disclosure = screen.container.querySelector(
    'button[aria-label="Tools"]',
  ) as HTMLButtonElement | null;
  expect(disclosure).not.toBeNull();
  act(() => disclosure!.click());
  expect(fixturePort.calls.at(-1)?.expanded).toBe(true);
  expect(screen.container.textContent).toContain("@scope/name:connector");

  // Native iOS drag dismissal starts while `open` is still true: reads stop immediately, body stays visible.
  expect(mocks.lastPaneSheetProps?.onWillDisappear).toBeTypeOf("function");
  act(() => mocks.lastPaneSheetProps!.onWillDisappear!());
  expect(fixturePort.calls.at(-1)?.expanded).toBe(false);
  expect(screen.container.textContent).toContain("@scope/name:connector");

  // Native drag dismissal is cancelled: sheet reappears, reads resume, and live updates apply.
  expect(mocks.lastPaneSheetProps?.onWillAppear).toBeTypeOf("function");
  act(() => mocks.lastPaneSheetProps!.onWillAppear!());
  expect(fixturePort.calls.at(-1)?.expanded).toBe(true);
  fixturePort.setFixture(threadToolsReadFixtures.withoutReadScope);
  renderSheet(true);
  expect(screen.container.textContent).toContain("This session cannot read thread tools.");
  expect(screen.container.textContent).not.toContain("@scope/name:connector");

  // Restore warm fixture, then trigger programmatic close: reads stop immediately while body stays until onDismiss.
  fixturePort.setFixture(threadToolsReadFixtures.ownerWarm);
  renderSheet(true);
  expect(screen.container.textContent).toContain("@scope/name:connector");
  renderSheet(false);
  expect(fixturePort.calls.at(-1)?.expanded).toBe(false);
  expect(screen.container.textContent).toContain("@scope/name:connector");
  act(() => mocks.lastPaneSheetProps!.onDismiss!());
  expect(screen.container.querySelector('[data-testid="pane-sheet"]')).toBeNull();

  // Reopen after dismissal finishes: fresh session starts collapsed with zero reads, then expands cleanly.
  const callsBeforeReopen = fixturePort.calls.length;
  renderSheet(true);
  expect(fixturePort.calls.slice(callsBeforeReopen).every((call) => call.expanded === false)).toBe(
    true,
  );
  const freshDisclosure = screen.container.querySelector(
    'button[aria-label="Tools"]',
  ) as HTMLButtonElement | null;
  expect(freshDisclosure).not.toBeNull();
  act(() => freshDisclosure!.click());
  expect(fixturePort.calls.at(-1)?.expanded).toBe(true);
  expect(screen.container.textContent).toContain("@scope/name:connector");

  // Complete a native dismissal on the reopened sheet: onWillDisappear stops reads, onNativeDismiss notifies onClose and unmounts.
  act(() => mocks.lastPaneSheetProps!.onWillDisappear!());
  expect(fixturePort.calls.at(-1)?.expanded).toBe(false);
  expect(screen.container.textContent).toContain("@scope/name:connector");
  act(() => mocks.lastPaneSheetProps!.onNativeDismiss!());
  expect(onClose).toHaveBeenCalledTimes(1);
  renderSheet(false);
  expect(screen.container.querySelector('[data-testid="pane-sheet"]')).toBeNull();

  // Other inspector panes keep their existing close(then) callback behavior.
  renderSheet(true, "files");
  expect(screen.container.textContent).toContain("Files pane body");
  const closeFilesButton = [...screen.container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Close files pane"),
  );
  expect(closeFilesButton).toBeDefined();
  act(() => closeFilesButton!.click());
  expect(onClose).toHaveBeenCalledTimes(2);
  expect(afterClose).not.toHaveBeenCalled();
  renderSheet(false, "files");
  expect(screen.container.textContent).toContain("Files pane body");
  act(() => mocks.lastPaneSheetProps!.onDismiss!());
  expect(afterClose).toHaveBeenCalledOnce();
  expect(screen.container.querySelector('[data-testid="pane-sheet"]')).toBeNull();
});

it("resolves provider-native child attribution through the real resolver and blocks reads when any ancestor is missing, null, or cyclic", () => {
  using screen = setupMocks();
  const environmentId = EnvironmentId.make("tools-owner");
  const ownerThreadId = ThreadId.make("owner-thread-with-policy");
  const archivedOwnerThreadId = ThreadId.make("archived-owner-thread");
  const childThreadId = ThreadId.make("native-child-no-attachment");
  const nestedIntermediateId = ThreadId.make("native-intermediate-child");
  const nestedGrandChildId = ThreadId.make("native-grandchild-resolved");
  const missingIntermediateId = ThreadId.make("missing-native-parent");
  const strandedGrandChildId = ThreadId.make("native-grandchild-missing-parent");
  const orphanThreadId = ThreadId.make("native-orphan");
  const cycleAId = ThreadId.make("native-cycle-a");
  const cycleBId = ThreadId.make("native-cycle-b");

  const ownerThread = makeThreadShell({
    id: ownerThreadId,
    creationSource: "mobile",
    lineage: { rootThreadId: ownerThreadId, parentThreadId: null, relationshipToParent: null },
    toolkitPolicySummary: threadToolsReadFixtures.linked.state.summary,
  });
  const archivedOwnerThread = makeThreadShell({
    id: archivedOwnerThreadId,
    creationSource: "mobile",
    archivedAt: sampleTimestamp,
    lineage: {
      rootThreadId: archivedOwnerThreadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    toolkitPolicySummary: threadToolsReadFixtures.linked.state.summary,
  });
  const childThread = makeThreadShell({
    id: childThreadId,
    creationSource: "provider",
    lineage: {
      rootThreadId: ownerThreadId,
      parentThreadId: ownerThreadId,
      relationshipToParent: "subagent",
    },
  });
  const nestedIntermediateThread = makeThreadShell({
    id: nestedIntermediateId,
    creationSource: "provider",
    lineage: {
      rootThreadId: archivedOwnerThreadId,
      parentThreadId: archivedOwnerThreadId,
      relationshipToParent: "subagent",
    },
  });
  const nestedGrandChildThread = makeThreadShell({
    id: nestedGrandChildId,
    creationSource: "provider",
    lineage: {
      rootThreadId: archivedOwnerThreadId,
      parentThreadId: nestedIntermediateId,
      relationshipToParent: "subagent",
    },
  });
  const strandedGrandChildThread = makeThreadShell({
    id: strandedGrandChildId,
    creationSource: "provider",
    lineage: {
      rootThreadId: ownerThreadId,
      parentThreadId: missingIntermediateId,
      relationshipToParent: "subagent",
    },
  });
  const orphanThread = makeThreadShell({
    id: orphanThreadId,
    creationSource: "provider",
    lineage: {
      rootThreadId: orphanThreadId,
      parentThreadId: null,
      relationshipToParent: "subagent",
    },
  });
  const cycleAThread = makeThreadShell({
    id: cycleAId,
    creationSource: "provider",
    lineage: {
      rootThreadId: cycleAId,
      parentThreadId: cycleBId,
      relationshipToParent: "subagent",
    },
  });
  const cycleBThread = makeThreadShell({
    id: cycleBId,
    creationSource: "provider",
    lineage: {
      rootThreadId: cycleAId,
      parentThreadId: cycleAId,
      relationshipToParent: "subagent",
    },
  });

  screen.setEnvironmentThreads(environmentId, {
    threads: [
      ownerThread,
      childThread,
      nestedIntermediateThread,
      nestedGrandChildThread,
      strandedGrandChildThread,
      orphanThread,
      cycleAThread,
      cycleBThread,
    ],
    archivedThreads: [archivedOwnerThread],
  });

  // Port receives the selected thread ID (real mobileThreadTools resolves native children internally).
  const calls: Array<ThreadToolsDirectReadRequest> = [];
  const port = (request: ThreadToolsDirectReadRequest) => {
    calls.push(request);
    if (!request.expanded) return { state: { status: "collapsed" as const } };
    if (request.threadId === childThreadId) {
      return {
        state: {
          status: "ready" as const,
          snapshot: { ...threadToolsRevisionFixture.current.snapshot, threadId: ownerThreadId },
          attribution: {
            kind: "owning_thread" as const,
            ownerThreadId,
            ownerTitle: ownerThread.title,
          },
        },
      };
    }
    if (request.threadId === nestedGrandChildId) {
      return {
        state: {
          status: "ready" as const,
          snapshot: {
            ...threadToolsRevisionFixture.current.snapshot,
            threadId: archivedOwnerThreadId,
          },
          attribution: {
            kind: "owning_thread" as const,
            ownerThreadId: archivedOwnerThreadId,
            ownerTitle: archivedOwnerThread.title,
          },
        },
      };
    }
    return {
      state: {
        status: "ready" as const,
        snapshot: {
          ...threadToolsReadFixtures.stopped.state.snapshot,
          threadId: request.threadId,
        },
      },
    };
  };

  // Nested native grandchild with a missing intermediate ancestor must NEVER query the missing parent
  // or jump over it to rootThreadId; zero expanded reads occur and attribution-unavailable renders.
  const callsBeforeMissing = calls.length;
  screen.render(
    <AgentInspector
      threadRef={{ environmentId, threadId: strandedGrandChildId }}
      projectPath="/repo"
      compactDisabled
      onSendCommand={async () => null}
      directToolsPort={port}
    />,
  );
  const missingDisclosure = screen.container.querySelector(
    'button[aria-expanded="false"]',
  ) as HTMLButtonElement | null;
  expect(missingDisclosure?.getAttribute("aria-label")).toBe("Tools");
  act(() => missingDisclosure!.click());
  expect(calls.slice(callsBeforeMissing).every((call) => call.expanded === false)).toBe(true);
  expect(calls.some((call) => call.threadId === missingIntermediateId)).toBe(false);
  expect(screen.container.textContent).toContain("attribution is unavailable");
  expect(screen.container.textContent).not.toContain("No active T3 tool connection");
  expect(screen.container.textContent).not.toContain("Default");

  screen.render(
    <AgentInspector
      threadRef={{ environmentId, threadId: childThreadId }}
      projectPath="/repo"
      compactDisabled
      onSendCommand={async () => null}
      directToolsPort={port}
    />,
  );

  // Collapsed badge reflects the owning thread's restriction, with no read yet.
  const disclosure = screen.container.querySelector(
    'button[aria-expanded="false"]',
  ) as HTMLButtonElement | null;
  expect(disclosure?.getAttribute("aria-label")).toBe("Tools, 2 off");
  expect(calls.at(-1)).toEqual({ environmentId, threadId: childThreadId, expanded: false });

  // Expanding passes the selected child thread ID so the shared controller resolves the owner without cold detail.
  act(() => disclosure!.click());
  expect(calls.at(-1)).toEqual({ environmentId, threadId: childThreadId, expanded: true });
  expect(screen.container.textContent).toContain("Active T3 tool connection");
  expect(screen.container.textContent).toContain("Restricted work active");
  expect(screen.container.textContent).toContain(
    "Follows the owning thread's read-only tool gate.",
  );
  expect(screen.container.textContent).not.toContain("No active T3 tool connection");

  // Removing the owning thread from the scoped shell while expanded stops reads and falls back to unavailable.
  const callsBeforeRemoval = calls.length;
  act(() => {
    screen.setEnvironmentThreads(environmentId, {
      threads: [
        childThread,
        nestedIntermediateThread,
        nestedGrandChildThread,
        strandedGrandChildThread,
        orphanThread,
        cycleAThread,
        cycleBThread,
      ],
      archivedThreads: [archivedOwnerThread],
    });
  });
  expect(calls.slice(callsBeforeRemoval).every((call) => call.expanded === false)).toBe(true);
  const removedOwnerDisclosure = screen.container.querySelector(
    'button[aria-expanded="false"]',
  ) as HTMLButtonElement | null;
  expect(removedOwnerDisclosure?.getAttribute("aria-label")).toBe("Tools");
  act(() => removedOwnerDisclosure!.click());
  expect(calls.slice(callsBeforeRemoval).every((call) => call.expanded === false)).toBe(true);
  expect(screen.container.textContent).toContain("attribution is unavailable");

  // An already-warm parent detail projection reactively resolves attribution and drops it on a
  // detail-only deletion tombstone without any shell event (D third-review arrival + withdrawal).
  const warmOwnerAtom = getThreadStateAtom(environmentId, ownerThreadId);
  const releaseWarmOwner = screen.registry.mount(warmOwnerAtom);
  try {
    act(() => {
      const warmOwnerProjection = makeThreadProjection(ownerThread);
      screen.registry.set(
        warmOwnerAtom,
        AsyncResult.success({
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          data: Option.some(warmOwnerProjection),
        }),
      );
    });
    const warmDisclosure = screen.container.querySelector(
      'button[aria-expanded="false"]',
    ) as HTMLButtonElement | null;
    expect(warmDisclosure?.getAttribute("aria-label")).toBe("Tools, 2 off");
    act(() => warmDisclosure!.click());
    expect(calls.at(-1)).toEqual({ environmentId, threadId: childThreadId, expanded: true });
    expect(screen.container.textContent).toContain("Active T3 tool connection");

    // Detail-only deletion tombstone clears attribution and releases the expanded read without a shell tick.
    act(() => {
      const deletedProjection = makeThreadProjection(ownerThread);
      screen.registry.set(
        warmOwnerAtom,
        AsyncResult.success({
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          data: Option.some({
            ...deletedProjection,
            thread: { ...deletedProjection.thread, deletedAt: sampleTimestamp },
          }),
        }),
      );
    });
    expect(calls.at(-1)).toEqual({ environmentId, threadId: childThreadId, expanded: false });
    expect(screen.container.textContent).not.toContain("Active T3 tool connection");
  } finally {
    releaseWarmOwner();
  }

  // Restore full scoped thread set for nested archived-owner and orphan/cycle checks.
  act(() => {
    screen.setEnvironmentThreads(environmentId, {
      threads: [
        ownerThread,
        childThread,
        nestedIntermediateThread,
        nestedGrandChildThread,
        strandedGrandChildThread,
        orphanThread,
        cycleAThread,
        cycleBThread,
      ],
      archivedThreads: [archivedOwnerThread],
      sequence: 3,
    });
  });

  // Nested native grandchild resolves through active intermediate child to its archived non-native owner.
  screen.render(
    <AgentInspector
      threadRef={{ environmentId, threadId: nestedGrandChildId }}
      projectPath="/repo"
      compactDisabled
      onSendCommand={async () => null}
      directToolsPort={port}
    />,
  );
  const nestedDisclosure = screen.container.querySelector(
    'button[aria-expanded="false"]',
  ) as HTMLButtonElement | null;
  expect(nestedDisclosure?.getAttribute("aria-label")).toBe("Tools, 2 off");
  act(() => nestedDisclosure!.click());
  expect(calls.at(-1)).toEqual({
    environmentId,
    threadId: nestedGrandChildId,
    expanded: true,
  });
  expect(screen.container.textContent).toContain("Active T3 tool connection");

  // Null-parent orphan and cyclic native chain both show attribution-unavailable with zero reads.
  for (const unavailableThreadId of [orphanThreadId, cycleAId]) {
    const callsBeforeUnavailable = calls.length;
    screen.render(
      <AgentInspector
        threadRef={{ environmentId, threadId: unavailableThreadId }}
        projectPath="/repo"
        compactDisabled
        onSendCommand={async () => null}
        directToolsPort={port}
      />,
    );
    const unavailableDisclosure = screen.container.querySelector(
      'button[aria-expanded="false"]',
    ) as HTMLButtonElement | null;
    expect(unavailableDisclosure).not.toBeNull();
    act(() => unavailableDisclosure!.click());
    expect(calls.slice(callsBeforeUnavailable).every((call) => call.expanded === false)).toBe(true);
    expect(screen.container.textContent).toContain("attribution is unavailable");
    expect(screen.container.textContent).not.toContain("No active T3 tool connection");
    expect(screen.container.textContent).not.toContain("Default");
  }
});

it("keeps a removed collapsed Tools policy badge cleared across unrelated shell deltas", () => {
  using screen = setupMocks();
  const environmentId = EnvironmentId.make("tools-direct-seq");
  const threadId = ThreadId.make("thread-policy-seq");
  const unrelatedId = ThreadId.make("thread-unrelated-seq");
  const ref = { environmentId, threadId };
  const restrictedSummary: ToolkitPolicySummary = {
    version: 1,
    revision: 2,
    off: ["browser"],
    unknownOffCount: 0,
    restrictedWork: "active",
  };
  const threadWithPolicy = makeThreadShell({
    id: threadId,
    title: "Policy thread",
    toolkitPolicySummary: restrictedSummary,
  });
  const threadWithoutPolicy = makeThreadShell({
    id: threadId,
    title: "Policy thread",
  });
  const unrelatedThread = makeThreadShell({
    id: unrelatedId,
    title: "Other thread",
  });

  screen.setEnvironmentThreads(environmentId, {
    threads: [threadWithPolicy, unrelatedThread],
    sequence: 10,
  });
  screen.setThreadDetail(ref, threadWithPolicy, 10);
  const fixturePort = makeFixturePort(threadToolsReadFixtures.ownerWarm);
  screen.render(
    <AgentInspector
      threadRef={ref}
      projectPath="/repo"
      compactDisabled
      onSendCommand={async () => null}
      directToolsPort={fixturePort.port}
    />,
  );
  const disclosure = () =>
    screen.container.querySelector('button[aria-expanded="false"]') as HTMLButtonElement | null;
  expect(disclosure()?.getAttribute("aria-label")).toBe("Tools, 1 off");

  // Detail removes policy at seq 20 while shell still holds the seq-10 row.
  act(() => {
    screen.setThreadDetail(ref, threadWithoutPolicy, 20);
  });
  expect(disclosure()?.getAttribute("aria-label")).toBe("Tools");

  // Unrelated shell delta advances snapshotSequence to 21 without updating threadId's sequence (stays 10).
  act(() => {
    screen.setEnvironmentThreads(environmentId, {
      threads: [threadWithPolicy, { ...unrelatedThread, title: "Other thread updated" }],
      sequence: 21,
      threadSequences: new Map([
        [threadId, 10],
        [unrelatedId, 21],
      ]),
    });
  });
  expect(disclosure()?.getAttribute("aria-label")).toBe("Tools");
});

it.each([
  { mode: "direct", advertised: false, subscriptions: 0 },
  { mode: "direct", advertised: true, subscriptions: 1 },
  { mode: "linked", advertised: false, subscriptions: 0 },
  { mode: "linked", advertised: true, subscriptions: 1 },
] as const)(
  "opens a $mode Inspector with $subscriptions Tasks subscriptions when advertised=$advertised",
  async ({ mode, advertised, subscriptions }) => {
    using screen = setupMocks();
    const fixture = mode === "direct" ? threadTasksFixtures.local : threadTasksFixtures.linked;
    const viaEnvironmentId = EnvironmentId.make("mobile-tasks-via");
    const transportEnv = mode === "direct" ? fixture.owner.environmentId : viaEnvironmentId;
    const config = {
      environment: {
        capabilities: {
          threadTasksV1: mode === "direct" && advertised,
          peerThreadTasksRelayV1: mode === "linked" && advertised,
        },
      },
    } as ServerConfig;
    const opened = Promise.withResolvers<void>();
    const stream = () => {
      opened.resolve();
      return Stream.fromIterable(fixture.frames).pipe(Stream.concat(Stream.never));
    };
    const direct = vi.fn(stream);
    const linked = vi.fn(stream);
    const tools = vi.fn(() => Effect.die("Tools must remain collapsed"));
    const extraConfig = vi.fn(() => Stream.never);
    const applyAction = vi.fn(() => Effect.die("Unexpected action request"));
    const receiptPage = vi.fn(() => Effect.die("Unexpected receipt request"));
    const socket = {
      initialConfig: Effect.succeed(config),
      subscribeServerConfig: extraConfig,
      client: {
        [ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks]: direct,
        [WS_METHODS.peerLinksSubscribeThreadTasks]: linked,
        [ORCHESTRATION_V2_WS_METHODS.applyThreadTaskAction]: applyAction,
        [ORCHESTRATION_V2_WS_METHODS.getThreadTaskStop]: receiptPage,
        [THREAD_TOOLS_READ_METHOD]: tools,
      },
    } as unknown as RpcSession;
    mocks.makeDirectSupervisor = () =>
      Effect.gen(function* () {
        return {
          target: { environmentId: transportEnv, label: "Inspector fixture" },
          session: yield* SubscriptionRef.make(Option.some(socket)),
        } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
      });
    screen.registry.set(getServerConfigAtom(transportEnv), config);
    const target = { ...fixture.owner, viaEnvironmentId, label: "Studio", title: null };
    screen.setEnvironmentThreads(fixture.owner.environmentId, {
      threads: [makeThreadShell({ id: fixture.owner.threadId })],
    });
    screen.setLinkedProjection(target, undefined);

    await act(async () => {
      screen.render(
        mode === "direct" ? (
          <AgentInspector
            threadRef={fixture.owner}
            projectPath="/repo"
            compactDisabled
            onSendCommand={async () => null}
          />
        ) : (
          <LinkedAgentInspector target={target} />
        ),
      );
    });
    if (advertised) {
      await act(() => opened.promise);
    }
    expect(screen.container.textContent?.includes("Tasks")).toBe(advertised);
    expect(direct).toHaveBeenCalledTimes(mode === "direct" ? subscriptions : 0);
    expect(linked).toHaveBeenCalledTimes(mode === "linked" ? subscriptions : 0);
    expect(applyAction).not.toHaveBeenCalled();
    expect(receiptPage).not.toHaveBeenCalled();
    expect(tools).not.toHaveBeenCalled();
    expect(extraConfig).not.toHaveBeenCalled();
    expect(mocks.dispatchedCommands).toHaveLength(0);
    expect(screen.container.querySelector('button[aria-expanded="false"]')).not.toBeNull();
  },
);

it("resolves mobile native-child Tools through the shared controller without opening a cold owner detail stream", async () => {
  using screen = setupMocks();
  const environmentId = EnvironmentId.make("tools-mobile-real-child");
  const ownerId = ThreadId.make("mobile-real-owner");
  const childId = ThreadId.make("mobile-real-child");
  const ownerRef = { environmentId, threadId: ownerId };
  const childRef = { environmentId, threadId: childId };
  const restrictedSummary: ToolkitPolicySummary = {
    version: 1,
    revision: 2,
    off: ["browser"],
    unknownOffCount: 0,
    restrictedWork: "active",
  };
  const ownerShell = makeThreadShell({
    id: ownerId,
    title: "Real owner",
    toolkitPolicySummary: restrictedSummary,
  });
  const childShell = makeThreadShell({
    id: childId,
    title: "Real native child",
    creationSource: "provider",
    lineage: { rootThreadId: ownerId, parentThreadId: ownerId, relationshipToParent: "subagent" },
  });

  const rpcReads: Array<ThreadToolsReadInput> = [];
  const target = new PrimaryConnectionTarget({
    environmentId,
    label: "Mac Studio",
    httpBaseUrl: "https://mac.example.test",
    wsBaseUrl: "wss://mac.example.test",
  });
  const prepared: PreparedConnection = {
    environmentId,
    label: target.label,
    httpBaseUrl: target.httpBaseUrl,
    socketUrl: target.wsBaseUrl,
    httpAuthorization: null,
    target,
  };
  const supportedConfig = {
    environment: {
      environmentId,
      label: "Mac Studio",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "1.0.0",
      capabilities: { threadToolsReadVersion: 1 },
    },
    settings: DEFAULT_SERVER_SETTINGS,
  } as unknown as ServerConfig;
  const rpcSession = {
    client: {
      [THREAD_TOOLS_READ_METHOD]: (input: ThreadToolsReadInput) => {
        rpcReads.push(input);
        return Effect.succeed<ThreadToolsSnapshot>({
          ...threadToolsReadFixtures.scopedDirect.state.snapshot,
          threadId: input.threadId,
          policy: {
            revision: restrictedSummary.revision,
            off: restrictedSummary.off,
            unknownOffCount: restrictedSummary.unknownOffCount,
            restrictedWork: restrictedSummary.restrictedWork,
            edit: "read_only",
          },
        });
      },
    },
    initialConfig: Effect.succeed(supportedConfig),
    subscribeServerConfig: () => Stream.never,
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    closed: Effect.never,
  };
  type SupervisorSession =
    EnvironmentSupervisor.EnvironmentSupervisor["Service"]["session"] extends SubscriptionRef.SubscriptionRef<
      Option.Option<infer Session>
    >
      ? Session
      : never;
  mocks.makeDirectSupervisor = () =>
    Effect.gen(function* () {
      return EnvironmentSupervisor.EnvironmentSupervisor.of({
        target,
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected",
          generation: 1,
        }),
        session: yield* SubscriptionRef.make(
          Option.some(rpcSession as unknown as SupervisorSession),
        ),
        prepared: yield* SubscriptionRef.make(Option.some(prepared)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
    });
  // Settle the connected environment session generation before expanding, matching a connected app.
  const sessionGenAtom = environmentSessionGenerationAtom(connectionAtomRuntime, environmentId);
  const unmountSessionGen = screen.registry.mount(sessionGenAtom);
  try {
    await new Promise<void>((resolve) => {
      const unsubscribe = screen.registry.subscribe(
        sessionGenAtom,
        (generation) => {
          if (generation >= 1) {
            unsubscribe();
            resolve();
          }
        },
        { immediate: true },
      );
    });
    screen.registry.set(getServerConfigAtom(environmentId), supportedConfig);
    screen.registry.set(
      getSessionStateAtom(environmentId),
      AsyncResult.success({
        authenticated: true,
        sessionMethod: "bearer",
        permissions: AuthStandardClientScopes,
      } as unknown as AuthSessionState),
    );
    screen.setEnvironmentThreads(environmentId, {
      threads: [ownerShell, childShell],
      sequence: 10,
    });
    screen.setThreadDetail(childRef, childShell, 10);

    // Render real AgentInspector with NO directToolsPort (real mobileThreadTools controller).
    screen.render(
      <AgentInspector
        threadRef={childRef}
        projectPath="/repo"
        compactDisabled
        onSendCommand={async () => null}
      />,
    );
    const disclosure = screen.container.querySelector(
      'button[aria-expanded="false"]',
    ) as HTMLButtonElement | null;
    expect(disclosure?.getAttribute("aria-label")).toBe("Tools, 1 off");
    expect(rpcReads).toEqual([]);
    const ownerDetailAtom = getDetailStructureAtom(ownerRef);
    expect(screen.registry.getNodes().has(ownerDetailAtom)).toBe(false);

    // Expanding Tools on the native child must NOT mount the cold owner detail atom,
    // and must issue one RPC targeting the owning thread.
    await act(async () => {
      disclosure!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.registry.getNodes().has(ownerDetailAtom)).toBe(false);
    expect(rpcReads).toEqual([{ threadId: ownerId }]);
    expect(screen.container.textContent).toContain(
      "Follows the owning thread's read-only tool gate.",
    );
  } finally {
    unmountSessionGen();
  }
});

it("reactively clears and restores warm-only native-child attribution on owner unmount, remount, and deletion without a shell tick", async () => {
  using screen = setupMocks();
  const environmentId = EnvironmentId.make("tools-mobile-warm-only");
  const ownerId = ThreadId.make("mobile-warm-only-owner");
  const childId = ThreadId.make("mobile-warm-only-child");
  const childRef = { environmentId, threadId: childId };
  const restrictedSummary: ToolkitPolicySummary = {
    version: 1,
    revision: 2,
    off: ["browser"],
    unknownOffCount: 0,
    restrictedWork: "active",
  };
  const ownerShell = makeThreadShell({
    id: ownerId,
    title: "Warm-only owner",
    toolkitPolicySummary: restrictedSummary,
  });
  const childShell = makeThreadShell({
    id: childId,
    title: "Warm-only child",
    creationSource: "provider",
    lineage: { rootThreadId: ownerId, parentThreadId: ownerId, relationshipToParent: "subagent" },
  });

  // Shell intentionally OMITS ownerId.
  screen.setEnvironmentThreads(environmentId, {
    threads: [childShell],
    sequence: 10,
  });
  screen.setThreadDetail(childRef, childShell, 10);

  const fixturePort = makeFixturePort(threadToolsReadFixtures.scopedDirect);
  screen.render(
    <AgentInspector
      threadRef={childRef}
      projectPath="/repo"
      compactDisabled
      onSendCommand={async () => null}
      directToolsPort={fixturePort.port}
    />,
  );

  // Starts unattributable while warm owner is not mounted.
  const disclosure = () =>
    screen.container.querySelector("button[aria-expanded]") as HTMLButtonElement | null;
  expect(disclosure()?.getAttribute("aria-label")).toBe("Tools");

  // Inverse transition: mount warm owner elsewhere (NO shell tick) -> badge & attribution appear!
  const warmOwnerAtom = getThreadStateAtom(environmentId, ownerId);
  const releaseOwner1 = screen.registry.mount(warmOwnerAtom);
  try {
    act(() => {
      screen.registry.set(
        warmOwnerAtom,
        AsyncResult.success({
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          status: "live",
          sequence: 10,
          threadRowSequence: 10,
          data: Option.some(makeThreadProjection(ownerShell)),
        }),
      );
    });
    expect(disclosure()?.getAttribute("aria-label")).toBe("Tools, 1 off");
    act(() => disclosure()!.click());
    expect(fixturePort.calls.at(-1)?.expanded).toBe(true);
    expect(screen.container.textContent).toContain(
      "Follows the owning thread's read-only tool gate.",
    );
    expect(screen.container.textContent).not.toContain("attribution is unavailable");
  } finally {
    // Unmount warm owner WITHOUT any shell tick -> must reactively drop sample, badge, and attribution
    // without retaining ownership of the owner detail atom.
    await act(async () => {
      releaseOwner1();
      await Promise.resolve();
      await Promise.resolve();
    });
  }
  expect(screen.registry.getNodes().has(warmOwnerAtom)).toBe(false);
  expect(fixturePort.calls.at(-1)?.expanded).toBe(false);
  expect(disclosure()?.getAttribute("aria-label")).toBe("Tools");
  expect(screen.container.textContent).not.toContain(
    "Follows the owning thread's read-only tool gate.",
  );
  act(() => disclosure()!.click());
  expect(screen.container.textContent).toContain("attribution is unavailable");
  act(() => disclosure()!.click());

  // Remount warm owner (NO shell tick), expand Tools, then deliver a deletion tombstone (even with a stale shell row) -> must clear and release read!
  const releaseOwner2 = screen.registry.mount(warmOwnerAtom);
  try {
    act(() => {
      screen.registry.set(
        warmOwnerAtom,
        AsyncResult.success({
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          status: "live",
          sequence: 20,
          threadRowSequence: 20,
          data: Option.some(makeThreadProjection(ownerShell)),
        }),
      );
    });
    expect(disclosure()?.getAttribute("aria-label")).toBe("Tools, 1 off");
    act(() => disclosure()!.click());
    expect(fixturePort.calls.at(-1)?.expanded).toBe(true);
    act(() => {
      screen.setEnvironmentThreads(environmentId, {
        threads: [ownerShell, childShell],
        sequence: 20,
      });
    });

    act(() => {
      screen.registry.set(
        warmOwnerAtom,
        AsyncResult.success({
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          status: "deleted",
          sequence: 25,
          threadRowSequence: 25,
          data: Option.none(),
        }),
      );
    });
    expect(fixturePort.calls.at(-1)?.expanded).toBe(false);
    expect(disclosure()?.getAttribute("aria-label")).toBe("Tools");
  } finally {
    await act(async () => {
      releaseOwner2();
      await Promise.resolve();
      await Promise.resolve();
    });
  }
  // Closing the deleted warm owner's detail before shell catch-up must NOT fall back to the stale shell row.
  expect(screen.registry.getNodes().has(warmOwnerAtom)).toBe(false);
  expect(fixturePort.calls.at(-1)?.expanded).toBe(false);
  expect(disclosure()?.getAttribute("aria-label")).toBe("Tools");
});

it("edits mobile Context policy via stepper buttons and numeric input, reuses CommandId on retry, and keeps read-only/linked/old-server states honest", async () => {
  using screen = setupMocks();
  const environmentId = EnvironmentId.make("policy-env");
  const threadId = ThreadId.make("thread-policy-mobile");
  const threadRef = { environmentId, threadId };
  const activePtId = ProviderThreadId.make("pt-policy");
  const sessionId = ProviderSessionId.make("sess-policy");

  const makePolicyServerConfig = (
    threadPolicy: ContextPolicyCapability | undefined,
    driver = "codex",
  ) =>
    ({
      environment: {
        id: environmentId,
        label: "Mac Studio",
        capabilities: { threadUsageTotals: true, threadContextPolicy: true },
      },
      providers: [
        {
          instanceId: sampleProviderInstanceId,
          driver: ProviderDriverKind.make(driver),
          displayName: driver === "claudeAgent" ? "Claude Code" : "Codex",
          models: [],
          auth: { status: "authenticated" },
          capabilities: {
            context: {
              usageReporting: "live",
              manualCompaction: true,
              ...(threadPolicy === undefined
                ? {}
                : { autoCompaction: { mode: threadPolicy.mode, threadPolicy } }),
            },
          },
        },
      ],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        idleCompaction: "onReturn",
      },
    }) as unknown as ServerConfig;

  const shell = makeThreadShell({
    id: threadId,
    activeProviderThreadId: activePtId,
  });
  const baseProjection: OrchestrationV2ThreadProjection = {
    ...makeThreadProjection(shell),
    effectiveContextPolicy: { key: { source: "baseline" } },
    providerThreads: [
      {
        id: activePtId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: sampleProviderInstanceId,
        providerSessionId: sessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver: ProviderDriverKind.make("codex"),
          nativeId: "native-1",
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: sampleTimestamp,
        updatedAt: sampleTimestamp,
        nativeMetadata: { modelSelection: sampleModelSelection },
        contextUsage: { usedTokens: 60_000, maxTokens: 200_000 },
      },
    ],
  };

  screen.setEnvironmentThreads(environmentId, { threads: [shell] });
  mocks.detailStructures.set(threadRefKey(threadRef), {
    environmentId,
    projection: baseProjection,
  });
  mocks.remoteRuntimeByEnv.set(environmentId, {
    serverConfig: makePolicyServerConfig({
      mode: "native",
      thresholds: 1,
      canDisableRoutine: false,
      scope: "session",
      applies: "nextSession",
      limits: { minTokens: 10_000, windowReserveTokens: 5_000 },
    }),
  });
  screen.registry.set(mocks.contextPolicyPermittedAtom!, true);

  let attempt = 0;
  mocks.dispatchCommandResult = () => {
    attempt += 1;
    if (attempt === 1) {
      return Effect.fail(new MockDispatchError({ message: "Background threshold rejected" }));
    }
    if (attempt === 2) {
      return Effect.fail(
        new ConnectionTransientError({
          reason: "transport",
          detail: "Connection lost while saving",
        }),
      );
    }
    return Effect.succeed({ sequence: 2 });
  };

  screen.render(
    <AgentInspector
      threadRef={threadRef}
      projectPath="/repo"
      compactDisabled={false}
      onSendCommand={async () => null}
      active
    />,
  );

  // Collapsed by default: zero policy mode radiogroups or switches until Edit policy is opened.
  expect(screen.container.querySelector('[role="switch"]')).toBeNull();
  expect(screen.container.querySelector('[role="radiogroup"]')).toBeNull();
  const editButton = Array.from(screen.container.querySelectorAll("button")).find(
    (btn) => btn.textContent === "Edit policy",
  );
  expect(editButton).toBeDefined();
  act(() => editButton!.click());

  // Single-threshold / no-Off mode uses the touch-sized segmented control (never the small switch)
  // with both Provider defaults and Custom threshold reachable.
  expect(screen.container.querySelector('[role="switch"]')).toBeNull();
  const modeGroup = screen.container.querySelector('[role="radiogroup"]');
  expect(modeGroup?.getAttribute("data-size")).toBe("touch");
  const modeButtons = Array.from(modeGroup!.querySelectorAll("button"));
  expect(modeButtons.map((btn) => btn.textContent)).toEqual([
    "Provider defaults",
    "Custom threshold",
  ]);
  act(() => modeButtons[1]!.click());

  // Step up once from 80% -> 81% via native mobile stepper button.
  const increaseButton = screen.container.querySelector(
    'button[aria-label="Increase main compaction threshold"]',
  ) as HTMLButtonElement;
  act(() => increaseButton.click());
  const thresholdInput = screen.container.querySelector(
    'input[aria-label="Compact at (% of window)"]',
  ) as HTMLInputElement;
  expect(thresholdInput.value).toBe("81");

  // First Apply hits a definite refusal mentioning "background" with no background input mounted:
  // error must surface at form level instead of being swallowed.
  const applyButton = () =>
    Array.from(screen.container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Apply",
    )!;
  await act(async () => {
    applyButton().click();
    await Promise.resolve();
  });
  expect(screen.container.textContent).toContain("Background threshold rejected");
  expect(mocks.dispatchedCommands).toHaveLength(1);
  const firstCommandId = mocks.dispatchedCommands[0]!.input.commandId;
  expect(mocks.dispatchedCommands[0]!.input.contextPolicy).toEqual({
    mode: "threshold",
    at: { unit: "windowShare", basisPoints: 8_100 },
  });

  // Second Apply after definite refusal MUST take a fresh CommandId; it fails with unknown transport outcome.
  await act(async () => {
    applyButton().click();
    await Promise.resolve();
  });
  expect(screen.container.textContent).toContain("Connection lost while saving");
  expect(mocks.dispatchedCommands).toHaveLength(2);
  const secondCommandId = mocks.dispatchedCommands[1]!.input.commandId;
  expect(secondCommandId).not.toBe(firstCommandId);

  // Third Apply after unknown transport outcome MUST reuse secondCommandId and close on success.
  await act(async () => {
    applyButton().click();
    await Promise.resolve();
  });
  expect(mocks.dispatchedCommands).toHaveLength(3);
  expect(mocks.dispatchedCommands[2]!.input.commandId).toBe(secondCommandId);
  expect(screen.container.querySelector('[role="switch"]')).toBeNull();

  // Read-only viewer on parked Claude Off sees honest note and zero edit/bypass buttons.
  act(() => screen.registry.set(mocks.contextPolicyPermittedAtom!, false));
  mocks.remoteRuntimeByEnv.set(environmentId, {
    serverConfig: makePolicyServerConfig(
      { mode: "none", thresholds: 0, canDisableRoutine: false },
      "claudeAgent",
    ),
  });
  mocks.detailStructures.set(threadRefKey(threadRef), {
    environmentId,
    projection: {
      ...baseProjection,
      effectiveContextPolicy: {
        key: { source: "project", projectId: sampleProjectId, revision: "rev-1" },
        policy: { mode: "off" },
      },
    },
  });
  screen.render(
    <AgentInspector
      threadRef={threadRef}
      projectPath="/repo"
      compactDisabled={false}
      onSendCommand={async () => null}
      active
    />,
  );
  expect(screen.container.textContent).toContain("Saved, not applied");
  expect(screen.container.textContent).toContain(
    "This provider or model version cannot turn automatic compaction off.",
  );
  expect(
    Array.from(screen.container.querySelectorAll("button")).some(
      (btn) => btn.textContent === "Edit policy" || btn.textContent === "Use provider defaults",
    ),
  ).toBe(false);

  // LinkedAgentInspector shows honest status without touching direct environment or permission atoms.
  mocks.directEnvironmentCalls = [];
  mocks.contextPolicyPermissionCalls = [];
  const linkedTarget = {
    viaEnvironmentId: EnvironmentId.make("via-env"),
    environmentId,
    threadId,
    label: "Mac Studio",
    title: "Linked",
  };
  const linkedKey = `${linkedTarget.viaEnvironmentId}:${linkedTarget.environmentId}:${linkedTarget.threadId}`;
  act(() => {
    screen.registry.set(getLinkedViewAtom(linkedKey), {
      environmentId,
      thread: {
        projection: {
          ...baseProjection,
          effectiveContextPolicy: {
            key: { source: "thread", revision: CommandId.make("cmd-linked") },
            policy: { mode: "threshold", at: { unit: "windowShare", basisPoints: 7_500 } },
          },
        },
      },
    } as unknown as LinkedThreadView);
  });
  screen.render(<LinkedAgentInspector target={linkedTarget} />);
  expect(screen.container.textContent).toContain("Saved · Status unknown");
  expect(mocks.directEnvironmentCalls).toEqual([]);
  expect(mocks.contextPolicyPermissionCalls).toEqual([]);
});

it("saves explicit providerDefaults bypass on mobile when toggling Custom threshold off without a project default, keeping null on reset", async () => {
  using screen = setupMocks();
  const environmentId = EnvironmentId.make("policy-bypass-env");
  const threadId = ThreadId.make("thread-policy-bypass");
  const threadRef = { environmentId, threadId };
  const activePtId = ProviderThreadId.make("pt-bypass");
  const sessionId = ProviderSessionId.make("sess-bypass");
  const cmdId = CommandId.make("cmd-custom-mobile");

  const shell = makeThreadShell({
    id: threadId,
    activeProviderThreadId: activePtId,
  });
  const baseProjection: OrchestrationV2ThreadProjection = {
    ...makeThreadProjection(shell),
    thread: {
      ...makeThreadProjection(shell).thread,
      contextPolicy: { mode: "threshold", at: { unit: "windowShare", basisPoints: 8_000 } },
      contextPolicyRevision: cmdId,
    },
    effectiveContextPolicy: {
      key: { source: "thread", revision: cmdId },
      policy: { mode: "threshold", at: { unit: "windowShare", basisPoints: 8_000 } },
    },
    providerThreads: [
      {
        id: activePtId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: sampleProviderInstanceId,
        providerSessionId: sessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver: ProviderDriverKind.make("codex"),
          nativeId: "native-bypass",
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: sampleTimestamp,
        updatedAt: sampleTimestamp,
        nativeMetadata: { modelSelection: sampleModelSelection },
        contextUsage: { usedTokens: 60_000, maxTokens: 200_000 },
      },
    ],
  };

  const makeConfig = (projectDefault?: {
    readonly mode: "threshold";
    readonly at: { readonly unit: "windowShare"; readonly basisPoints: number };
  }) =>
    ({
      environment: {
        id: environmentId,
        label: "Mac Studio",
        capabilities: { threadUsageTotals: true, threadContextPolicy: true },
      },
      providers: [
        {
          instanceId: sampleProviderInstanceId,
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex",
          models: [],
          auth: { status: "authenticated" },
          capabilities: {
            context: {
              usageReporting: "live",
              manualCompaction: true,
              autoCompaction: {
                mode: "native",
                threadPolicy: {
                  mode: "native",
                  thresholds: 1,
                  canDisableRoutine: false,
                  scope: "session",
                  applies: "nextSession",
                  limits: { minTokens: 10_000, windowReserveTokens: 5_000 },
                },
              },
            },
          },
        },
      ],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides:
          projectDefault === undefined
            ? {}
            : {
                [sampleProjectId]: {
                  contextPolicy: projectDefault,
                  contextPolicyRevision: "rev-proj-1",
                },
              },
      },
    }) as unknown as ServerConfig;

  screen.setEnvironmentThreads(environmentId, { threads: [shell] });
  mocks.detailStructures.set(threadRefKey(threadRef), {
    environmentId,
    projection: baseProjection,
  });
  mocks.remoteRuntimeByEnv.set(environmentId, { serverConfig: makeConfig() });
  screen.registry.set(mocks.contextPolicyPermittedAtom!, true);

  screen.render(
    <AgentInspector
      threadRef={threadRef}
      projectPath="/repo"
      compactDisabled={false}
      onSendCommand={async () => null}
      active
    />,
  );

  const clickByText = (text: string) => {
    const button = Array.from(screen.container.querySelectorAll("button")).find(
      (btn) => btn.textContent === text,
    );
    expect(button).toBeDefined();
    act(() => button!.click());
  };

  clickByText("Edit policy");
  expect(screen.container.querySelector('[role="switch"]')).toBeNull();
  const bypassModeGroup = screen.container.querySelector('[role="radiogroup"]');
  expect(bypassModeGroup?.getAttribute("data-size")).toBe("touch");
  const providerDefaultsOption = Array.from(bypassModeGroup!.querySelectorAll("button")).find(
    (btn) => btn.textContent === "Provider defaults",
  )!;
  act(() => providerDefaultsOption.click());
  await act(async () => {
    const apply = Array.from(screen.container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Apply",
    )!;
    apply.click();
    await Promise.resolve();
  });
  expect(mocks.dispatchedCommands).toHaveLength(1);
  expect(mocks.dispatchedCommands[0]!.input.contextPolicy).toEqual({ mode: "providerDefaults" });

  // Explicit Reset to defaults saves null.
  clickByText("Edit policy");
  await act(async () => {
    const reset = Array.from(screen.container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Reset to defaults",
    )!;
    reset.click();
    await Promise.resolve();
  });
  expect(mocks.dispatchedCommands).toHaveLength(2);
  expect(mocks.dispatchedCommands[1]!.input.contextPolicy).toBeNull();

  // Adding a project default later keeps the providerDefaults thread bypassed.
  mocks.remoteRuntimeByEnv.set(environmentId, {
    serverConfig: makeConfig({
      mode: "threshold",
      at: { unit: "windowShare", basisPoints: 7_000 },
    }),
  });
  mocks.detailStructures.set(threadRefKey(threadRef), {
    environmentId,
    projection: {
      ...baseProjection,
      thread: {
        ...baseProjection.thread,
        contextPolicy: { mode: "providerDefaults" },
        contextPolicyRevision: CommandId.make("cmd-bypass-mobile"),
      },
      effectiveContextPolicy: {
        key: { source: "thread", revision: CommandId.make("cmd-bypass-mobile") },
        policy: { mode: "providerDefaults" },
      },
    },
  });
  screen.render(
    <AgentInspector
      threadRef={threadRef}
      projectPath="/repo"
      compactDisabled={false}
      onSendCommand={async () => null}
      active
    />,
  );
  expect(screen.container.textContent).toContain("Thread bypasses project default");
  expect(screen.container.textContent).toContain("Provider defaults");
  // Observed provider estimate label renders beside the context meter on mobile.
  mocks.detailStructures.set(threadRefKey(threadRef), {
    environmentId,
    projection: {
      ...baseProjection,
      providerThreads: [
        {
          ...baseProjection.providerThreads[0]!,
          contextUsage: { usedTokens: 60_000, maxTokens: 200_000, autoCompactThreshold: 170_000 },
        },
      ],
    },
  });
  screen.render(
    <AgentInspector
      threadRef={threadRef}
      projectPath="/repo"
      compactDisabled={false}
      onSendCommand={async () => null}
      active
    />,
  );
  expect(screen.container.textContent).toContain(
    "Provider auto-compaction estimate (~170,000 tokens)",
  );

  // Touch target sizes & polite save/status announcements without moving focus.
  const editButton = Array.from(screen.container.querySelectorAll("button")).find(
    (btn) => btn.textContent === "Edit policy",
  )!;
  expect(editButton.getAttribute("data-size")).toBe("default");
  act(() => editButton.click());
  const policyRadios = Array.from(screen.container.querySelectorAll('[role="radiogroup"]'));
  for (const group of policyRadios) {
    expect(group.getAttribute("data-size")).toBe("touch");
  }
  const applyBtn = Array.from(screen.container.querySelectorAll("button")).find(
    (btn) => btn.textContent === "Apply",
  )!;
  expect(applyBtn.getAttribute("data-size")).toBe("default");
  const focusBefore = document.activeElement;
  mocks.announcements = [];
  await act(async () => {
    applyBtn.click();
    await Promise.resolve();
  });
  expect(mocks.announcements).toContain("Compaction policy saved.");
  expect(document.activeElement).toBe(focusBefore);

  // Asynchronous binding transition (pending -> applied) announces politely without moving focus.
  mocks.announcements = [];
  mocks.detailStructures.set(threadRefKey(threadRef), {
    environmentId,
    projection: {
      ...baseProjection,
      providerThreads: [
        {
          ...baseProjection.providerThreads[0]!,
          contextPolicyBinding: {
            key: { source: "thread", revision: cmdId },
            basis: { modelSelection: sampleModelSelection, windowTokens: 200_000 },
            attachment: {
              providerThreadId: activePtId,
              providerSessionId: sessionId,
              nativeThreadId: "native-bypass",
              generation: "g-1",
            },
            result: { status: "applied", target: { mode: "threshold", atTokens: 160_000 } },
          },
        },
      ],
    },
  });
  screen.render(
    <AgentInspector
      threadRef={threadRef}
      projectPath="/repo"
      compactDisabled={false}
      onSendCommand={async () => null}
      active
    />,
  );
  expect(mocks.announcements.some((line) => line.includes("Applied"))).toBe(true);
  expect(document.activeElement).toBe(focusBefore);
});

it("releases the live Tasks stream through AgentInspectorWhileVisible without blanking or opening an empty sheet across blur, background, native-first collapse, fold, and widen", async () => {
  using screen = setupMocks();
  const environmentId = EnvironmentId.make("fold-env");
  const threadId = ThreadId.make("fold-thread");
  const threadRef = { environmentId, threadId };
  screen.setEnvironmentThreads(environmentId, {
    threads: [makeThreadShell({ id: threadId })],
  });
  const config = {
    environment: {
      environmentId,
      label: "Studio",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.1.0",
      capabilities: {
        threadTasksV1: true,
        threadToolsReadV1: true,
      },
    },
    auth: { policy: "desktop-managed-local" },
    cwd: "/repo",
    keybindingsConfigPath: "/repo/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    settings: DEFAULT_SERVER_SETTINGS,
  } as unknown as ServerConfig;
  let activeTaskStreams = 0;
  let openedTaskStreams = 0;
  let releasedTaskStreams = 0;
  const expectActiveTaskStreams = async (expectedActive: number) => {
    await act(async () => {
      await Promise.resolve();
    });
    expect(activeTaskStreams).toBe(expectedActive);
  };
  const subscribeThreadTasks = vi.fn(() =>
    Stream.unwrap(
      Effect.acquireRelease(
        Effect.sync(() => {
          openedTaskStreams += 1;
          activeTaskStreams += 1;
          return Stream.fromIterable(threadTasksFixtures.idle.frames).pipe(
            Stream.concat(Stream.never),
          );
        }),
        () =>
          Effect.sync(() => {
            activeTaskStreams -= 1;
            releasedTaskStreams += 1;
          }),
      ),
    ),
  );
  const socket = {
    initialConfig: Effect.succeed(config),
    subscribeServerConfig: vi.fn(() => Stream.never),
    client: {
      [ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks]: subscribeThreadTasks,
    },
  } as unknown as RpcSession;
  mocks.makeDirectSupervisor = () =>
    Effect.gen(function* () {
      return {
        target: { environmentId, label: "Studio" },
        session: yield* SubscriptionRef.make(Option.some(socket)),
      } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
    });
  screen.registry.set(getServerConfigAtom(environmentId), config);
  const fixturePort = makeFixturePort(threadToolsReadFixtures.ownerWarm);
  const onClose = vi.fn();

  const setAppState = (next: "active" | "background" | "inactive") => {
    mocks.appState = next;
    act(() => {
      for (const listener of Array.from(mocks.appStateListeners)) {
        listener(next);
      }
    });
  };

  const baseLayout = deriveLayout({ width: 1200, height: 800 });
  const basePanes = deriveWorkspacePaneLayout({
    layout: baseLayout,
    viewportWidth: 1200,
    primarySidebarPreferredVisible: true,
    auxiliaryPanePreferredVisible: true,
  });

  let sheetRoute: string | null = null;
  const renderWorkspace = (input: {
    readonly columnSupported: boolean;
    readonly auxiliaryPaneVisible: boolean;
    readonly collapsed: boolean;
    readonly awaitingCollapseHide: boolean;
    readonly routeFocused?: boolean;
  }) => {
    const routeFocused = input.routeFocused ?? true;
    sheetRoute = nextInspectorSheetRoute({
      currentRoute: sheetRoute,
      columnSupported: input.columnSupported,
    });
    const content: InspectorContent = {
      active: "agent",
      panes: [
        {
          key: "agent",
          render: () => (
            <AgentInspectorWhileVisible
              routeFocused={routeFocused}
              threadRef={threadRef}
              projectPath="/repo"
              compactDisabled={false}
              onSendCommand={async () => null}
              directToolsPort={fixturePort.port}
            />
          ),
        },
      ],
    };
    const sheetOpen = resolveInspectorSheetOpen({
      columnSupported: input.columnSupported,
      workspacePage: false,
      sheetRoute,
      inspectorActive: routeFocused,
      inspectorRouteKey: "Thread-1",
      content,
    });
    const column = resolveNativeColumnInspector({
      tabActive: true,
      tabVisited: true,
      columnSupported: input.columnSupported,
      visible: input.auxiliaryPaneVisible,
      collapsed: input.collapsed,
      sheetOpen,
      awaitingCollapseHide: input.awaitingCollapseHide,
      content,
      retainedContent: input.awaitingCollapseHide ? content : undefined,
    });
    const activeColumnPane = column.content?.panes.find(
      (pane) => pane.key === column.content?.active,
    );
    screen.render(
      <WorkspacePaneStateContext
        value={{
          panes: {
            ...basePanes,
            auxiliaryPaneVisible: input.auxiliaryPaneVisible,
          },
          fileInspector: {
            supported: input.columnSupported,
            width: input.columnSupported ? 380 : 0,
          },
          primarySidebarSearchQuery: "",
          sidebarToggleable: false,
          sidebarByOrientation: null,
        }}
      >
        <div>
          <InspectorColumnVisibleContext value={column.visible}>
            <div data-testid="native-column" data-visible={String(column.visible)}>
              {activeColumnPane?.render() ?? null}
            </div>
          </InspectorColumnVisibleContext>
          <WorkspaceInspectorSheet open={sheetOpen} onClose={onClose} content={content} />
        </div>
      </WorkspacePaneStateContext>,
    );
  };

  // 1. Open Agent in the wide side column and expand Tools: opens exactly 1 live Tasks stream + expanded Tools read.
  renderWorkspace({
    columnSupported: true,
    auxiliaryPaneVisible: true,
    collapsed: false,
    awaitingCollapseHide: false,
  });
  await expectActiveTaskStreams(1);
  expect(screen.container.querySelector('[data-testid="pane-sheet"]')).toBeNull();
  expect(openedTaskStreams).toBe(1);
  expect(activeTaskStreams).toBe(1);
  expect(releasedTaskStreams).toBe(0);
  expect(screen.container.querySelector("h1")?.textContent).toBe("Agent");
  const toolsButton = screen.container.querySelector(
    'button[aria-label="Tools"]',
  ) as HTMLButtonElement | null;
  expect(toolsButton).not.toBeNull();
  act(() => toolsButton!.click());
  expect(fixturePort.calls.at(-1)?.expanded).toBe(true);
  expect(screen.container.textContent).toContain("@scope/name:connector");

  // 2. App background or route blur through real AgentInspectorWhileVisible releases the Tasks stream
  //    and stops Tools reads immediately without blanking the Agent header/body.
  setAppState("background");
  await expectActiveTaskStreams(0);
  expect(releasedTaskStreams).toBe(1);
  expect(fixturePort.calls.at(-1)?.expanded).toBe(false);
  expect(screen.container.querySelector("h1")?.textContent).toBe("Agent");
  expect(screen.container.textContent).toContain("Session");

  setAppState("active");
  await expectActiveTaskStreams(1);
  expect(openedTaskStreams).toBe(2);
  expect(fixturePort.calls.at(-1)?.expanded).toBe(true);

  renderWorkspace({
    columnSupported: true,
    auxiliaryPaneVisible: true,
    collapsed: false,
    awaitingCollapseHide: false,
    routeFocused: false,
  });
  await expectActiveTaskStreams(0);
  expect(releasedTaskStreams).toBe(2);
  expect(fixturePort.calls.at(-1)?.expanded).toBe(false);
  expect(screen.container.querySelector("h1")?.textContent).toBe("Agent");

  // Restore active column before collapse.
  renderWorkspace({
    columnSupported: true,
    auxiliaryPaneVisible: true,
    collapsed: false,
    awaitingCollapseHide: false,
  });
  await expectActiveTaskStreams(1);
  expect(openedTaskStreams).toBe(3);
  expect(fixturePort.calls.at(-1)?.expanded).toBe(true);

  // 2b. Native-first collapse: onCollapse arrives before layout metrics drop columnSupported.
  //     Native column visibility flips false, releasing the Tasks stream and stopping Tools immediately while retaining Agent chrome.
  renderWorkspace({
    columnSupported: true,
    auxiliaryPaneVisible: true,
    collapsed: true,
    awaitingCollapseHide: true,
  });
  await expectActiveTaskStreams(0);
  expect(releasedTaskStreams).toBe(3);
  expect(screen.container.querySelector('[data-testid="pane-sheet"]')).toBeNull();
  expect(
    screen.container.querySelector('[data-testid="native-column"]')?.getAttribute("data-visible"),
  ).toBe("false");
  expect(fixturePort.calls.at(-1)?.expanded).toBe(false);
  expect(screen.container.querySelector("h1")?.textContent).toBe("Agent");

  // 3. Fold metrics arrive while hide is still settling: no PaneSheet opens, stream stays released, Agent chrome stays mounted.
  renderWorkspace({
    columnSupported: false,
    auxiliaryPaneVisible: false,
    collapsed: true,
    awaitingCollapseHide: true,
  });
  expect(screen.container.querySelector('[data-testid="pane-sheet"]')).toBeNull();
  expect(
    screen.container.querySelector('[data-testid="native-column"]')?.getAttribute("data-visible"),
  ).toBe("false");
  expect(activeTaskStreams).toBe(0);
  expect(fixturePort.calls.at(-1)?.expanded).toBe(false);
  expect(screen.container.querySelector("h1")?.textContent).toBe("Agent");

  // Native onInspectorHide completes: column unmounts cleanly, no sheet at all, stream remains released.
  renderWorkspace({
    columnSupported: false,
    auxiliaryPaneVisible: false,
    collapsed: true,
    awaitingCollapseHide: false,
  });
  expect(screen.container.querySelector('[data-testid="pane-sheet"]')).toBeNull();
  expect(screen.container.querySelector('[data-testid="native-column"]')?.textContent).toBe("");
  expect(activeTaskStreams).toBe(0);

  // 4. Reverse direction & re-fold: open Agent while folded -> widen to column -> fold back.
  sheetRoute = "Thread-1";
  renderWorkspace({
    columnSupported: false,
    auxiliaryPaneVisible: false,
    collapsed: true,
    awaitingCollapseHide: false,
  });
  await expectActiveTaskStreams(1);
  expect(
    screen.container.querySelector('[data-testid="pane-sheet"]')?.getAttribute("data-open"),
  ).toBe("true");
  expect(screen.container.querySelector("h1")?.textContent).toBe("Agent");
  expect(activeTaskStreams).toBe(1);

  // Widen to column: sheet stops reads and dismisses, column takes over without opening a duplicate stream.
  renderWorkspace({
    columnSupported: true,
    auxiliaryPaneVisible: true,
    collapsed: false,
    awaitingCollapseHide: false,
  });
  await expectActiveTaskStreams(1);
  expect(
    screen.container.querySelector('[data-testid="pane-sheet"]')?.getAttribute("data-open"),
  ).toBe("false");
  expect(activeTaskStreams).toBe(1);
  act(() => mocks.lastPaneSheetProps!.onDismiss!());
  expect(screen.container.querySelector('[data-testid="pane-sheet"]')).toBeNull();
  expect(activeTaskStreams).toBe(1);

  // Fold back again: stale sheetRoute was cleared on widen, so NO sheet opens and the stream releases cleanly.
  renderWorkspace({
    columnSupported: false,
    auxiliaryPaneVisible: false,
    collapsed: true,
    awaitingCollapseHide: false,
  });
  await expectActiveTaskStreams(0);
  expect(screen.container.querySelector('[data-testid="pane-sheet"]')).toBeNull();
  expect(activeTaskStreams).toBe(0);
  expect(releasedTaskStreams).toBe(openedTaskStreams);
});
