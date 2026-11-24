import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentId,
  NodeId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type PeerDelegatedStopReceiptV1,
  type PeerDelegatedStopRequestV1,
  type PeerThreadChildStatusV1,
  type ThreadTaskRowSelectionV1,
} from "@t3tools/contracts";
import type { ProviderAdapterV2ExactWorkHandle } from "@t3tools/provider-core/server/ProviderAdapter";
import type { ThreadTaskCandidate, ThreadTaskIssueTarget } from "../ThreadTaskStopService.ts";
import type { ThreadTaskActiveWork, ThreadTasksAuthority } from "../ThreadTasksService.ts";

const owner = {
  environmentId: EnvironmentId.make("fixture-owner"),
  threadId: ThreadId.make("fixture-thread"),
};
const authority = {
  audience: "ordinary",
  sessionId: AuthSessionId.make("fixture-session"),
  principal: "fixture-operator",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
} as const satisfies ThreadTasksAuthority;
const runId = RunId.make("fixture-initial-run");
const attemptId = RunAttemptId.make("fixture-initial-attempt");
const rowKey = "1".repeat(64);
const generation = "2".repeat(64);
const requestId = "fa4677a6-8aff-43d1-bc09-5b2a90123609";

const cancelStart = {
  kind: "row",
  action: "cancelStart",
  locator: { kind: "run", runId },
  expectedGeneration: generation,
} as const satisfies ThreadTaskRowSelectionV1;
const startCandidate = {
  kind: "row",
  owner,
  rowKey,
  selection: cancelStart,
  fence: { kind: "initialStart", runId, attemptId, effectId: "fixture-start-effect" },
} as const satisfies ThreadTaskCandidate;

const localRead = {
  owner,
  ownerAvailability: "complete",
  sources: [],
  rows: [
    { key: rowKey, kind: "run", status: "starting", control: cancelStart },
    {
      key: "3".repeat(64),
      kind: "background",
      work: "command",
      status: "running",
      title: "Earlier background command",
      control: { kind: "readOnly", reason: "provider_unsupported" },
    },
  ],
  candidates: [startCandidate],
  backgroundOwners: [
    {
      rowKey: "3".repeat(64),
      providerThreadId: ProviderThreadId.make("fixture-earlier-owner"),
      rosterTaskId: "fixture-earlier-job",
    },
  ],
} as const satisfies ThreadTaskActiveWork;

const handle = {
  action: "interruptTurn",
  threadId: owner.threadId,
  providerThreadId: ProviderThreadId.make("fixture-native-owner"),
  providerSessionId: ProviderSessionId.make("fixture-native-session"),
  providerInstanceId: ProviderInstanceId.make("fixture-codex"),
  runtimeIncarnation: "fixture-process",
  bindingIncarnation: "fixture-binding",
  registrationKey: "4".repeat(64),
  incarnation: "fixture-native-turn-incarnation",
  providerTurnId: ProviderTurnId.make("fixture-provider-turn"),
  runId,
  attemptId,
  nativeThreadId: "fixture-native-thread",
  nativeTurnId: "fixture-native-turn",
} as const satisfies ProviderAdapterV2ExactWorkHandle;

const issueTarget = {
  kind: "tasks",
  operationId: requestId,
  ordinal: 0,
  owner,
  authority,
  target: {
    disposition: "apply",
    candidate: {
      kind: "row",
      rowKey,
      owner,
      fence: { kind: "provider", handle },
      selection: { ...cancelStart, action: "interruptTurn" },
    },
  },
} as const satisfies ThreadTaskIssueTarget;

const childThreadId = ThreadId.make("fixture-peer-child");
const peerBinding = {
  version: 1,
  requestId,
  destinationEnvironmentId: EnvironmentId.make("fixture-peer"),
  parentEnvironmentId: owner.environmentId,
  parentThreadId: owner.threadId,
  taskId: NodeId.make("fixture-parent-task"),
  childThreadId,
  modeLimit: { runtimeMode: "approval-required", interactionMode: "plan" },
} as const;

const peerSelection = { kind: "initialStart", runId, expectedGeneration: generation } as const;
const peerExact = {
  ...peerBinding,
  kind: "exact",
  selection: peerSelection,
} as const satisfies PeerDelegatedStopRequestV1;
const peerComposer = {
  ...peerBinding,
  kind: "composer",
  selection: { kind: "capturedRun", runId },
} as const satisfies PeerDelegatedStopRequestV1;

const childStatuses = [
  {
    threadId: childThreadId,
    status: "active",
    activity: ["foreground"],
    actionTokens: [peerSelection],
  },
  { threadId: ThreadId.make("fixture-idle"), status: "idle" },
  { threadId: ThreadId.make("fixture-repaired"), status: "provenance_mismatch" },
  { threadId: ThreadId.make("fixture-missing"), status: "not_found" },
] as const satisfies ReadonlyArray<PeerThreadChildStatusV1>;

const peerReceipt = {
  version: 1,
  kind: "composer",
  requestId,
  revision: 2,
  outcome: { state: "outstanding", reason: "awaiting_provider", canSend: false, canSettle: true },
} as const satisfies PeerDelegatedStopReceiptV1;

export const serverThreadTasksFixtures = {
  localRead,
  issueTarget,
  peerExact,
  peerComposer,
  childStatuses,
  peerReceipt,
};
