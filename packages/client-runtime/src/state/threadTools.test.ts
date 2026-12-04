import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentAuthorizationError,
  EnvironmentId,
  EventId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  THREAD_TOOLS_READ_METHOD,
  ThreadId,
  ThreadToolsReadError,
  authScopeRequiredResponse,
  type AuthSessionState,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadStreamItem,
  type ServerConfig,
  type ThreadToolsReadInput,
  type ThreadToolsSnapshot,
  type ToolkitPolicySummary,
} from "@t3tools/contracts";
import { TEAM_HOST_PERMISSIONS } from "@t3tools/contracts/teamHostAccess";
import {
  threadToolsReadFixtures,
  threadToolsRevisionFixture,
  type ThreadToolsReadKey,
  type ThreadToolsReadState,
} from "@t3tools/client-runtime/state/thread-tools-fixtures";
import {
  INITIAL_TOOLKIT_POLICY_SUMMARY_TRACKER,
  advanceToolkitPolicySummaryTracker,
  createDirectThreadToolsAtoms,
  createEnvironmentThreadToolsAtoms,
  createThreadToolsAtoms,
  deriveThreadToolsAttachmentSignature,
  deriveThreadToolsSettingsSignature,
  formatThreadToolsTimestamp,
  resolveThreadToolsTarget,
  selectLinkedThreadToolsState,
  selectThreadToolkitPolicySummary,
  supportsThreadToolsRead,
  type ThreadToolsDirectContext,
} from "@t3tools/client-runtime/state/thread-tools";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import { EnvironmentRpcUnavailableError, requestThreadToolsRead } from "../rpc/client.ts";
import { RemoteEnvironmentAuthUndeclaredStatusError } from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import { presentThreadShell, type EnvironmentThreadShell, type ThreadStructure } from "./models.ts";
import {
  v2Now,
  v2Projection,
  v2ShellSnapshot,
  v2ThreadId,
  v2ThreadShell,
} from "./orchestrationV2TestFixtures.ts";
import { createEnvironmentShellAtoms } from "./shell.ts";
import * as ShellSnapshotLoader from "./shellSnapshotHttp.ts";
import { createEnvironmentThreadDetailAtoms } from "./threadDetail.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";
import { createEnvironmentThreadStateAtoms } from "./threads.ts";
import { environmentSessionGenerationAtom, provideSessionRpcPermissionGuard } from "./runtime.ts";

const ENV_A = EnvironmentId.make("tools-owner");
const ENV_B = EnvironmentId.make("tools-other-host");
const THREAD_ID = ThreadId.make("thread-tools-fixture");
const OTHER_THREAD_ID = ThreadId.make("thread-tools-other");

const ownerWarmSnapshot = threadToolsReadFixtures.ownerWarm.state.snapshot;
const restrictedSnapshot = threadToolsReadFixtures.scopedDirect.state.snapshot;
const stoppedSnapshot = threadToolsReadFixtures.stopped.state.snapshot;
const revisionTwoSnapshot = threadToolsRevisionFixture.current.snapshot;

const baseContext: ThreadToolsDirectContext = {
  capability: "supported",
  grant: "allowed",
  grantGeneration: 1,
  attachmentSignature: "attached:session-1:live:1000",
  attachmentGeneration: 4,
  summary: undefined,
  settingsSignature: "browser:1|deviceHub:0|agentDevice:0|links:0|issues:0|prs:0",
};

const makeRegistry = Effect.acquireRelease(
  Effect.sync(() => AtomRegistry.make()),
  (registry) => Effect.sync(() => registry.dispose()),
);

function awaitStatus<S extends ThreadToolsReadState["status"]>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<ThreadToolsReadState>,
  status: S,
) {
  return AtomRegistry.toStream(registry, atom).pipe(
    Stream.filter(
      (state): state is Extract<ThreadToolsReadState, { readonly status: S }> =>
        state.status === status,
    ),
    Stream.runHead,
  );
}

describe("threadTools state", () => {
  it.effect("fetches once on expand, coalesces across readers, and cancels on last close", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      const contextAtom = Atom.make(baseContext);
      const reply = yield* Deferred.make<ThreadToolsSnapshot>();
      const interrupted = yield* Deferred.make<void>();
      const calls: Array<{
        readonly environmentId: EnvironmentId;
        readonly threadId: ThreadId;
        readonly key: ThreadToolsReadKey;
      }> = [];
      const tools = createThreadToolsAtoms({
        contextAtom: () => contextAtom,
        read: ({ environmentId, input }, _registry, key) => {
          calls.push({ environmentId, threadId: input.threadId, key });
          return Deferred.await(reply).pipe(
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined).pipe(Effect.asVoid)),
          );
        },
      });

      const collapsed = tools.directAtom({
        environmentId: ENV_A,
        threadId: THREAD_ID,
        expanded: false,
      });
      expect(registry.get(collapsed)).toEqual({ status: "collapsed" });
      expect(calls).toHaveLength(0);

      const expandedA = tools.directAtom({
        environmentId: ENV_A,
        threadId: THREAD_ID,
        expanded: true,
      });
      const expandedB = tools.directAtom({
        environmentId: ENV_A,
        threadId: THREAD_ID,
        expanded: true,
      });
      expect(expandedA).toBe(expandedB);

      const unmountA = registry.mount(expandedA);
      expect(registry.get(expandedA)).toEqual({ status: "loading" });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual({
        environmentId: ENV_A,
        threadId: THREAD_ID,
        key: {
          environmentId: ENV_A,
          threadId: THREAD_ID,
          grantGeneration: 1,
          attachmentGeneration: 4,
          requestGeneration: 1,
        },
      });

      // Second reader for the same destination coalesces without a second RPC.
      const unmountB = registry.mount(expandedB);
      expect(calls).toHaveLength(1);

      // Closing one reader leaves the shared read active.
      unmountA();
      expect(yield* Deferred.isDone(interrupted)).toBe(false);

      // Closing the last reader cancels the in-flight read.
      unmountB();
      yield* Deferred.await(interrupted);

      // Reopening starts a fresh read rather than serving stale state.
      const secondReply = yield* Deferred.make<ThreadToolsSnapshot>();
      const nextCalls: Array<ThreadToolsReadKey> = [];
      const freshTools = createThreadToolsAtoms({
        contextAtom: () => contextAtom,
        read: (_target, _registry, key) => {
          nextCalls.push(key);
          return Deferred.await(secondReply);
        },
      });
      const reopened = freshTools.directAtom({
        environmentId: ENV_A,
        threadId: THREAD_ID,
        expanded: true,
      });
      yield* AtomRegistry.mount(registry, reopened);
      expect(nextCalls).toHaveLength(1);
      yield* Deferred.succeed(secondReply, ownerWarmSnapshot);
      expect(yield* awaitStatus(registry, reopened, "ready")).toEqual(
        Option.some({ status: "ready", snapshot: ownerWarmSnapshot }),
      );
    }),
  );

  it.effect("isolates destinations that share the same thread ID across environments", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      const contexts = new Map<EnvironmentId, Atom.Writable<ThreadToolsDirectContext>>([
        [ENV_A, Atom.make(baseContext)],
        [ENV_B, Atom.make(baseContext)],
      ]);
      const replyA = yield* Deferred.make<ThreadToolsSnapshot>();
      const replyB = yield* Deferred.make<ThreadToolsSnapshot>();
      const tools = createThreadToolsAtoms({
        contextAtom: (environmentId) => contexts.get(environmentId)!,
        read: ({ environmentId }) => Deferred.await(environmentId === ENV_A ? replyA : replyB),
      });

      const atomA = tools.directAtom({ environmentId: ENV_A, threadId: THREAD_ID, expanded: true });
      const atomB = tools.directAtom({ environmentId: ENV_B, threadId: THREAD_ID, expanded: true });
      expect(atomA).not.toBe(atomB);

      yield* AtomRegistry.mount(registry, atomA);
      yield* AtomRegistry.mount(registry, atomB);
      yield* Deferred.succeed(replyA, ownerWarmSnapshot);
      yield* Deferred.succeed(replyB, restrictedSnapshot);

      expect(yield* awaitStatus(registry, atomA, "ready")).toEqual(
        Option.some({ status: "ready", snapshot: ownerWarmSnapshot }),
      );
      expect(yield* awaitStatus(registry, atomB, "ready")).toEqual(
        Option.some({ status: "ready", snapshot: restrictedSnapshot }),
      );
    }),
  );

  it.effect("gates unsupported servers and missing read scope without issuing RPCs", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      const contextAtom = Atom.make<ThreadToolsDirectContext>({
        ...baseContext,
        capability: "unsupported",
      });
      const read = vi.fn(() => Effect.succeed(ownerWarmSnapshot));
      const tools = createThreadToolsAtoms({ contextAtom: () => contextAtom, read });
      const atom = tools.directAtom({ environmentId: ENV_A, threadId: THREAD_ID, expanded: true });

      yield* AtomRegistry.mount(registry, atom);
      expect(registry.get(atom)).toEqual({ status: "unsupported" });
      expect(read).not.toHaveBeenCalled();

      registry.set(contextAtom, {
        ...baseContext,
        capability: "supported",
        grant: "forbidden",
      });
      expect(registry.get(atom)).toEqual({ status: "forbidden" });
      expect(read).not.toHaveBeenCalled();

      // An upgraded capability + valid grant triggers the first read.
      registry.set(contextAtom, {
        ...baseContext,
        capability: "supported",
        grant: "allowed",
      });
      expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
        Option.some({ status: "ready", snapshot: ownerWarmSnapshot }),
      );
      expect(read).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect(
    "drops owner-only payload immediately on grant downgrade and ignores late owner replies",
    () =>
      Effect.gen(function* () {
        const registry = yield* makeRegistry;
        const contextAtom = Atom.make(baseContext);
        const replies: Array<Deferred.Deferred<ThreadToolsSnapshot>> = [];
        const tools = createThreadToolsAtoms({
          contextAtom: () => contextAtom,
          read: () => {
            const deferred = Deferred.makeUnsafe<ThreadToolsSnapshot>();
            replies.push(deferred);
            // Uninterruptible wait simulates a late transport callback arriving after a grant change.
            return Effect.uninterruptible(Deferred.await(deferred));
          },
        });
        const atom = tools.directAtom({
          environmentId: ENV_A,
          threadId: THREAD_ID,
          expanded: true,
        });
        yield* AtomRegistry.mount(registry, atom);
        expect(replies).toHaveLength(1);
        yield* Deferred.succeed(replies[0]!, ownerWarmSnapshot);
        expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
          Option.some({ status: "ready", snapshot: ownerWarmSnapshot }),
        );

        // Refresh starts request #2 under grantGeneration 1, keeping same-view previous snapshot.
        registry.refresh(atom);
        expect(registry.get(atom)).toEqual({ status: "loading", previous: ownerWarmSnapshot });
        expect(replies).toHaveLength(2);

        // Grant downgrades to a narrower authorized role (grantGeneration 1 -> 2):
        // owner-only previous payload MUST disappear immediately.
        registry.set(contextAtom, { ...baseContext, grantGeneration: 2 });
        expect(registry.get(atom)).toEqual({ status: "loading" });
        expect(replies).toHaveLength(3);

        // Late owner response from grantGeneration 1 settles after downgrade: MUST be dropped.
        yield* Deferred.succeed(replies[1]!, ownerWarmSnapshot);
        expect(registry.get(atom)).toEqual({ status: "loading" });

        // Narrower response under grantGeneration 2 settles and wins.
        yield* Deferred.succeed(replies[2]!, restrictedSnapshot);
        expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
          Option.some({ status: "ready", snapshot: restrictedSnapshot }),
        );

        // Revoking orchestration:read immediately drops the snapshot and transitions to forbidden.
        registry.set(contextAtom, {
          ...baseContext,
          grant: "forbidden",
          grantGeneration: 3,
        });
        expect(registry.get(atom)).toEqual({ status: "forbidden" });
      }),
  );

  it.effect("drops late responses from older request generations and older policy revisions", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      const contextAtom = Atom.make(baseContext);
      const replies: Array<Deferred.Deferred<ThreadToolsSnapshot>> = [];
      const tools = createThreadToolsAtoms({
        contextAtom: () => contextAtom,
        read: () => {
          const deferred = Deferred.makeUnsafe<ThreadToolsSnapshot>();
          replies.push(deferred);
          return Effect.uninterruptible(Deferred.await(deferred));
        },
      });
      const atom = tools.directAtom({
        environmentId: ENV_A,
        threadId: THREAD_ID,
        expanded: true,
      });
      yield* AtomRegistry.mount(registry, atom);
      expect(replies).toHaveLength(1);

      // Before request #1 returns, structural summary advances to revision 2.
      const summaryRev2: ToolkitPolicySummary = {
        version: 1,
        revision: 2,
        off: ["browser"],
        unknownOffCount: 1,
        restrictedWork: "active",
      };
      registry.set(contextAtom, { ...baseContext, summary: summaryRev2 });
      expect(replies).toHaveLength(2);

      // Request #2 resolves first with revision 2.
      yield* Deferred.succeed(replies[1]!, revisionTwoSnapshot);
      expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
        Option.some({ status: "ready", snapshot: revisionTwoSnapshot }),
      );

      // Late request #1 resolves with revision 0: MUST NOT undo revision 2.
      yield* Deferred.succeed(replies[0]!, ownerWarmSnapshot);
      expect(registry.get(atom)).toEqual({ status: "ready", snapshot: revisionTwoSnapshot });
    }),
  );

  it.effect(
    "invalidates on attach/detach (including same native ID), inherited-only revision bump, structural summary removal (even from empty), settings change, and E.1 receipt hook",
    () =>
      Effect.gen(function* () {
        const registry = yield* makeRegistry;
        const contextAtom = Atom.make(baseContext);
        const replies: Array<Deferred.Deferred<ThreadToolsSnapshot>> = [];
        const tools = createThreadToolsAtoms({
          contextAtom: () => contextAtom,
          read: () => {
            const deferred = Deferred.makeUnsafe<ThreadToolsSnapshot>();
            replies.push(deferred);
            return Deferred.await(deferred);
          },
        });
        const atom = tools.directAtom({
          environmentId: ENV_A,
          threadId: THREAD_ID,
          expanded: true,
        });
        yield* AtomRegistry.mount(registry, atom);
        expect(replies).toHaveLength(1);
        yield* Deferred.succeed(replies[0]!, ownerWarmSnapshot);
        expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
          Option.some({ status: "ready", snapshot: ownerWarmSnapshot }),
        );

        // 1. Detach invalidates and keeps previous sample visible while loading.
        const detachedCtx: ThreadToolsDirectContext = {
          ...baseContext,
          attachmentSignature: "detached",
          attachmentGeneration: 5,
        };
        registry.set(contextAtom, detachedCtx);
        expect(registry.get(atom)).toEqual({ status: "loading", previous: ownerWarmSnapshot });
        expect(replies).toHaveLength(2);
        yield* Deferred.succeed(replies[1]!, stoppedSnapshot);
        expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
          Option.some({ status: "ready", snapshot: stoppedSnapshot }),
        );

        // 2. Reattach with same native ID (new session incarnation) invalidates.
        const reattachedCtx: ThreadToolsDirectContext = {
          ...detachedCtx,
          attachmentSignature: "attached:session-2:live:2000",
          attachmentGeneration: 6,
        };
        registry.set(contextAtom, reattachedCtx);
        expect(replies).toHaveLength(3);
        const rev2Snap: ThreadToolsSnapshot = {
          ...revisionTwoSnapshot,
          attachmentGeneration: 6,
          policy: {
            revision: 2,
            off: [],
            unknownOffCount: 0,
            restrictedWork: "inactive",
            edit: "read_only",
          },
        };
        yield* Deferred.succeed(replies[2]!, rev2Snap);
        expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
          Option.some({ status: "ready", snapshot: rev2Snap }),
        );

        // 3. Structural summary catches up to the exact already-fetched revision 2 -> NO redundant fetch.
        const summaryRev2Empty: ToolkitPolicySummary = {
          version: 1,
          revision: 2,
          off: [],
          unknownOffCount: 0,
          restrictedWork: "inactive",
        };
        const withSummaryCtx: ThreadToolsDirectContext = {
          ...reattachedCtx,
          summary: summaryRev2Empty,
        };
        registry.set(contextAtom, withSummaryCtx);
        expect(replies).toHaveLength(3);

        // 4. Inherited-only revision change (same off=[], same restrictedWork="inactive", revision 2 -> 3) refetches.
        const rev3Ctx: ThreadToolsDirectContext = {
          ...withSummaryCtx,
          summary: { ...summaryRev2Empty, revision: 3 },
        };
        registry.set(contextAtom, rev3Ctx);
        expect(replies).toHaveLength(4);
        const rev3Snap: ThreadToolsSnapshot = {
          ...rev2Snap,
          policy: { ...rev2Snap.policy, revision: 3 },
        };
        yield* Deferred.succeed(replies[3]!, rev3Snap);
        expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
          Option.some({ status: "ready", snapshot: rev3Snap }),
        );

        // 5. Structural summary removal (present -> undefined) invalidates even though prior off was empty!
        const removedSummaryCtx: ThreadToolsDirectContext = {
          ...rev3Ctx,
          summary: undefined,
        };
        registry.set(contextAtom, removedSummaryCtx);
        expect(replies).toHaveLength(5);
        yield* Deferred.succeed(replies[4]!, { ...ownerWarmSnapshot, attachmentGeneration: 6 });
        expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
          Option.some({
            status: "ready",
            snapshot: { ...ownerWarmSnapshot, attachmentGeneration: 6 },
          }),
        );

        // 6. Feature/Settings eligibility change invalidates.
        const settingsChangedCtx: ThreadToolsDirectContext = {
          ...removedSummaryCtx,
          settingsSignature: "browser:0|deviceHub:1|agentDevice:1|links:1|issues:1|prs:1",
        };
        registry.set(contextAtom, settingsChangedCtx);
        expect(replies).toHaveLength(6);
        yield* Deferred.succeed(replies[5]!, { ...ownerWarmSnapshot, attachmentGeneration: 6 });
        expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
          Option.some({
            status: "ready",
            snapshot: { ...ownerWarmSnapshot, attachmentGeneration: 6 },
          }),
        );

        // 7. E.1 Set/Reset receipt hook invalidates.
        registry.set(contextAtom, { ...settingsChangedCtx, policyReceiptGeneration: 1 });
        expect(replies).toHaveLength(7);
        yield* Deferred.succeed(replies[6]!, { ...ownerWarmSnapshot, attachmentGeneration: 6 });
        expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
          Option.some({
            status: "ready",
            snapshot: { ...ownerWarmSnapshot, attachmentGeneration: 6 },
          }),
        );
      }),
  );

  it.effect(
    "reconciles once when server returns older revision than committed summary, then marks stale without looping",
    () =>
      Effect.gen(function* () {
        const registry = yield* makeRegistry;
        const summaryRev2: ToolkitPolicySummary = {
          version: 1,
          revision: 2,
          off: ["browser"],
          unknownOffCount: 0,
          restrictedWork: "active",
        };
        const contextAtom = Atom.make<ThreadToolsDirectContext>({
          ...baseContext,
          summary: summaryRev2,
        });
        const replies: Array<Deferred.Deferred<ThreadToolsSnapshot>> = [];
        const tools = createThreadToolsAtoms({
          contextAtom: () => contextAtom,
          read: () => {
            const deferred = Deferred.makeUnsafe<ThreadToolsSnapshot>();
            replies.push(deferred);
            return Deferred.await(deferred);
          },
        });
        const atom = tools.directAtom({
          environmentId: ENV_A,
          threadId: THREAD_ID,
          expanded: true,
        });
        yield* AtomRegistry.mount(registry, atom);
        expect(replies).toHaveLength(1);

        // First response returns stale revision 0 while committed summary is at revision 2 -> triggers 1 reconciliation fetch.
        yield* Deferred.succeed(replies[0]!, ownerWarmSnapshot);
        expect(replies).toHaveLength(2);

        // Reconciled response still returns stale revision 0 -> marks stale rather than looping infinitely.
        yield* Deferred.succeed(replies[1]!, ownerWarmSnapshot);
        expect(yield* awaitStatus(registry, atom, "stale")).toEqual(
          Option.some({ status: "stale", snapshot: ownerWarmSnapshot }),
        );
        expect(replies).toHaveLength(2);

        // Advance from ready revision 2 -> committed revision 3, then return two revision 0 replies:
        // must settle to stale retaining revision 2 (never stuck in loading with Refresh disabled).
        const readyContextAtom = Atom.make<ThreadToolsDirectContext>({
          ...baseContext,
          summary: summaryRev2,
        });
        const readyReplies: Array<Deferred.Deferred<ThreadToolsSnapshot>> = [];
        const readyTools = createThreadToolsAtoms({
          contextAtom: () => readyContextAtom,
          read: () => {
            const deferred = Deferred.makeUnsafe<ThreadToolsSnapshot>();
            readyReplies.push(deferred);
            return Deferred.await(deferred);
          },
        });
        const readyAtom = readyTools.directAtom({
          environmentId: ENV_B,
          threadId: THREAD_ID,
          expanded: true,
        });
        yield* AtomRegistry.mount(registry, readyAtom);
        expect(readyReplies).toHaveLength(1);
        yield* Deferred.succeed(readyReplies[0]!, revisionTwoSnapshot);
        expect(yield* awaitStatus(registry, readyAtom, "ready")).toEqual(
          Option.some({ status: "ready", snapshot: revisionTwoSnapshot }),
        );

        registry.set(readyContextAtom, {
          ...baseContext,
          summary: { ...summaryRev2, revision: 3 },
        });
        expect(readyReplies).toHaveLength(2);
        yield* Deferred.succeed(readyReplies[1]!, ownerWarmSnapshot);
        expect(readyReplies).toHaveLength(3);
        yield* Deferred.succeed(readyReplies[2]!, ownerWarmSnapshot);
        expect(registry.get(readyAtom)).toEqual({
          status: "stale",
          snapshot: revisionTwoSnapshot,
        });

        // Manual refresh remains usable after settling to stale and can recover to revision 3.
        const revThreeSnapshot: ThreadToolsSnapshot = {
          ...revisionTwoSnapshot,
          policy: { ...revisionTwoSnapshot.policy, revision: 3 },
        };
        registry.refresh(readyAtom);
        expect(readyReplies).toHaveLength(4);
        yield* Deferred.succeed(readyReplies[3]!, revThreeSnapshot);
        expect(yield* awaitStatus(registry, readyAtom, "ready")).toEqual(
          Option.some({ status: "ready", snapshot: revThreeSnapshot }),
        );
      }),
  );

  it.effect("maps read errors, authorization errors, and mismatched threadId replies safely", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      const contextAtom = Atom.make(baseContext);
      let mode: "timeout" | "auth" | "wrong-thread" | "ok" = "timeout";
      const tools = createThreadToolsAtoms({
        contextAtom: () => contextAtom,
        read: (): Effect.Effect<
          ThreadToolsSnapshot,
          ThreadToolsReadError | EnvironmentAuthorizationError
        > => {
          switch (mode) {
            case "timeout":
              return Effect.fail(
                new ThreadToolsReadError({ threadId: THREAD_ID, reason: "timeout" }),
              );
            case "auth":
              return Effect.fail(
                new EnvironmentAuthorizationError({
                  ...authScopeRequiredResponse(AuthOrchestrationReadScope),
                  message: "Requires orchestration:read.",
                }),
              );
            case "wrong-thread":
              return Effect.succeed({ ...ownerWarmSnapshot, threadId: OTHER_THREAD_ID });
            case "ok":
              return Effect.succeed(ownerWarmSnapshot);
          }
        },
      });
      const atom = tools.directAtom({ environmentId: ENV_A, threadId: THREAD_ID, expanded: true });
      yield* AtomRegistry.mount(registry, atom);
      expect(yield* awaitStatus(registry, atom, "error")).toEqual(
        Option.some({ status: "error", reason: "timeout" }),
      );

      mode = "ok";
      registry.refresh(atom);
      expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
        Option.some({ status: "ready", snapshot: ownerWarmSnapshot }),
      );

      // A mismatched threadId fails safely without replacing the previous snapshot with another thread's data.
      mode = "wrong-thread";
      registry.refresh(atom);
      expect(yield* awaitStatus(registry, atom, "error")).toEqual(
        Option.some({ status: "error", reason: "unavailable", previous: ownerWarmSnapshot }),
      );

      // Authorization failure immediately drops any prior owner snapshot.
      mode = "auth";
      registry.refresh(atom);
      expect(yield* awaitStatus(registry, atom, "forbidden")).toEqual(
        Option.some({ status: "forbidden" }),
      );
    }),
  );

  it("never triggers RPC for linked views even when expanded and keeps absent summary unknown", () => {
    const linkedFixture = threadToolsReadFixtures.linked;
    const olderPeerFixture = threadToolsReadFixtures.olderPeer;
    expect(
      selectLinkedThreadToolsState({
        expanded: false,
        summary: linkedFixture.state.summary,
      }),
    ).toEqual({ status: "collapsed" });
    expect(
      selectLinkedThreadToolsState({
        expanded: true,
        summary: linkedFixture.state.summary,
      }),
    ).toEqual(linkedFixture.state);
    expect(olderPeerFixture.state).toEqual({ status: "linked" });
    expect(
      selectLinkedThreadToolsState({
        expanded: true,
        summary: undefined,
      }),
    ).toEqual({ status: "linked" });
  });

  it("tracks attach/detach/reattach with same native ID without churning on turn status ticks", () => {
    const providerThreadId = ProviderThreadId.make("pt-1");
    const sessionId1 = ProviderSessionId.make("ps-1");
    const sessionId2 = ProviderSessionId.make("ps-2");
    const t1 = DateTime.makeUnsafe("2026-11-24T10:00:00.000Z");
    const t2 = DateTime.makeUnsafe("2026-11-24T10:05:00.000Z");

    const makeProjection = (
      sessionStatus: "starting" | "ready" | "running" | "waiting" | "stopped" | "error" | null,
      sessionId = sessionId1,
      createdAt = t1,
    ) => ({
      thread: {
        activeProviderThreadId: providerThreadId,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      },
      providerThreads: [
        {
          id: providerThreadId,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          providerSessionId: sessionStatus === null ? null : sessionId,
          nativeThreadRef: {
            provider: ProviderDriverKind.make("claudeAgent"),
            nativeId: "same-native-id",
          },
        },
      ],
      providerSessions:
        sessionStatus === null
          ? []
          : [
              {
                id: sessionId,
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                status: sessionStatus,
                createdAt,
              },
            ],
    });

    const readySig = deriveThreadToolsAttachmentSignature(makeProjection("ready"), null);
    const runningSig = deriveThreadToolsAttachmentSignature(makeProjection("running"), null);
    const waitingSig = deriveThreadToolsAttachmentSignature(makeProjection("waiting"), null);
    expect(runningSig).toBe(readySig);
    expect(waitingSig).toBe(readySig);

    const detachedSig = deriveThreadToolsAttachmentSignature(makeProjection(null), null);
    expect(detachedSig).not.toBe(readySig);

    // Same nativeId, new ProviderSessionId -> distinct signature.
    const reattachedNewSessionSig = deriveThreadToolsAttachmentSignature(
      makeProjection("ready", sessionId2, t2),
      null,
    );
    expect(reattachedNewSessionSig).not.toBe(readySig);
    expect(reattachedNewSessionSig).not.toBe(detachedSig);

    // Same nativeId AND same ProviderSessionId, new createdAt -> distinct signature.
    const reattachedNewTimeSig = deriveThreadToolsAttachmentSignature(
      makeProjection("ready", sessionId1, t2),
      null,
    );
    expect(reattachedNewTimeSig).not.toBe(readySig);

    // Ordinary provider-thread status/updatedAt ticks with unchanged attachment -> identical signature.
    const baseProjection = makeProjection("ready");
    const turnStartProjection = {
      ...baseProjection,
      providerThreads: [
        {
          ...baseProjection.providerThreads[0]!,
          status: "active" as const,
          updatedAt: t2,
        },
      ],
    };
    expect(deriveThreadToolsAttachmentSignature(turnStartProjection, null)).toBe(readySig);
  });

  it("checks read capability independently of grants and derives settings signature with project overrides", () => {
    expect(supportsThreadToolsRead(threadToolsReadFixtures.ownerWarm.capabilities)).toBe(true);
    expect(supportsThreadToolsRead(threadToolsReadFixtures.unsupported.capabilities)).toBe(false);
    expect(supportsThreadToolsRead({ threadToolsReadVersion: 2 as never })).toBe(false);
    expect(supportsThreadToolsRead(null)).toBe(false);
    expect(threadToolsReadFixtures.withoutReadScope.capabilities).toEqual({
      threadToolsReadVersion: 1,
    });
    expect(threadToolsReadFixtures.withoutReadScope.permissions).toEqual([
      AuthDiagnosticsReadScope,
    ]);
    expect(threadToolsReadFixtures.ownerWarm.permissions).toEqual(AuthStandardClientScopes);

    const projectId = ProjectId.make("proj-1");
    const baseSig = deriveThreadToolsSettingsSignature(
      {
        capabilities: { issues: false, pullRequests: true },
        settings: DEFAULT_SERVER_SETTINGS,
      },
      projectId,
    );
    const overrideSig = deriveThreadToolsSettingsSignature(
      {
        capabilities: { issues: false, pullRequests: true },
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          projectSettingsOverrides: {
            [projectId]: { enableAgentBrowserAccess: false },
          },
        },
      },
      projectId,
    );
    expect(overrideSig).not.toBe(baseSig);

    const linkedSummary = threadToolsReadFixtures.linked.state.summary;
    expect(selectThreadToolkitPolicySummary({ toolkitPolicySummary: linkedSummary })).toEqual(
      linkedSummary,
    );
    expect(selectThreadToolkitPolicySummary({})).toBeUndefined();
  });

  it.effect(
    "wires createEnvironmentThreadToolsAtoms to B's RPC method, Team Host permissions, and E.1 receipt invalidation",
    () =>
      Effect.gen(function* () {
        const registry = yield* makeRegistry;
        const wirePayloads: Array<ThreadToolsReadInput> = [];
        let responseSnapshot: ThreadToolsSnapshot = ownerWarmSnapshot;
        const fakeSession = {
          client: {
            [THREAD_TOOLS_READ_METHOD]: (input: ThreadToolsReadInput) => {
              wirePayloads.push(input);
              return Effect.succeed(responseSnapshot);
            },
          },
        } as unknown as RpcSession;

        const stateRef = yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected",
        });
        const sessionRef = yield* SubscriptionRef.make<Option.Option<RpcSession>>(
          Option.some(fakeSession),
        );
        const teamHostTarget = {
          _tag: "TeamHostConnectionTarget" as const,
          environmentId: ENV_A,
          label: "Team Host",
          origin: "https://team.example.test",
          probe: Effect.succeed("answered" as const),
          prepare: Effect.die("unused"),
          deny: () => Effect.void,
        };
        const makeTeamPrepared = (
          permissions: ReadonlyArray<(typeof AuthStandardClientScopes)[number]>,
        ): PreparedConnection => ({
          environmentId: ENV_A,
          label: "Team Host",
          httpBaseUrl: "https://team.example.test",
          socketUrl: "wss://team.example.test/ws",
          target: teamHostTarget,
          httpAuthorization: {
            _tag: "TeamHost",
            permissions,
            expiresAtEpochMs: 2_000_000_000_000,
            valid: Effect.void,
            ended: Effect.never,
            release: Effect.void,
            deny: () => Effect.void,
            request: () => Effect.die("unused"),
          },
        });
        const preparedRef = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
          Option.some(makeTeamPrepared(TEAM_HOST_PERMISSIONS.viewer)),
        );
        const supervisor = {
          target: teamHostTarget,
          state: stateRef,
          session: sessionRef,
          prepared: preparedRef,
        } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
        const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
          _id,
          stream,
        ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const environmentRegistry = {
          run,
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        );

        const serverConfigAtom = Atom.make<ServerConfig | null>({
          environment: {
            environmentId: ENV_A,
            label: "Team Host",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "1.0.0",
            capabilities: {
              repositoryIdentity: true,
              threadToolsReadVersion: 1,
            } as unknown as ServerConfig["environment"]["capabilities"],
          },
          settings: DEFAULT_SERVER_SETTINGS,
        } as unknown as ServerConfig);
        const sessionStateAtom = Atom.make(AsyncResult.initial<AuthSessionState>());
        const tools = createEnvironmentThreadToolsAtoms(runtime, {
          serverConfigAtom: () => serverConfigAtom,
          sessionStateAtom: () => sessionStateAtom,
          threadStructureAtom: () => Atom.make(null),
          threadShellAtom: () => Atom.make(null),
        });

        const atom = tools.directAtom({
          environmentId: ENV_A,
          threadId: THREAD_ID,
          expanded: true,
        });
        yield* AtomRegistry.mount(registry, atom);
        expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
          Option.some({ status: "ready", snapshot: ownerWarmSnapshot }),
        );
        // Wire request carries ONLY { threadId }.
        expect(wirePayloads).toEqual([{ threadId: THREAD_ID }]);

        // E.1 receipt invalidation refetches.
        responseSnapshot = restrictedSnapshot;
        tools.invalidateThread(registry, { environmentId: ENV_A, threadId: THREAD_ID });
        expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
          Option.some({ status: "ready", snapshot: restrictedSnapshot }),
        );
        expect(wirePayloads).toHaveLength(2);

        // Team Host permission revocation immediately drops snapshot and becomes forbidden.
        yield* SubscriptionRef.set(preparedRef, Option.some(makeTeamPrepared([])));
        expect(yield* awaitStatus(registry, atom, "forbidden")).toEqual(
          Option.some({ status: "forbidden" }),
        );
      }),
  );

  it.effect(
    "authorizes direct full-scope and read-only sessions through RpcPermissionGuard while rejecting raw unguarded, denied, and legacy reads",
    () =>
      Effect.gen(function* () {
        const registry = yield* makeRegistry;
        const makeDirectSupervisor = (
          response: ThreadToolsSnapshot,
          wireCalls: Array<ThreadToolsReadInput>,
        ) =>
          Effect.gen(function* () {
            const fakeSession = {
              client: {
                [THREAD_TOOLS_READ_METHOD]: (input: ThreadToolsReadInput) => {
                  wireCalls.push(input);
                  return Effect.succeed(response);
                },
              },
            } as unknown as RpcSession;
            const target = {
              _tag: "BearerConnectionTarget" as const,
              environmentId: ENV_A,
              label: "Direct Host",
              origin: "https://direct.example.test",
            };
            const stateRef = yield* SubscriptionRef.make<SupervisorConnectionState>({
              ...AVAILABLE_CONNECTION_STATE,
              phase: "connected",
            });
            const sessionRef = yield* SubscriptionRef.make<Option.Option<RpcSession>>(
              Option.some(fakeSession),
            );
            const preparedRef = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
              Option.none(),
            );
            return {
              target,
              state: stateRef,
              session: sessionRef,
              prepared: preparedRef,
            } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
          });

        const makeDirectRuntime = (
          supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"],
        ) => {
          const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
            Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
          const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
            _id,
            stream,
          ) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
          return Atom.runtime(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
              run,
              followStream,
            } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
          );
        };

        const supportedConfig = {
          environment: {
            environmentId: ENV_A,
            label: "Direct Host",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "1.0.0",
            capabilities: {
              repositoryIdentity: true,
              threadToolsReadVersion: 1,
            } as unknown as ServerConfig["environment"]["capabilities"],
          },
          settings: DEFAULT_SERVER_SETTINGS,
        } as unknown as ServerConfig;
        const legacyConfig = {
          ...supportedConfig,
          environment: { ...supportedConfig.environment, capabilities: {} },
        } as unknown as ServerConfig;

        // 1. Raw unguarded direct call fails closed with EnvironmentAuthorizationError and zero wire calls.
        const rawCalls: Array<ThreadToolsReadInput> = [];
        const rawSupervisor = yield* makeDirectSupervisor(ownerWarmSnapshot, rawCalls);
        const rawExit = yield* Effect.exit(
          requestThreadToolsRead({ threadId: THREAD_ID }).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, rawSupervisor),
          ),
        );
        expect(rawExit._tag).toBe("Failure");
        expect(rawCalls).toHaveLength(0);

        const makeDirectSession = (permissions: ReadonlyArray<string>) =>
          AsyncResult.success({
            authenticated: true,
            sessionMethod: "bearer",
            permissions,
          } as unknown as AuthSessionState);

        // 2. Full-scope direct session authorizes via RpcPermissionGuard and issues 1 wire request.
        const ownerCalls: Array<ThreadToolsReadInput> = [];
        const ownerSupervisor = yield* makeDirectSupervisor(ownerWarmSnapshot, ownerCalls);
        const ownerTools = createEnvironmentThreadToolsAtoms(makeDirectRuntime(ownerSupervisor), {
          serverConfigAtom: () => Atom.make<ServerConfig | null>(supportedConfig),
          sessionStateAtom: () => Atom.make(makeDirectSession(AuthStandardClientScopes)),
          threadStructureAtom: () => Atom.make(null),
          threadShellAtom: () => Atom.make(null),
        });
        const ownerAtom = ownerTools.directAtom({
          environmentId: ENV_A,
          threadId: THREAD_ID,
          expanded: true,
        });
        const unmountOwner = registry.mount(ownerAtom);
        expect(yield* awaitStatus(registry, ownerAtom, "ready")).toEqual(
          Option.some({ status: "ready", snapshot: ownerWarmSnapshot }),
        );
        expect(ownerCalls).toEqual([{ threadId: THREAD_ID }]);
        unmountOwner();

        // 3. Read-only scoped direct grant authorizes and issues 1 wire request.
        const scopedCalls: Array<ThreadToolsReadInput> = [];
        const scopedSupervisor = yield* makeDirectSupervisor(restrictedSnapshot, scopedCalls);
        const scopedTools = createEnvironmentThreadToolsAtoms(makeDirectRuntime(scopedSupervisor), {
          serverConfigAtom: () => Atom.make<ServerConfig | null>(supportedConfig),
          sessionStateAtom: () => Atom.make(makeDirectSession([AuthOrchestrationReadScope])),
          threadStructureAtom: () => Atom.make(null),
          threadShellAtom: () => Atom.make(null),
        });
        const scopedAtom = scopedTools.directAtom({
          environmentId: ENV_A,
          threadId: THREAD_ID,
          expanded: true,
        });
        const unmountScoped = registry.mount(scopedAtom);
        expect(yield* awaitStatus(registry, scopedAtom, "ready")).toEqual(
          Option.some({ status: "ready", snapshot: restrictedSnapshot }),
        );
        expect(scopedCalls).toEqual([{ threadId: THREAD_ID }]);
        unmountScoped();

        // 4. Missing orchestration:read scope stays forbidden with 0 wire calls.
        const deniedCalls: Array<ThreadToolsReadInput> = [];
        const deniedSupervisor = yield* makeDirectSupervisor(ownerWarmSnapshot, deniedCalls);
        const deniedTools = createEnvironmentThreadToolsAtoms(makeDirectRuntime(deniedSupervisor), {
          serverConfigAtom: () => Atom.make<ServerConfig | null>(supportedConfig),
          sessionStateAtom: () => Atom.make(makeDirectSession([AuthDiagnosticsReadScope])),
          threadStructureAtom: () => Atom.make(null),
          threadShellAtom: () => Atom.make(null),
        });
        const deniedAtom = deniedTools.directAtom({
          environmentId: ENV_A,
          threadId: THREAD_ID,
          expanded: true,
        });
        const unmountDenied = registry.mount(deniedAtom);
        expect(registry.get(deniedAtom)).toEqual({ status: "forbidden" });
        expect(deniedCalls).toHaveLength(0);
        unmountDenied();

        // 5. Legacy server without threadToolsReadVersion stays unsupported with 0 wire calls.
        const legacyCalls: Array<ThreadToolsReadInput> = [];
        const legacySupervisor = yield* makeDirectSupervisor(ownerWarmSnapshot, legacyCalls);
        const legacyTools = createEnvironmentThreadToolsAtoms(makeDirectRuntime(legacySupervisor), {
          serverConfigAtom: () => Atom.make<ServerConfig | null>(legacyConfig),
          sessionStateAtom: () => Atom.make(makeDirectSession(AuthStandardClientScopes)),
          threadStructureAtom: () => Atom.make(null),
          threadShellAtom: () => Atom.make(null),
        });
        const legacyAtom = legacyTools.directAtom({
          environmentId: ENV_A,
          threadId: THREAD_ID,
          expanded: true,
        });
        const unmountLegacy = registry.mount(legacyAtom);
        expect(registry.get(legacyAtom)).toEqual({ status: "unsupported" });
        expect(legacyCalls).toHaveLength(0);
        unmountLegacy();
      }),
  );

  it.effect(
    "invalidates immediately when either detail or shell removes a committed summary (including empty summaries) while keeping shell-only fallback",
    () =>
      Effect.gen(function* () {
        const registry = yield* makeRegistry;
        const supportedConfig = {
          environment: { capabilities: { threadToolsReadVersion: 1 } },
          settings: DEFAULT_SERVER_SETTINGS,
        } as unknown as ServerConfig;
        const allowedSession = AsyncResult.success({
          authenticated: true,
          sessionMethod: "bearer",
          permissions: AuthStandardClientScopes,
        } as unknown as AuthSessionState);
        const makeEmptyRuntime = () =>
          Atom.runtime(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
              run: () => Effect.die("unexpected run"),
              followStream: () => Stream.empty,
            } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
          );

        const committedSummary: ToolkitPolicySummary = {
          version: 1,
          revision: 2,
          off: ["browser"],
          unknownOffCount: 0,
          restrictedWork: "inactive",
        };
        const emptySummary: ToolkitPolicySummary = {
          version: 1,
          revision: 2,
          off: [],
          unknownOffCount: 0,
          restrictedWork: "inactive",
        };
        const makeDetail = (summary?: ToolkitPolicySummary) =>
          ({
            thread: {
              id: THREAD_ID,
              projectId: ProjectId.make("proj-1"),
              activeProviderThreadId: null,
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              ...(summary === undefined ? {} : { toolkitPolicySummary: summary }),
            },
            providerThreads: [],
            providerSessions: [],
          }) as unknown as ThreadStructure;
        const makeShell = (summary?: ToolkitPolicySummary) =>
          ({
            id: THREAD_ID,
            projectId: ProjectId.make("proj-1"),
            activeProviderThreadId: null,
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            source: {
              id: THREAD_ID,
              ...(summary === undefined ? {} : { toolkitPolicySummary: summary }),
            },
          }) as unknown as EnvironmentThreadShell;

        // 1. Detail removes summary first while shell still carries old summary -> refetches immediately.
        {
          const detailAtom = Atom.make<ThreadStructure | null>(makeDetail(committedSummary));
          const shellAtom = Atom.make<EnvironmentThreadShell | null>(makeShell(committedSummary));
          let calls = 0;
          let response: ThreadToolsSnapshot = revisionTwoSnapshot;
          const tools = createEnvironmentThreadToolsAtoms(makeEmptyRuntime(), {
            serverConfigAtom: () => Atom.make<ServerConfig | null>(supportedConfig),
            sessionStateAtom: () => Atom.make(allowedSession),
            threadStructureAtom: () => detailAtom,
            threadShellAtom: () => shellAtom,
            read: () => {
              calls += 1;
              return Effect.succeed(response);
            },
          });
          const atom = tools.directAtom({
            environmentId: ENV_A,
            threadId: THREAD_ID,
            expanded: true,
          });
          const unmount = registry.mount(atom);
          expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
            Option.some({ status: "ready", snapshot: revisionTwoSnapshot }),
          );
          expect(calls).toBe(1);

          response = ownerWarmSnapshot;
          registry.set(detailAtom, makeDetail(undefined));
          expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
            Option.some({ status: "ready", snapshot: ownerWarmSnapshot }),
          );
          expect(calls).toBe(2);

          // Lagging shell catches up to undefined -> no redundant fetch.
          registry.set(shellAtom, makeShell(undefined));
          expect(registry.get(atom)).toEqual({ status: "ready", snapshot: ownerWarmSnapshot });
          expect(calls).toBe(2);
          unmount();
        }

        // 2. Shell removes summary first while detail still carries old summary -> refetches immediately.
        {
          const detailAtom = Atom.make<ThreadStructure | null>(makeDetail(committedSummary));
          const shellAtom = Atom.make<EnvironmentThreadShell | null>(makeShell(committedSummary));
          let calls = 0;
          let response: ThreadToolsSnapshot = revisionTwoSnapshot;
          const tools = createEnvironmentThreadToolsAtoms(makeEmptyRuntime(), {
            serverConfigAtom: () => Atom.make<ServerConfig | null>(supportedConfig),
            sessionStateAtom: () => Atom.make(allowedSession),
            threadStructureAtom: () => detailAtom,
            threadShellAtom: () => shellAtom,
            read: () => {
              calls += 1;
              return Effect.succeed(response);
            },
          });
          const atom = tools.directAtom({
            environmentId: ENV_A,
            threadId: THREAD_ID,
            expanded: true,
          });
          const unmount = registry.mount(atom);
          expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
            Option.some({ status: "ready", snapshot: revisionTwoSnapshot }),
          );
          expect(calls).toBe(1);

          response = ownerWarmSnapshot;
          registry.set(shellAtom, makeShell(undefined));
          expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
            Option.some({ status: "ready", snapshot: ownerWarmSnapshot }),
          );
          expect(calls).toBe(2);

          // Lagging detail catches up to undefined -> no redundant fetch.
          registry.set(detailAtom, makeDetail(undefined));
          expect(registry.get(atom)).toEqual({ status: "ready", snapshot: ownerWarmSnapshot });
          expect(calls).toBe(2);
          unmount();
        }

        // 3. Removal of an empty summary (off: []) on detail while shell still carries it -> refetches immediately.
        {
          const emptyRevTwoSnapshot: ThreadToolsSnapshot = {
            ...revisionTwoSnapshot,
            policy: { ...revisionTwoSnapshot.policy, off: [] },
          };
          const detailAtom = Atom.make<ThreadStructure | null>(makeDetail(emptySummary));
          const shellAtom = Atom.make<EnvironmentThreadShell | null>(makeShell(emptySummary));
          let calls = 0;
          let response: ThreadToolsSnapshot = emptyRevTwoSnapshot;
          const tools = createEnvironmentThreadToolsAtoms(makeEmptyRuntime(), {
            serverConfigAtom: () => Atom.make<ServerConfig | null>(supportedConfig),
            sessionStateAtom: () => Atom.make(allowedSession),
            threadStructureAtom: () => detailAtom,
            threadShellAtom: () => shellAtom,
            read: () => {
              calls += 1;
              return Effect.succeed(response);
            },
          });
          const atom = tools.directAtom({
            environmentId: ENV_A,
            threadId: THREAD_ID,
            expanded: true,
          });
          const unmount = registry.mount(atom);
          expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
            Option.some({ status: "ready", snapshot: emptyRevTwoSnapshot }),
          );
          expect(calls).toBe(1);

          response = ownerWarmSnapshot;
          registry.set(detailAtom, makeDetail(undefined));
          expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
            Option.some({ status: "ready", snapshot: ownerWarmSnapshot }),
          );
          expect(calls).toBe(2);
          unmount();
        }

        // 4. Shell-only fallback when detail is null still uses shell's summary and refetches on removal.
        {
          const shellAtom = Atom.make<EnvironmentThreadShell | null>(makeShell(committedSummary));
          let calls = 0;
          let response: ThreadToolsSnapshot = revisionTwoSnapshot;
          const tools = createEnvironmentThreadToolsAtoms(makeEmptyRuntime(), {
            serverConfigAtom: () => Atom.make<ServerConfig | null>(supportedConfig),
            sessionStateAtom: () => Atom.make(allowedSession),
            threadStructureAtom: () => Atom.make<ThreadStructure | null>(null),
            threadShellAtom: () => shellAtom,
            read: () => {
              calls += 1;
              return Effect.succeed(response);
            },
          });
          const atom = tools.directAtom({
            environmentId: ENV_A,
            threadId: THREAD_ID,
            expanded: true,
          });
          const unmount = registry.mount(atom);
          expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
            Option.some({ status: "ready", snapshot: revisionTwoSnapshot }),
          );
          expect(calls).toBe(1);

          response = ownerWarmSnapshot;
          registry.set(shellAtom, makeShell(undefined));
          expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
            Option.some({ status: "ready", snapshot: ownerWarmSnapshot }),
          );
          expect(calls).toBe(2);
          unmount();
        }

        // Unified observer matches authoritative precedence across detail and shell.
        expect(
          advanceToolkitPolicySummaryTracker(INITIAL_TOOLKIT_POLICY_SUMMARY_TRACKER, {
            detail: { source: makeDetail(undefined).thread },
            shell: { source: makeShell(committedSummary).source },
          }).observation.summary,
        ).toBeUndefined();
        expect(
          advanceToolkitPolicySummaryTracker(INITIAL_TOOLKIT_POLICY_SUMMARY_TRACKER, {
            detail: null,
            shell: { source: makeShell(committedSummary).source },
          }).observation.summary,
        ).toEqual(committedSummary);
      }),
  );

  it.effect(
    "invalidates on explicit detail detach despite stale shell, rejects stale attachmentGeneration replies, and leaves live ready on transport disconnect",
    () =>
      Effect.gen(function* () {
        const registry = yield* makeRegistry;

        // 1. Explicit detail detach (activeProviderThreadId: null) must not fall back to stale shell ID.
        const nativeThreadId = ProviderThreadId.make("native-1");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const attachedProjection = {
          thread: { activeProviderThreadId: nativeThreadId, providerInstanceId: instanceId },
          providerThreads: [
            {
              id: nativeThreadId,
              providerInstanceId: instanceId,
              providerSessionId: ProviderSessionId.make("session-1"),
            },
          ],
          providerSessions: [],
        };
        const staleShell = {
          activeProviderThreadId: nativeThreadId,
          providerInstanceId: instanceId,
        };
        const attachedSig = deriveThreadToolsAttachmentSignature(attachedProjection, staleShell);
        const detachedSig = deriveThreadToolsAttachmentSignature(
          {
            ...attachedProjection,
            thread: { ...attachedProjection.thread, activeProviderThreadId: null },
          },
          staleShell,
        );
        expect(detachedSig).not.toBe(attachedSig);

        // 2. Known attachmentGeneration 5 must not accept a reply from generation 4 as live ready.
        {
          const contextAtom = Atom.make<ThreadToolsDirectContext>({
            ...baseContext,
            attachmentGeneration: 4,
          });
          let calls = 0;
          const tools = createThreadToolsAtoms({
            contextAtom: () => contextAtom,
            read: () => {
              calls += 1;
              return Effect.succeed(ownerWarmSnapshot); // attachmentGeneration: 4
            },
          });
          const atom = tools.directAtom({
            environmentId: ENV_A,
            threadId: THREAD_ID,
            expanded: true,
          });
          const unmount = registry.mount(atom);
          expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
            Option.some({ status: "ready", snapshot: ownerWarmSnapshot }),
          );
          expect(calls).toBe(1);

          registry.set(contextAtom, {
            ...baseContext,
            attachmentSignature: "reloaded",
            attachmentGeneration: 5,
          });
          // Reconciles once, then settles to stale rather than live ready with gen 4.
          expect(yield* awaitStatus(registry, atom, "stale")).toEqual(
            Option.some({ status: "stale", snapshot: ownerWarmSnapshot }),
          );
          expect(calls).toBe(3);
          unmount();
        }

        // 2b. When shell carries a newer attachmentGeneration than a lagging warm detail row,
        // the client honors the newest authoritative generation across detail and shell.
        {
          const detailAtom = Atom.make<ThreadStructure | null>({
            ...v2Projection,
            thread: {
              ...v2Projection.thread,
              id: THREAD_ID,
              attachmentGeneration: 4,
            } as typeof v2Projection.thread,
          } as unknown as ThreadStructure);
          const shellAtom = Atom.make<EnvironmentThreadShell | null>(
            presentThreadShell(ENV_A, {
              ...v2ThreadShell,
              id: THREAD_ID,
              attachmentGeneration: 4,
            } as typeof v2ThreadShell),
          );
          let calls = 0;
          const runtime = Atom.runtime(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
              run: () => Effect.die("unexpected run"),
              followStream: () => Stream.empty,
            } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
          );
          const tools = createEnvironmentThreadToolsAtoms(runtime, {
            serverConfigAtom: () =>
              Atom.make<ServerConfig | null>({
                environment: { capabilities: { threadToolsReadVersion: 1 } },
                settings: DEFAULT_SERVER_SETTINGS,
              } as unknown as ServerConfig),
            sessionStateAtom: () =>
              Atom.make(
                AsyncResult.success({
                  authenticated: true,
                  sessionMethod: "bearer",
                  permissions: AuthStandardClientScopes,
                } as unknown as AuthSessionState),
              ),
            threadStructureAtom: () => detailAtom,
            threadShellAtom: () => shellAtom,
            read: () => {
              calls += 1;
              return Effect.succeed(ownerWarmSnapshot); // attachmentGeneration: 4
            },
          });
          const atom = tools.directAtom({
            environmentId: ENV_A,
            threadId: THREAD_ID,
            expanded: true,
          });
          const unmount = registry.mount(atom);
          expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
            Option.some({ status: "ready", snapshot: ownerWarmSnapshot }),
          );
          expect(calls).toBe(1);

          // Shell advances to authoritative generation 5 before warm detail catches up.
          registry.set(
            shellAtom,
            presentThreadShell(ENV_A, {
              ...v2ThreadShell,
              id: THREAD_ID,
              attachmentGeneration: 5,
            } as typeof v2ThreadShell),
          );
          expect(registry.get(atom)).toEqual({ status: "stale", snapshot: ownerWarmSnapshot });
          expect(calls).toBe(3);
          unmount();
        }

        // 3. Transport disconnect with SWR cached auth must leave live ready without sending RPCs,
        // then refetch automatically when transport reconnects.
        {
          const stateRef = yield* SubscriptionRef.make<SupervisorConnectionState>({
            ...AVAILABLE_CONNECTION_STATE,
            phase: "connected",
            generation: 1,
          });
          const wsSessionRef = yield* SubscriptionRef.make<Option.Option<RpcSession>>(
            Option.some({} as unknown as RpcSession),
          );
          const preparedRef = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
            Option.some({
              target: { _tag: "BearerConnectionTarget" },
            } as unknown as PreparedConnection),
          );
          const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
            target: {
              _tag: "BearerConnectionTarget",
              environmentId: ENV_A,
              label: "Direct",
            } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"]["target"],
            state: stateRef,
            session: wsSessionRef,
            prepared: preparedRef,
            connect: Effect.void,
            disconnect: Effect.void,
            retryNow: Effect.void,
          });
          const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
            Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
          const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
            _id,
            stream,
          ) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
          const registryService = {
            run,
            followStream,
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
          const runtime = Atom.runtime(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registryService),
          );
          const sessionAtom = Atom.make<AsyncResult.AsyncResult<AuthSessionState, unknown>>(
            AsyncResult.success({
              authenticated: true,
              sessionMethod: "bearer",
              permissions: AuthStandardClientScopes,
            } as unknown as AuthSessionState),
          );
          const supportedConfig = {
            environment: { capabilities: { threadToolsReadVersion: 1 } },
            settings: DEFAULT_SERVER_SETTINGS,
          } as unknown as ServerConfig;
          let calls = 0;
          const updatedSnapshot: ThreadToolsSnapshot = {
            ...ownerWarmSnapshot,
            attachmentGeneration: 5,
            sampledAt: ownerWarmSnapshot.sampledAt + 10_000,
          };
          const tools = createEnvironmentThreadToolsAtoms(runtime, {
            serverConfigAtom: () => Atom.make<ServerConfig | null>(supportedConfig),
            sessionStateAtom: () => sessionAtom,
            threadStructureAtom: () => Atom.make(null),
            threadShellAtom: () => Atom.make(null),
            read: () => {
              calls += 1;
              return Effect.succeed(calls === 1 ? ownerWarmSnapshot : updatedSnapshot);
            },
          });
          const atom = tools.directAtom({
            environmentId: ENV_A,
            threadId: THREAD_ID,
            expanded: true,
          });
          const unmount = registry.mount(atom);
          expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
            Option.some({ status: "ready", snapshot: ownerWarmSnapshot }),
          );
          expect(calls).toBe(1);

          // Transport drops while SWR auth stays Success({ waiting: true }).
          yield* SubscriptionRef.set(stateRef, {
            ...AVAILABLE_CONNECTION_STATE,
            phase: "backoff" as const,
            generation: 1,
          });
          yield* SubscriptionRef.set(wsSessionRef, Option.none());
          yield* SubscriptionRef.set(preparedRef, Option.none());
          registry.set(
            sessionAtom,
            AsyncResult.success(
              {
                authenticated: true,
                sessionMethod: "bearer",
                permissions: AuthStandardClientScopes,
              } as unknown as AuthSessionState,
              { waiting: true },
            ),
          );
          expect(yield* awaitStatus(registry, atom, "error")).toEqual(
            Option.some({
              status: "error",
              reason: "unavailable",
              previous: ownerWarmSnapshot,
            }),
          );
          expect(calls).toBe(1);

          // Transport reconnects -> refetches fresh evidence automatically.
          yield* SubscriptionRef.set(wsSessionRef, Option.some({} as unknown as RpcSession));
          yield* SubscriptionRef.set(stateRef, {
            ...AVAILABLE_CONNECTION_STATE,
            phase: "connected" as const,
            generation: 2,
          });
          expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
            Option.some({ status: "ready", snapshot: updatedSnapshot }),
          );
          expect(calls).toBe(2);
          unmount();
        }
      }),
  );

  it.effect(
    "resolves provider-native child threads to their owning attachment and marks unattributable native children unknown without RPCs",
    () =>
      Effect.gen(function* () {
        const registry = yield* makeRegistry;
        const ownerThreadId = THREAD_ID;
        const nativeChildId = ThreadId.make("thread-native-child");
        const nativeGrandchildId = ThreadId.make("thread-native-grandchild");
        const delegatedChildId = ThreadId.make("thread-delegated-child");
        const orphanNativeChildId = ThreadId.make("thread-orphan-native-child");

        const supportedConfig = {
          environment: { capabilities: { threadToolsReadVersion: 1 } },
          settings: DEFAULT_SERVER_SETTINGS,
        } as unknown as ServerConfig;
        const allowedSession = AsyncResult.success({
          authenticated: true,
          sessionMethod: "bearer",
          permissions: AuthStandardClientScopes,
        } as unknown as AuthSessionState);
        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
            run: () => Effect.die("unexpected run"),
            followStream: () => Stream.empty,
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
        );

        const makeRow = (input: {
          readonly id: ThreadId;
          readonly title: string;
          readonly creationSource: "web" | "provider" | "mcp";
          readonly relationshipToParent: "root" | "subagent";
          readonly parentThreadId: ThreadId | null;
          readonly summary?: ToolkitPolicySummary;
        }) =>
          ({
            thread: {
              id: input.id,
              title: input.title,
              projectId: ProjectId.make("proj-1"),
              creationSource: input.creationSource,
              lineage: {
                relationshipToParent: input.relationshipToParent,
                parentThreadId: input.parentThreadId,
              },
              activeProviderThreadId: null,
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              ...(input.summary === undefined ? {} : { toolkitPolicySummary: input.summary }),
            },
            providerThreads: [],
            providerSessions: [],
          }) as unknown as ThreadStructure;

        const ownerRowAtom = Atom.make<ThreadStructure | null>(
          makeRow({
            id: ownerThreadId,
            title: "Parent build thread",
            creationSource: "web",
            relationshipToParent: "root",
            parentThreadId: null,
          }),
        );
        const rowsById = new Map<ThreadId, Atom.Atom<ThreadStructure | null>>([
          [ownerThreadId, ownerRowAtom],
          [
            nativeChildId,
            Atom.make<ThreadStructure | null>(
              makeRow({
                id: nativeChildId,
                title: "Native child",
                creationSource: "provider",
                relationshipToParent: "subagent",
                parentThreadId: ownerThreadId,
              }),
            ),
          ],
          [
            nativeGrandchildId,
            Atom.make<ThreadStructure | null>(
              makeRow({
                id: nativeGrandchildId,
                title: "Nested native grandchild",
                creationSource: "provider",
                relationshipToParent: "subagent",
                parentThreadId: nativeChildId,
              }),
            ),
          ],
          [
            delegatedChildId,
            Atom.make<ThreadStructure | null>(
              makeRow({
                id: delegatedChildId,
                title: "Delegated child",
                creationSource: "mcp",
                relationshipToParent: "subagent",
                parentThreadId: ownerThreadId,
              }),
            ),
          ],
          [
            orphanNativeChildId,
            Atom.make<ThreadStructure | null>(
              makeRow({
                id: orphanNativeChildId,
                title: "Orphan native child",
                creationSource: "provider",
                relationshipToParent: "subagent",
                parentThreadId: null,
              }),
            ),
          ],
        ]);

        const requestedThreadIds: Array<ThreadId> = [];
        const tools = createEnvironmentThreadToolsAtoms(runtime, {
          serverConfigAtom: () => Atom.make<ServerConfig | null>(supportedConfig),
          sessionStateAtom: () => Atom.make(allowedSession),
          threadStructureAtom: (ref) => rowsById.get(ref.threadId) ?? Atom.make(null),
          warmThreadStructureAtom: (ref) => rowsById.get(ref.threadId) ?? Atom.make(null),
          threadShellAtom: () => Atom.make(null),
          read: ({ input }) => {
            requestedThreadIds.push(input.threadId);
            return Effect.succeed({
              ...ownerWarmSnapshot,
              threadId: input.threadId,
            });
          },
        });

        // 1. Nested provider-native grandchild queries the owning ancestor thread and attributes it.
        const unmountOwner = registry.mount(ownerRowAtom);
        const unmountNativeChild = registry.mount(rowsById.get(nativeChildId)!);
        const grandchildAtom = tools.directAtom({
          environmentId: ENV_A,
          threadId: nativeGrandchildId,
          expanded: true,
        });
        const unmountGrandchild = registry.mount(grandchildAtom);
        expect(yield* awaitStatus(registry, grandchildAtom, "ready")).toEqual(
          Option.some({
            status: "ready",
            snapshot: ownerWarmSnapshot,
            attribution: {
              kind: "owning_thread",
              ownerThreadId,
              ownerTitle: "Parent build thread",
            },
          }),
        );
        expect(requestedThreadIds).toEqual([ownerThreadId]);

        // Owning thread policy summary change invalidates the native child's open view.
        registry.set(
          ownerRowAtom,
          makeRow({
            id: ownerThreadId,
            title: "Parent build thread",
            creationSource: "web",
            relationshipToParent: "root",
            parentThreadId: null,
            summary: {
              version: 1,
              revision: 1,
              off: ["browser"],
              unknownOffCount: 0,
              restrictedWork: "inactive",
            },
          }),
        );
        expect(requestedThreadIds.length).toBeGreaterThanOrEqual(2);
        expect(requestedThreadIds.every((id) => id === ownerThreadId)).toBe(true);
        unmountGrandchild();
        unmountNativeChild();
        unmountOwner();

        // 2. Delegated child (non-provider creationSource) still reads its own threadId without owning_thread attribution.
        const delegatedAtom = tools.directAtom({
          environmentId: ENV_A,
          threadId: delegatedChildId,
          expanded: true,
        });
        const unmountDelegated = registry.mount(delegatedAtom);
        expect(yield* awaitStatus(registry, delegatedAtom, "ready")).toEqual(
          Option.some({
            status: "ready",
            snapshot: { ...ownerWarmSnapshot, threadId: delegatedChildId },
          }),
        );
        unmountDelegated();

        // 3. Unattributable provider-native child (parentThreadId: null) settles to unattributable with 0 RPCs.
        const callsBeforeOrphan = requestedThreadIds.length;
        const orphanAtom = tools.directAtom({
          environmentId: ENV_A,
          threadId: orphanNativeChildId,
          expanded: true,
        });
        const unmountOrphan = registry.mount(orphanAtom);
        expect(registry.get(orphanAtom)).toEqual({ status: "unattributable" });
        expect(requestedThreadIds).toHaveLength(callsBeforeOrphan);
        unmountOrphan();

        // 4. Direct helper guards lineage cycles as unattributable and rejects unloaded ancestors.
        const cycleA = ThreadId.make("cycle-a");
        const cycleB = ThreadId.make("cycle-b");
        expect(
          resolveThreadToolsTarget(cycleA, (id) => ({
            creationSource: "provider",
            lineage: {
              rootThreadId: cycleA,
              relationshipToParent: "subagent",
              parentThreadId: id === cycleA ? cycleB : cycleA,
            },
          })),
        ).toEqual({ kind: "unattributable" });
        const unloadedOwner = ThreadId.make("unloaded-owner");
        expect(
          resolveThreadToolsTarget(nativeChildId, (id) =>
            id === nativeChildId
              ? {
                  creationSource: "provider",
                  lineage: {
                    rootThreadId: unloadedOwner,
                    relationshipToParent: "subagent",
                    parentThreadId: unloadedOwner,
                  },
                }
              : null,
          ),
        ).toEqual({ kind: "unattributable" });

        // 5. Missing intermediate native ancestor (probe-direct.mjs Finding 4) stays unattributable with 0 RPCs.
        const missingParentId = ThreadId.make("thread-missing-parent");
        const strandedGrandchildId = ThreadId.make("thread-stranded-grandchild");
        rowsById.set(
          strandedGrandchildId,
          Atom.make<ThreadStructure | null>(
            makeRow({
              id: strandedGrandchildId,
              title: "Stranded native grandchild",
              creationSource: "provider",
              relationshipToParent: "subagent",
              parentThreadId: missingParentId,
            }),
          ),
        );
        const callsBeforeStranded = requestedThreadIds.length;
        const strandedAtom = tools.directAtom({
          environmentId: ENV_A,
          threadId: strandedGrandchildId,
          expanded: true,
        });
        const unmountStranded = registry.mount(strandedAtom);
        expect(registry.get(strandedAtom)).toEqual({ status: "unattributable" });
        expect(requestedThreadIds).toHaveLength(callsBeforeStranded);
        unmountStranded();
      }),
  );

  it.effect(
    "suppresses delayed earlier shell revisions after detail removal and after diverged stream initialization",
    () =>
      Effect.gen(function* () {
        const registry = yield* makeRegistry;
        const supportedConfig = {
          environment: { capabilities: { threadToolsReadVersion: 1 } },
          settings: DEFAULT_SERVER_SETTINGS,
        } as unknown as ServerConfig;
        const allowedSession = AsyncResult.success({
          authenticated: true,
          sessionMethod: "bearer",
          permissions: AuthStandardClientScopes,
        } as unknown as AuthSessionState);
        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
            run: () => Effect.die("unexpected run"),
            followStream: () => Stream.empty,
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
        );

        const rev1Summary: ToolkitPolicySummary = {
          version: 1,
          revision: 1,
          off: ["browser"],
          unknownOffCount: 0,
          restrictedWork: "inactive",
        };
        const rev2Summary: ToolkitPolicySummary = {
          version: 1,
          revision: 2,
          off: ["browser"],
          unknownOffCount: 0,
          restrictedWork: "active",
        };
        const rev3Summary: ToolkitPolicySummary = {
          version: 1,
          revision: 3,
          off: ["devices"],
          unknownOffCount: 0,
          restrictedWork: "active",
        };

        // 1. Direct probe-direct.mjs Finding 2: detail removes rev 2 at seq 13; delayed earlier shell rev 1 arrives at seq 11.
        const makeDetail = (summary: ToolkitPolicySummary | undefined, sequence: number) =>
          ({
            sequence,
            thread: {
              id: THREAD_ID,
              projectId: ProjectId.make("proj-1"),
              activeProviderThreadId: null,
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              ...(summary === undefined ? {} : { toolkitPolicySummary: summary }),
            },
            providerThreads: [],
            providerSessions: [],
          }) as unknown as ThreadStructure;
        const makeShell = (summary: ToolkitPolicySummary | undefined, sequence: number) =>
          ({
            id: THREAD_ID,
            sequence,
            projectId: ProjectId.make("proj-1"),
            activeProviderThreadId: null,
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            source: {
              id: THREAD_ID,
              ...(summary === undefined ? {} : { toolkitPolicySummary: summary }),
            },
          }) as unknown as EnvironmentThreadShell;

        const detailAtom = Atom.make<ThreadStructure | null>(makeDetail(rev2Summary, 10));
        const shellAtom = Atom.make<EnvironmentThreadShell | null>(makeShell(rev2Summary, 10));
        let calls = 0;
        let response: ThreadToolsSnapshot = revisionTwoSnapshot;
        const tools = createEnvironmentThreadToolsAtoms(runtime, {
          serverConfigAtom: () => Atom.make<ServerConfig | null>(supportedConfig),
          sessionStateAtom: () => Atom.make(allowedSession),
          threadStructureAtom: () => detailAtom,
          threadShellAtom: () => shellAtom,
          read: () => {
            calls += 1;
            return Effect.succeed(response);
          },
        });
        const atom = tools.directAtom({
          environmentId: ENV_A,
          threadId: THREAD_ID,
          expanded: true,
        });
        const unmount = registry.mount(atom);
        expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
          Option.some({ status: "ready", snapshot: revisionTwoSnapshot }),
        );
        expect(calls).toBe(1);

        // Detail removes summary at seq 13 while shell still holds seq 10.
        response = ownerWarmSnapshot;
        registry.set(detailAtom, makeDetail(undefined, 13));
        expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
          Option.some({ status: "ready", snapshot: ownerWarmSnapshot }),
        );
        expect(calls).toBe(2);

        // Delayed earlier shell update (rev 1 at seq 11 < 13) MUST NOT resurrect summary or trigger another read.
        registry.set(shellAtom, makeShell(rev1Summary, 11));
        expect(registry.get(atom)).toEqual({ status: "ready", snapshot: ownerWarmSnapshot });
        expect(calls).toBe(2);
        unmount();

        // 2. Shared observer initialized AFTER streams diverged (detail absent at seq 13, shell has rev 2 at seq 10),
        //    then detail drops while delayed earlier shell rev 1 arrives at seq 12 <= 13: must NOT resurrect!
        let divergedSeq = advanceToolkitPolicySummaryTracker(
          INITIAL_TOOLKIT_POLICY_SUMMARY_TRACKER,
          {
            detail: { source: { id: THREAD_ID }, sequence: 13 },
            shell: { source: { id: THREAD_ID, toolkitPolicySummary: rev2Summary }, sequence: 10 },
          },
        );
        expect(divergedSeq.observation.summary).toBeUndefined();
        expect(divergedSeq.observation.versionKey).toBe("absent:0");

        divergedSeq = advanceToolkitPolicySummaryTracker(divergedSeq, {
          detail: null,
          shell: { source: { id: THREAD_ID, toolkitPolicySummary: rev1Summary }, sequence: 12 },
        });
        expect(divergedSeq.observation.summary).toBeUndefined();
        expect(divergedSeq.observation.present).toBe(false);

        // Strictly newer seq 14 > 13 IS accepted.
        divergedSeq = advanceToolkitPolicySummaryTracker(divergedSeq, {
          detail: null,
          shell: { source: { id: THREAD_ID, toolkitPolicySummary: rev3Summary }, sequence: 14 },
        });
        expect(divergedSeq.observation.summary).toEqual(rev3Summary);
        expect(divergedSeq.observation.present).toBe(true);

        // 3. Unsequenced diverged initialization (detail loaded absent, shell has rev 2),
        //    then shell sends delayed rev 1 (and even after detail drops): must NOT resurrect!
        let divergedUnseq = advanceToolkitPolicySummaryTracker(
          INITIAL_TOOLKIT_POLICY_SUMMARY_TRACKER,
          {
            detail: { source: { id: THREAD_ID } },
            shell: { source: { id: THREAD_ID, toolkitPolicySummary: rev2Summary } },
          },
        );
        expect(divergedUnseq.observation.summary).toBeUndefined();
        divergedUnseq = advanceToolkitPolicySummaryTracker(divergedUnseq, {
          detail: { source: { id: THREAD_ID } },
          shell: { source: { id: THREAD_ID, toolkitPolicySummary: rev1Summary } },
        });
        expect(divergedUnseq.observation.summary).toBeUndefined();
        divergedUnseq = advanceToolkitPolicySummaryTracker(divergedUnseq, {
          detail: null,
          shell: { source: { id: THREAD_ID, toolkitPolicySummary: rev1Summary } },
        });
        expect(divergedUnseq.observation.summary).toBeUndefined();
        // Strictly newer rev 3 > 2 IS accepted.
        divergedUnseq = advanceToolkitPolicySummaryTracker(divergedUnseq, {
          detail: null,
          shell: { source: { id: THREAD_ID, toolkitPolicySummary: rev3Summary } },
        });
        expect(divergedUnseq.observation.summary).toEqual(rev3Summary);
      }),
  );

  it.effect(
    "avoids over-fetching on ordinary provider-thread updates, orders replies deterministically by attachmentGeneration, and supersedes in-flight reads on structural changes",
    () =>
      Effect.gen(function* () {
        const registry = yield* makeRegistry;
        const supportedConfig = {
          environment: {
            capabilities: { threadToolsReadVersion: 1, issues: true, pullRequests: true },
          },
          settings: DEFAULT_SERVER_SETTINGS,
        } as unknown as ServerConfig;
        const allowedSession = AsyncResult.success({
          authenticated: true,
          sessionMethod: "bearer",
          permissions: AuthStandardClientScopes,
        } as unknown as AuthSessionState);
        const makeEmptyRuntime = () =>
          Atom.runtime(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
              run: () => Effect.die("unexpected run"),
              followStream: () => Stream.empty,
            } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
          );

        const nativeRowId = ProviderThreadId.make("same-native-row");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const sameSessionId = ProviderSessionId.make("same-session");
        const makeStructure = (input: {
          readonly sessionStatus?: "ready" | "running" | "waiting";
          readonly sessionCreatedAt?: string;
          readonly providerThreadStatus?: "idle" | "active";
          readonly providerThreadUpdatedAt?: string;
          readonly nativeId?: string;
        }) =>
          ({
            thread: {
              id: THREAD_ID,
              projectId: ProjectId.make("proj-1"),
              activeProviderThreadId: nativeRowId,
              providerInstanceId: instanceId,
              creationSource: "web",
              lineage: {
                rootThreadId: THREAD_ID,
                parentThreadId: null,
                relationshipToParent: "root",
              },
            },
            providerThreads: [
              {
                id: nativeRowId,
                driver: ProviderDriverKind.make("claudeAgent"),
                providerInstanceId: instanceId,
                providerSessionId: sameSessionId,
                nativeThreadRef: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  nativeId: input.nativeId ?? "same-native-id",
                  strength: "strong",
                },
                status: input.providerThreadStatus ?? "idle",
                createdAt: DateTime.makeUnsafe("2026-11-24T10:00:00.000Z"),
                updatedAt: DateTime.makeUnsafe(
                  input.providerThreadUpdatedAt ?? "2026-11-24T10:00:00.000Z",
                ),
              },
            ],
            providerSessions: [
              {
                id: sameSessionId,
                providerInstanceId: instanceId,
                status: input.sessionStatus ?? "ready",
                createdAt: DateTime.makeUnsafe(
                  input.sessionCreatedAt ?? "2026-11-24T10:00:00.000Z",
                ),
              },
            ],
          }) as unknown as ThreadStructure;

        // 1. Ordinary turn starts (providerThread.status and updatedAt ticks with unchanged attachment)
        //    must cause zero extra reads; deterministic attachmentGeneration ordering rejects older replies
        //    both on Refresh and across collapse/re-expand on the same session grant.
        {
          const structureAtom = Atom.make<ThreadStructure | null>(makeStructure({}));
          let calls = 0;
          const gen5Snapshot: ThreadToolsSnapshot = {
            ...ownerWarmSnapshot,
            sampledAt: ownerWarmSnapshot.sampledAt + 1_000,
            attachmentGeneration: 5,
          };
          let reply: ThreadToolsSnapshot = gen5Snapshot;
          const tools = createEnvironmentThreadToolsAtoms(makeEmptyRuntime(), {
            serverConfigAtom: () => Atom.make<ServerConfig | null>(supportedConfig),
            sessionStateAtom: () => Atom.make(allowedSession),
            threadStructureAtom: () => structureAtom,
            threadShellAtom: () => Atom.make<EnvironmentThreadShell | null>(null),
            read: () =>
              Effect.sync(() => {
                calls += 1;
                return reply;
              }),
          });
          const atom = tools.directAtom({
            environmentId: ENV_A,
            threadId: THREAD_ID,
            expanded: true,
          });
          const unmount = registry.mount(atom);
          expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
            Option.some({ status: "ready", snapshot: gen5Snapshot }),
          );
          expect(calls).toBe(1);

          // Two ordinary provider-thread updates (turn start/tick changing status + updatedAt only) -> 0 extra reads.
          registry.set(
            structureAtom,
            makeStructure({
              sessionStatus: "running",
              providerThreadStatus: "active",
              providerThreadUpdatedAt: "2026-11-24T10:01:00.000Z",
            }),
          );
          expect(registry.get(atom)).toEqual({ status: "ready", snapshot: gen5Snapshot });
          registry.set(
            structureAtom,
            makeStructure({
              sessionStatus: "ready",
              providerThreadStatus: "idle",
              providerThreadUpdatedAt: "2026-11-24T10:02:00.000Z",
            }),
          );
          expect(registry.get(atom)).toEqual({ status: "ready", snapshot: gen5Snapshot });
          expect(calls).toBe(1);

          // Cache-hit Refresh keeping attachmentGeneration 5 settles ready, not stale.
          const gen5CacheHit: ThreadToolsSnapshot = {
            ...gen5Snapshot,
            sampledAt: ownerWarmSnapshot.sampledAt + 2_000,
            attachmentGeneration: 5,
          };
          reply = gen5CacheHit;
          registry.refresh(atom);
          expect(registry.get(atom)).toEqual({ status: "ready", snapshot: gen5CacheHit });
          expect(calls).toBe(2);

          // Regressed Refresh reply (gen 4 < seen gen 5) reconciles once, then settles stale retaining gen 5.
          const regressedGen4: ThreadToolsSnapshot = {
            ...ownerWarmSnapshot,
            attachmentGeneration: 4,
          };
          reply = regressedGen4;
          registry.refresh(atom);
          expect(registry.get(atom)).toEqual({ status: "stale", snapshot: gen5CacheHit });
          expect(calls).toBe(4);
          const unmounted = yield* Deferred.make<void>();
          const prevOnNodeRemoved = registry.onNodeRemoved;
          registry.onNodeRemoved = (node) => {
            prevOnNodeRemoved?.(node);
            if (node.atom === atom) Deferred.doneUnsafe(unmounted, Exit.void);
          };
          unmount();
          yield* Deferred.await(unmounted);
          registry.onNodeRemoved = prevOnNodeRemoved;

          // Collapse and re-expand on the same grant still remembers gen 5 for this thread:
          // an older gen 4 reply cannot become live ready.
          const remount = registry.mount(atom);
          expect(registry.get(atom)).toEqual({ status: "stale", snapshot: regressedGen4 });
          expect(calls).toBe(6);

          // A reply at or above gen 5 (gen 6) settles back to ready.
          const gen6Snapshot: ThreadToolsSnapshot = {
            ...gen5Snapshot,
            sampledAt: ownerWarmSnapshot.sampledAt + 3_000,
            attachmentGeneration: 6,
          };
          reply = gen6Snapshot;
          registry.refresh(atom);
          expect(registry.get(atom)).toEqual({ status: "ready", snapshot: gen6Snapshot });
          expect(calls).toBe(7);
          remount();
        }

        // 2. A structural change arriving while a read is in flight supersedes that read
        //    and drops its retired reply even when it completes before the replacement read.
        {
          const structureAtom = Atom.make<ThreadStructure | null>(makeStructure({}));
          const firstReply = yield* Deferred.make<ThreadToolsSnapshot>();
          const secondReply = yield* Deferred.make<ThreadToolsSnapshot>();
          const firstStarted = yield* Deferred.make<void>();
          const secondStarted = yield* Deferred.make<void>();
          let calls = 0;
          const tools = createEnvironmentThreadToolsAtoms(makeEmptyRuntime(), {
            serverConfigAtom: () => Atom.make<ServerConfig | null>(supportedConfig),
            sessionStateAtom: () => Atom.make(allowedSession),
            threadStructureAtom: () => structureAtom,
            threadShellAtom: () => Atom.make<EnvironmentThreadShell | null>(null),
            read: () => {
              calls += 1;
              if (calls === 1) {
                return Deferred.succeed(firstStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(firstReply)),
                );
              }
              return Deferred.succeed(secondStarted, undefined).pipe(
                Effect.andThen(Deferred.await(secondReply)),
              );
            },
          });
          const atom = tools.directAtom({
            environmentId: ENV_A,
            threadId: THREAD_ID,
            expanded: true,
          });
          const unmount = registry.mount(atom);
          yield* Deferred.await(firstStarted);
          expect(calls).toBe(1);

          // Structural session incarnation change arrives while read #1 is in flight.
          registry.set(
            structureAtom,
            makeStructure({ sessionCreatedAt: "2026-11-24T10:05:00.000Z" }),
          );
          expect(registry.get(atom)).toEqual({ status: "loading" });
          expect(calls).toBe(2);
          yield* Deferred.await(secondStarted);

          // Retired gen 4 resolves first; must NOT settle as ready.
          yield* Deferred.succeed(firstReply, { ...ownerWarmSnapshot, attachmentGeneration: 4 });
          expect(registry.get(atom)).toEqual({ status: "loading" });

          const gen5: ThreadToolsSnapshot = {
            ...ownerWarmSnapshot,
            sampledAt: ownerWarmSnapshot.sampledAt + 5_000,
            attachmentGeneration: 5,
          };
          yield* Deferred.succeed(secondReply, gen5);
          expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
            Option.some({ status: "ready", snapshot: gen5 }),
          );
          unmount();
        }

        // 3. A newer attachmentGeneration reply whose policy is stale still advances the
        //    per-target watermark before policy reconciliation starts a retry, so a lower
        //    generation reply carrying the current policy cannot settle ready.
        {
          const policySummary: ToolkitPolicySummary = {
            version: 1,
            revision: 2,
            off: ["browser"],
            unknownOffCount: 1,
            restrictedWork: "active",
          };
          const contextAtom = Atom.make({ ...baseContext, summary: policySummary });
          const replies: ReadonlyArray<ThreadToolsSnapshot> = [
            {
              ...ownerWarmSnapshot,
              attachmentGeneration: 6,
              policy: { ...ownerWarmSnapshot.policy, revision: 1 },
            },
            {
              ...revisionTwoSnapshot,
              threadId: THREAD_ID,
              attachmentGeneration: 5,
            },
          ];
          let reads = 0;
          const tools = createThreadToolsAtoms({
            contextAtom: () => contextAtom,
            read: () => Effect.sync(() => replies[Math.min(reads++, 1)]!),
          });
          const atom = tools.directAtom({
            environmentId: ENV_A,
            threadId: THREAD_ID,
            expanded: true,
          });
          const unmount = registry.mount(atom);
          const state = registry.get(atom);
          expect(state.status).toBe("stale");
          expect(reads).toBe(3);
          unmount();
        }

        // 4. A shell-side provider instance / active provider-thread switch supersedes a pending
        //    warm-detail read and withholds ready while shell and detail disagree, then settles
        //    ready once warm detail catches up (while ordinary status/time ticks still cause nothing).
        {
          const oldProvider = ProviderInstanceId.make("old-provider");
          const newProvider = ProviderInstanceId.make("new-provider");
          const oldThread = ProviderThreadId.make("old-provider-thread");
          const newThread = ProviderThreadId.make("new-provider-thread");
          const makeShellRow = (
            providerInstanceId: ProviderInstanceId,
            activeProviderThreadId: ProviderThreadId,
          ) =>
            presentThreadShell(ENV_A, {
              ...v2ThreadShell,
              id: THREAD_ID,
              providerInstanceId,
              activeProviderThreadId,
            });
          const makeDetailRow = (
            providerInstanceId: ProviderInstanceId,
            activeProviderThreadId: ProviderThreadId,
          ) =>
            ({
              ...v2Projection,
              thread: {
                ...v2Projection.thread,
                id: THREAD_ID,
                providerInstanceId,
                activeProviderThreadId,
              },
            }) as unknown as ThreadStructure;
          const shellAtom = Atom.make<EnvironmentThreadShell | null>(
            makeShellRow(oldProvider, oldThread),
          );
          const detailAtom = Atom.make<ThreadStructure | null>(
            makeDetailRow(oldProvider, oldThread),
          );
          const firstReply = yield* Deferred.make<ThreadToolsSnapshot>();
          const firstInterrupted = yield* Deferred.make<void>();
          const secondReply = yield* Deferred.make<ThreadToolsSnapshot>();
          let calls = 0;
          const tools = createEnvironmentThreadToolsAtoms(makeEmptyRuntime(), {
            serverConfigAtom: () => Atom.make<ServerConfig | null>(supportedConfig),
            sessionStateAtom: () => Atom.make(allowedSession),
            threadShellAtom: () => shellAtom,
            threadStructureAtom: () => detailAtom,
            read: () => {
              calls += 1;
              if (calls === 1) {
                return Deferred.await(firstReply).pipe(
                  Effect.onInterrupt(() => Deferred.succeed(firstInterrupted, undefined)),
                );
              }
              if (calls === 2) {
                return Deferred.await(secondReply);
              }
              return Effect.succeed({
                ...ownerWarmSnapshot,
                sampledAt: ownerWarmSnapshot.sampledAt + calls * 1_000,
                attachmentGeneration: 6,
              });
            },
          });
          const atom = tools.directAtom({
            environmentId: ENV_A,
            threadId: THREAD_ID,
            expanded: true,
          });
          const unmount = registry.mount(atom);
          expect(calls).toBe(1);

          // Shell switches provider instance + active provider thread while warm detail still lags.
          registry.set(shellAtom, makeShellRow(newProvider, newThread));
          yield* Deferred.await(firstInterrupted);
          yield* Deferred.succeed(firstReply, ownerWarmSnapshot);
          expect(registry.get(atom).status).not.toBe("ready");
          expect(calls).toBe(2);

          // Even if the replacement read replies while shell and detail still disagree,
          // the sample is withheld from ready until both streams agree.
          yield* Deferred.succeed(secondReply, {
            ...ownerWarmSnapshot,
            sampledAt: ownerWarmSnapshot.sampledAt + 2_000,
            attachmentGeneration: 5,
          });
          expect(yield* awaitStatus(registry, atom, "stale")).toEqual(
            Option.some({
              status: "stale",
              snapshot: {
                ...ownerWarmSnapshot,
                sampledAt: ownerWarmSnapshot.sampledAt + 2_000,
                attachmentGeneration: 5,
              },
            }),
          );

          // Once warm detail catches up to the new attachment identity, it fetches and settles ready.
          registry.set(detailAtom, makeDetailRow(newProvider, newThread));
          expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
            Option.some({
              status: "ready",
              snapshot: {
                ...ownerWarmSnapshot,
                sampledAt: ownerWarmSnapshot.sampledAt + 3_000,
                attachmentGeneration: 6,
              },
            }),
          );
          expect(calls).toBe(3);
          unmount();
        }

        // 5. Generation watermarks live in collectible registry nodes with an explicit idle
        //    lifetime rather than an unbounded Map, and are released when reclaimed on close.
        {
          const contextAtom = Atom.make({ ...baseContext, attachmentGeneration: undefined });
          let replyGen = 6;
          const tools = createThreadToolsAtoms({
            contextAtom: () => contextAtom,
            watermarkIdleTtlMs: 0,
            read: () =>
              Effect.sync(() => ({
                ...ownerWarmSnapshot,
                attachmentGeneration: replyGen,
              })),
          });
          const atom = tools.directAtom({
            environmentId: ENV_A,
            threadId: THREAD_ID,
            expanded: true,
          });
          const unmount = registry.mount(atom);
          expect(registry.get(atom)).toEqual({
            status: "ready",
            snapshot: { ...ownerWarmSnapshot, attachmentGeneration: 6 },
          });

          const watermarkReclaimed = yield* Deferred.make<void>();
          const prevOnNodeRemoved = registry.onNodeRemoved;
          registry.onNodeRemoved = (node) => {
            prevOnNodeRemoved?.(node);
            if (
              node.atom.label?.[0] ===
              `thread-tools:attachment-watermark:${ENV_A}\u0000${THREAD_ID}`
            ) {
              Deferred.doneUnsafe(watermarkReclaimed, Exit.void);
            }
          };
          unmount();
          yield* Deferred.await(watermarkReclaimed);
          registry.onNodeRemoved = prevOnNodeRemoved;

          // After the watermark node has been reclaimed, a fresh open starts with no stale entry.
          replyGen = 4;
          const remount = registry.mount(atom);
          expect(registry.get(atom)).toEqual({
            status: "ready",
            snapshot: { ...ownerWarmSnapshot, attachmentGeneration: 4 },
          });
          remount();
        }
      }),
  );

  it.effect(
    "resolves direct native-child lineage from warm shell without mounting cold ancestor or owner detail streams",
    () =>
      Effect.gen(function* () {
        const registry = yield* makeRegistry;
        const ownerId = ThreadId.make("warm-lineage-owner");
        const intermediateId = ThreadId.make("warm-lineage-intermediate");
        const grandchildId = ThreadId.make("warm-lineage-grandchild");
        const missingAncestorId = ThreadId.make("warm-lineage-missing");
        const strandedChildId = ThreadId.make("warm-lineage-stranded");

        const supportedConfig = {
          environment: { capabilities: { threadToolsReadVersion: 1 } },
          settings: DEFAULT_SERVER_SETTINGS,
        } as unknown as ServerConfig;
        const allowedSession = AsyncResult.success({
          authenticated: true,
          sessionMethod: "bearer",
          permissions: AuthStandardClientScopes,
        } as unknown as AuthSessionState);
        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
            run: () => Effect.die("unexpected run"),
            followStream: () => Stream.empty,
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
        );

        const makeShell = (input: {
          readonly id: ThreadId;
          readonly title: string;
          readonly creationSource: "web" | "provider";
          readonly relationshipToParent: "root" | "subagent";
          readonly parentThreadId: ThreadId | null;
          readonly summary?: ToolkitPolicySummary;
        }) =>
          ({
            id: input.id,
            title: input.title,
            projectId: ProjectId.make("proj-1"),
            activeProviderThreadId: null,
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            source: {
              id: input.id,
              title: input.title,
              creationSource: input.creationSource,
              lineage: {
                rootThreadId: ownerId,
                relationshipToParent: input.relationshipToParent,
                parentThreadId: input.parentThreadId,
              },
              ...(input.summary === undefined ? {} : { toolkitPolicySummary: input.summary }),
            },
          }) as unknown as EnvironmentThreadShell;

        const ownerShellAtom = Atom.make<EnvironmentThreadShell | null>(
          makeShell({
            id: ownerId,
            title: "Cold owning thread",
            creationSource: "web",
            relationshipToParent: "root",
            parentThreadId: null,
          }),
        );
        const shellById = new Map<ThreadId, Atom.Atom<EnvironmentThreadShell | null>>([
          [ownerId, ownerShellAtom],
          [
            intermediateId,
            Atom.make<EnvironmentThreadShell | null>(
              makeShell({
                id: intermediateId,
                title: "Cold intermediate native child",
                creationSource: "provider",
                relationshipToParent: "subagent",
                parentThreadId: ownerId,
              }),
            ),
          ],
          [
            grandchildId,
            Atom.make<EnvironmentThreadShell | null>(
              makeShell({
                id: grandchildId,
                title: "Open native grandchild",
                creationSource: "provider",
                relationshipToParent: "subagent",
                parentThreadId: intermediateId,
              }),
            ),
          ],
          [
            strandedChildId,
            Atom.make<EnvironmentThreadShell | null>(
              makeShell({
                id: strandedChildId,
                title: "Stranded native child",
                creationSource: "provider",
                relationshipToParent: "subagent",
                parentThreadId: missingAncestorId,
              }),
            ),
          ],
        ]);

        const mountedDetailThreadIds: Array<ThreadId> = [];
        const detailAtomFamily = Atom.family((id: ThreadId) =>
          Atom.make((get): ThreadStructure | null => {
            mountedDetailThreadIds.push(id);
            get.addFinalizer(() => {});
            const shell = get(shellById.get(id) ?? Atom.make(null));
            return shell === null
              ? null
              : ({
                  thread: {
                    ...shell.source,
                    projectId: shell.projectId,
                    activeProviderThreadId: shell.activeProviderThreadId,
                    providerInstanceId: shell.providerInstanceId,
                  },
                  providerThreads: [],
                  providerSessions: [],
                } as unknown as ThreadStructure);
          }).pipe(Atom.setIdleTTL(0)),
        );

        // Simulate the open chat view: only the selected grandchild's detail stream is mounted.
        const unmountSelectedDetail = registry.mount(detailAtomFamily(grandchildId));
        expect(mountedDetailThreadIds).toEqual([grandchildId]);

        const requestedToolsThreadIds: Array<ThreadId> = [];
        let ownerPolicyRevision = 0;
        const tools = createEnvironmentThreadToolsAtoms(runtime, {
          serverConfigAtom: () => Atom.make<ServerConfig | null>(supportedConfig),
          sessionStateAtom: () => Atom.make(allowedSession),
          threadStructureAtom: (ref) => detailAtomFamily(ref.threadId),
          threadShellAtom: (ref) => shellById.get(ref.threadId) ?? Atom.make(null),
          read: ({ input }) => {
            requestedToolsThreadIds.push(input.threadId);
            return Effect.succeed({
              ...ownerWarmSnapshot,
              threadId: input.threadId,
              sampledAt: ownerWarmSnapshot.sampledAt + requestedToolsThreadIds.length * 1_000,
              policy: {
                ...ownerWarmSnapshot.policy,
                revision: ownerPolicyRevision,
                off: ownerPolicyRevision === 1 ? ["browser"] : [],
              },
            });
          },
        });

        // Collapsed view mounts no detail stream and issues zero Tools reads.
        const collapsedAtom = tools.directAtom({
          environmentId: ENV_A,
          threadId: grandchildId,
          expanded: false,
        });
        expect(registry.get(collapsedAtom)).toEqual({ status: "collapsed" });
        expect(mountedDetailThreadIds).toEqual([grandchildId]);
        expect(requestedToolsThreadIds).toEqual([]);

        // Shared targetAtom and summaryAtom resolve the owning thread without mounting owner detail.
        const grandchildRef = { environmentId: ENV_A, threadId: grandchildId };
        const targetAtom = tools.targetAtom(grandchildRef);
        const childSummaryAtom = tools.summaryAtom(grandchildRef);
        const unmountTarget = registry.mount(targetAtom);
        const unmountChildSummary = registry.mount(childSummaryAtom);
        expect(registry.get(targetAtom)).toEqual({
          kind: "owning_thread",
          targetThreadId: ownerId,
          ownerTitle: "Cold owning thread",
        });
        expect(registry.get(childSummaryAtom).present).toBe(false);
        expect(mountedDetailThreadIds).toEqual([grandchildId]);

        // Expanding Tools resolves lineage from warm shell and issues 1 read for owner, 0 cold detail mounts.
        const expandedAtom = tools.directAtom({
          environmentId: ENV_A,
          threadId: grandchildId,
          expanded: true,
        });
        const unmountExpanded = registry.mount(expandedAtom);
        expect(yield* awaitStatus(registry, expandedAtom, "ready")).toEqual(
          Option.some({
            status: "ready",
            snapshot: {
              ...ownerWarmSnapshot,
              threadId: ownerId,
              sampledAt: ownerWarmSnapshot.sampledAt + 1_000,
            },
            attribution: {
              kind: "owning_thread",
              ownerThreadId: ownerId,
              ownerTitle: "Cold owning thread",
            },
          }),
        );
        expect(requestedToolsThreadIds).toEqual([ownerId]);
        expect(mountedDetailThreadIds).toEqual([grandchildId]);

        // Owner shell policy update invalidates the open child view and updates shared child summary without mounting owner detail.
        ownerPolicyRevision = 1;
        registry.set(
          ownerShellAtom,
          makeShell({
            id: ownerId,
            title: "Cold owning thread",
            creationSource: "web",
            relationshipToParent: "root",
            parentThreadId: null,
            summary: {
              version: 1,
              revision: 1,
              off: ["browser"],
              unknownOffCount: 0,
              restrictedWork: "inactive",
            },
          }),
        );
        expect(registry.get(childSummaryAtom).summary?.revision).toBe(1);
        expect(requestedToolsThreadIds).toEqual([ownerId, ownerId]);
        expect(mountedDetailThreadIds).toEqual([grandchildId]);
        unmountExpanded();
        unmountChildSummary();
        unmountTarget();
        unmountSelectedDetail();

        // Missing ancestor stays unattributable with 0 detail mounts for the missing ID and 0 reads.
        const strandedRef = { environmentId: ENV_A, threadId: strandedChildId };
        const unmountStrandedDetail = registry.mount(detailAtomFamily(strandedChildId));
        expect(registry.get(tools.targetAtom(strandedRef))).toEqual({ kind: "unattributable" });
        expect(registry.get(tools.summaryAtom(strandedRef)).present).toBe(false);
        const strandedToolsAtom = tools.directAtom({
          environmentId: ENV_A,
          threadId: strandedChildId,
          expanded: true,
        });
        const unmountStrandedTools = registry.mount(strandedToolsAtom);
        expect(registry.get(strandedToolsAtom)).toEqual({ status: "unattributable" });
        expect(mountedDetailThreadIds).toEqual([grandchildId, strandedChildId]);
        expect(requestedToolsThreadIds).toEqual([ownerId, ownerId]);
        unmountStrandedTools();
        unmountStrandedDetail();
      }),
  );

  it.effect(
    "keeps temporary session lookup failure fail-closed as a retryable error distinct from forbidden and recovers on the same transport",
    () =>
      Effect.gen(function* () {
        const registry = yield* makeRegistry;
        const supportedConfig = {
          environment: {
            environmentId: ENV_A,
            label: "Direct Host",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "1.0.0",
            capabilities: {
              repositoryIdentity: true,
              threadToolsReadVersion: 1,
            } as unknown as ServerConfig["environment"]["capabilities"],
          },
          settings: DEFAULT_SERVER_SETTINGS,
        } as unknown as ServerConfig;

        const wireCalls: Array<ThreadToolsReadInput> = [];
        const sessionObj = {
          client: {
            [THREAD_TOOLS_READ_METHOD]: (input: ThreadToolsReadInput) => {
              wireCalls.push(input);
              return Effect.succeed(ownerWarmSnapshot);
            },
          },
          initialConfig: Effect.succeed(supportedConfig),
          subscribeServerConfig: () => Stream.never,
          ready: Effect.void,
          probe: Effect.void,
          inboundFrames: Effect.succeed(0),
          closed: Effect.never,
        } as unknown as RpcSession;

        const target = {
          _tag: "BearerConnectionTarget" as const,
          environmentId: ENV_A,
          label: "Direct Host",
        };
        const stateRef = yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected",
          generation: 1,
        });
        const sessionRef = yield* SubscriptionRef.make<Option.Option<RpcSession>>(
          Option.some(sessionObj),
        );
        const preparedRef = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
          Option.some({
            target,
            environmentId: ENV_A,
            label: "Direct Host",
            httpBaseUrl: "https://direct.example.test",
            socketUrl: "wss://direct.example.test",
          } as unknown as PreparedConnection),
        );
        const supervisor = {
          target,
          state: stateRef,
          session: sessionRef,
          prepared: preparedRef,
        } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
        const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
          _id,
          stream,
        ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
            run,
            followStream,
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
        );

        let sessionRefreshes = 0;
        const transientFailure: AsyncResult.AsyncResult<AuthSessionState, unknown> =
          AsyncResult.failure(Cause.fail(new Error("Transient session HTTP timeout")));
        const backingSessionAtom = Atom.make<{
          readonly value: AsyncResult.AsyncResult<AuthSessionState, unknown>;
        }>({ value: transientFailure });
        const sessionStateAtom = Atom.readable(
          (get) => get(backingSessionAtom).value,
          () => {
            sessionRefreshes += 1;
            registry.set(backingSessionAtom, {
              value: AsyncResult.waiting(transientFailure),
            });
          },
        );

        const tools = createEnvironmentThreadToolsAtoms(runtime, {
          serverConfigAtom: () => Atom.make<ServerConfig | null>(supportedConfig),
          sessionStateAtom: () => sessionStateAtom,
          threadStructureAtom: () => Atom.make(null),
          threadShellAtom: () => Atom.make(null),
        });

        const atom = tools.directAtom({
          environmentId: ENV_A,
          threadId: THREAD_ID,
          expanded: true,
        });
        const unmount = registry.mount(atom);

        // 1. Transient lookup failure stays fail-closed (0 wire RPCs) and reports a retryable permission_check_failed error, NOT forbidden.
        const settledOnLookupFailure = yield* AtomRegistry.toStream(registry, atom).pipe(
          Stream.filter((state) => state.status !== "loading"),
          Stream.runHead,
        );
        expect(settledOnLookupFailure).toEqual(
          Option.some({ status: "error", reason: "permission_check_failed" }),
        );
        expect(wireCalls).toHaveLength(0);

        // 2. Manual Retry refreshes the session-state atom and transitions to loading with 0 wire calls.
        registry.refresh(atom);
        expect(sessionRefreshes).toBe(1);
        expect(registry.get(atom)).toEqual({ status: "loading" });
        expect(wireCalls).toHaveLength(0);

        // 3. Recovery on the same transport (session returns verified read scope) sends 1 Tools RPC and settles ready.
        registry.set(backingSessionAtom, {
          value: AsyncResult.success({
            authenticated: true,
            sessionMethod: "bearer",
            permissions: AuthStandardClientScopes,
          } as unknown as AuthSessionState),
        });
        expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
          Option.some({ status: "ready", snapshot: ownerWarmSnapshot }),
        );
        expect(wireCalls).toEqual([{ threadId: THREAD_ID }]);

        // 4. Verified denial (missing orchestration:read) still settles to forbidden with 0 additional wire calls.
        registry.set(backingSessionAtom, {
          value: AsyncResult.success({
            authenticated: true,
            sessionMethod: "bearer",
            permissions: [AuthDiagnosticsReadScope],
          } as unknown as AuthSessionState),
        });
        expect(registry.get(atom)).toEqual({ status: "forbidden" });
        expect(wireCalls).toEqual([{ threadId: THREAD_ID }]);

        // 5. Verified HTTP 403 credential rejection also settles to forbidden with 0 additional wire calls.
        registry.set(backingSessionAtom, {
          value: AsyncResult.failure<AuthSessionState, unknown>(
            Cause.fail(
              new RemoteEnvironmentAuthUndeclaredStatusError({
                status: 403,
                requestUrl: "https://direct.example.test/api/auth/session",
              }),
            ),
          ),
        });
        expect(registry.get(atom)).toEqual({ status: "forbidden" });
        expect(wireCalls).toEqual([{ threadId: THREAD_ID }]);
        unmount();

        // 6. Direct provideSessionRpcPermissionGuard fails closed with permission_check_failed (not EnvironmentAuthorizationError) on transient failure.
        const guardSessionAtom = Atom.make(() => transientFailure);
        const guardExit = yield* Effect.exit(
          requestThreadToolsRead({ threadId: THREAD_ID }).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            provideSessionRpcPermissionGuard(registry, () => guardSessionAtom),
          ),
        );
        expect(guardExit._tag).toBe("Failure");
        if (guardExit._tag === "Failure") {
          const failure = Option.getOrNull(Cause.findErrorOption(guardExit.cause));
          expect(failure).toBeInstanceOf(EnvironmentRpcUnavailableError);
          expect((failure as { readonly reason?: string } | null)?.reason).toBe(
            "permission_check_failed",
          );
        }
        expect(wireCalls).toEqual([{ threadId: THREAD_ID }]);
      }),
  );

  it.effect(
    "preserves direct policy summary removal across unrelated shell deltas and unrelated detail events while accepting later genuine updates",
    () =>
      Effect.gen(function* () {
        const rev2Summary: ToolkitPolicySummary = {
          version: 1,
          revision: 2,
          off: ["browser"],
          unknownOffCount: 0,
          restrictedWork: "active",
        };
        const rev3Summary: ToolkitPolicySummary = {
          version: 1,
          revision: 3,
          off: ["devices"],
          unknownOffCount: 0,
          restrictedWork: "active",
        };
        const makeSnapshot = (
          summary: ToolkitPolicySummary | undefined,
          sampledAt: number,
        ): ThreadToolsSnapshot => ({
          ...ownerWarmSnapshot,
          threadId: v2ThreadId,
          sampledAt,
          policy:
            summary === undefined
              ? {
                  revision: 0,
                  off: [],
                  unknownOffCount: 0,
                  restrictedWork: "inactive",
                  edit: "read_only",
                }
              : {
                  revision: summary.revision,
                  off: summary.off,
                  unknownOffCount: summary.unknownOffCount,
                  restrictedWork: summary.restrictedWork,
                  edit: "read_only",
                },
        });

        const runDirectStreamScenario = (order: "detail-removes" | "shell-removes") =>
          Effect.gen(function* () {
            const registry = yield* makeRegistry;
            const shellItems = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
            const threadItems = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
            const target = new PrimaryConnectionTarget({
              environmentId: ENV_A,
              label: "Direct Host",
              httpBaseUrl: "https://direct.example.test",
              wsBaseUrl: "wss://direct.example.test",
            });
            const prepared: PreparedConnection = {
              environmentId: ENV_A,
              label: target.label,
              httpBaseUrl: target.httpBaseUrl,
              socketUrl: target.wsBaseUrl,
              httpAuthorization: null,
              target,
            };
            const supportedConfig = {
              environment: {
                environmentId: ENV_A,
                label: "Direct Host",
                platform: { os: "linux", arch: "x64" },
                serverVersion: "1.0.0",
                capabilities: { threadToolsReadVersion: 1 },
              },
              settings: DEFAULT_SERVER_SETTINGS,
            } as unknown as ServerConfig;
            const rpcSession = {
              client: {
                [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(shellItems),
                [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: () => Stream.fromQueue(threadItems),
              },
              initialConfig: Effect.succeed(supportedConfig),
              subscribeServerConfig: () => Stream.never,
              ready: Effect.void,
              probe: Effect.void,
              inboundFrames: Effect.succeed(0),
              closed: Effect.never,
            } as unknown as RpcSession;
            const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
              target,
              state: yield* SubscriptionRef.make<SupervisorConnectionState>({
                ...AVAILABLE_CONNECTION_STATE,
                phase: "connected",
                generation: 1,
              }),
              session: yield* SubscriptionRef.make(Option.some(rpcSession)),
              prepared: yield* SubscriptionRef.make(Option.some(prepared)),
              connect: Effect.void,
              disconnect: Effect.void,
              retryNow: Effect.void,
            });
            const envRegistryService: Partial<EnvironmentRegistry.EnvironmentRegistry["Service"]> =
              {
                run: (_id, effect) =>
                  Effect.provideService(
                    effect,
                    EnvironmentSupervisor.EnvironmentSupervisor,
                    supervisor,
                  ),
                followStream: (_id, stream) =>
                  Stream.provideService(
                    stream,
                    EnvironmentSupervisor.EnvironmentSupervisor,
                    supervisor,
                  ),
              };
            const envRegistryLayer = Layer.succeed(
              EnvironmentRegistry.EnvironmentRegistry,
              envRegistryService as EnvironmentRegistry.EnvironmentRegistry["Service"],
            );
            const cacheLayer = Layer.succeed(Persistence.EnvironmentCacheStore, {
              loadShell: () => Effect.succeedNone,
              saveShell: () => Effect.void,
              loadThread: () => Effect.succeedNone,
              saveThread: () => Effect.void,
              removeThread: () => Effect.void,
            } as unknown as Persistence.EnvironmentCacheStore["Service"]);
            const shellLoaderLayer = Layer.succeed(ShellSnapshotLoader.ShellSnapshotLoader, {
              load: () => Effect.succeedNone,
            });
            const threadLoaderLayer = Layer.succeed(ThreadSnapshotLoader.ThreadSnapshotLoader, {
              load: () => Effect.succeed({ _tag: "unavailable" as const }),
            });
            const runtime = Atom.runtime(
              Layer.mergeAll(envRegistryLayer, cacheLayer, shellLoaderLayer, threadLoaderLayer),
            );

            const envShell = createEnvironmentShellAtoms(runtime);
            const envThreads = createEnvironmentThreadStateAtoms(runtime);
            const envDetails = createEnvironmentThreadDetailAtoms(envThreads.stateAtom);

            let currentSummary: ToolkitPolicySummary | undefined = rev2Summary;
            let reads = 0;
            const allowedSession = AsyncResult.success({
              authenticated: true,
              sessionMethod: "bearer",
              permissions: AuthStandardClientScopes,
            } as unknown as AuthSessionState);
            const structureAtomFamily = Atom.family((id: ThreadId) =>
              Atom.map(
                envDetails.quietThreadAtom({ environmentId: ENV_A, threadId: id }),
                (entry) => entry?.projection ?? null,
              ).pipe(Atom.setIdleTTL(0)),
            );
            const shellRowAtomFamily = Atom.family((id: ThreadId) =>
              Atom.map(envShell.stateValueAtom(ENV_A), (state) => {
                const raw =
                  Option.getOrNull(state.snapshot)?.threads.find(
                    (candidate) => candidate.id === id,
                  ) ?? null;
                return raw === null ? null : presentThreadShell(ENV_A, raw);
              }).pipe(Atom.setIdleTTL(0)),
            );
            const shellSeqAtomFamily = Atom.family((id: ThreadId) =>
              Atom.map(envShell.stateValueAtom(ENV_A), (state) =>
                state.threadSequences?.get(id),
              ).pipe(Atom.setIdleTTL(0)),
            );
            const tools = createEnvironmentThreadToolsAtoms(runtime, {
              serverConfigAtom: () => Atom.make<ServerConfig | null>(supportedConfig),
              sessionStateAtom: () => Atom.make(allowedSession),
              threadStructureAtom: (ref) => structureAtomFamily(ref.threadId),
              threadShellAtom: (ref) => shellRowAtomFamily(ref.threadId),
              threadSequenceAtom: envDetails.threadRowSequenceAtom,
              threadShellSequenceAtom: (ref) => shellSeqAtomFamily(ref.threadId),
              read: () =>
                Effect.sync(() =>
                  makeSnapshot(currentSummary, 1_700_000_700_000 + ++reads * 1_000),
                ),
            });

            yield* Queue.offer(shellItems, {
              kind: "snapshot",
              snapshot: {
                ...v2ShellSnapshot,
                snapshotSequence: 10,
                threads: [
                  { ...v2ThreadShell, toolkitPolicySummary: rev2Summary } as typeof v2ThreadShell,
                ],
              },
            });
            yield* Queue.offer(threadItems, {
              kind: "snapshot",
              snapshotSequence: 10,
              projection: {
                ...v2Projection,
                thread: {
                  ...v2Projection.thread,
                  toolkitPolicySummary: rev2Summary,
                } as typeof v2Projection.thread,
              },
            });
            yield* Queue.offer(threadItems, { kind: "synchronized" });

            const ref = { environmentId: ENV_A, threadId: v2ThreadId };
            const sessionGenAtom = environmentSessionGenerationAtom(runtime, ENV_A);
            yield* AtomRegistry.mount(registry, sessionGenAtom);
            yield* AtomRegistry.toStream(registry, sessionGenAtom).pipe(
              Stream.filter((generation) => generation >= 1),
              Stream.runHead,
            );
            yield* AtomRegistry.mount(registry, envShell.stateAtom(ENV_A));
            yield* AtomRegistry.mount(registry, envThreads.stateAtom(ENV_A, v2ThreadId));
            yield* AtomRegistry.toStream(registry, envShell.stateValueAtom(ENV_A)).pipe(
              Stream.filter((state) => Option.getOrNull(state.snapshot)?.snapshotSequence === 10),
              Stream.runHead,
            );
            yield* AtomRegistry.toStream(registry, envDetails.sequenceAtom(ref)).pipe(
              Stream.filter((sequence) => sequence === 10),
              Stream.runHead,
            );
            const summaryAtom = tools.summaryAtom(ref);
            yield* AtomRegistry.mount(registry, summaryAtom);
            expect(registry.get(summaryAtom).present).toBe(true);
            const directAtom = tools.directAtom({ ...ref, expanded: true });
            yield* AtomRegistry.mount(registry, directAtom);
            yield* AtomRegistry.toStream(registry, directAtom).pipe(
              Stream.filter((state) => state.status === "ready"),
              Stream.runHead,
            );
            expect(reads).toBe(1);

            // Remove policy on the chosen stream at seq 20.
            currentSummary = undefined;
            if (order === "detail-removes") {
              yield* Queue.offer(threadItems, {
                kind: "event",
                sequence: 20,
                event: {
                  id: EventId.make("evt-direct-remove-20"),
                  type: "thread.metadata-updated",
                  threadId: v2ThreadId,
                  occurredAt: v2Now,
                  payload: v2Projection.thread,
                },
              });
            } else {
              yield* Queue.offer(shellItems, {
                kind: "thread.updated",
                location: "active",
                sequence: 20,
                thread: v2ThreadShell,
              });
            }
            yield* AtomRegistry.toStream(registry, directAtom).pipe(
              Stream.filter(
                (state) =>
                  state.status === "ready" && state.snapshot.sampledAt === 1_700_000_702_000,
              ),
              Stream.runHead,
            );
            expect(registry.get(summaryAtom).versionKey).toBe("removed:1");
            expect(reads).toBe(2);

            if (order === "detail-removes") {
              // Unrelated shell delta at seq 21 must not revive the removed policy even if summary recomputes.
              yield* Queue.offer(shellItems, {
                kind: "thread.updated",
                location: "active",
                sequence: 21,
                thread: { ...v2ThreadShell, id: ThreadId.make("direct-unrelated") },
              });
              yield* AtomRegistry.toStream(registry, envShell.stateValueAtom(ENV_A)).pipe(
                Stream.filter((state) => Option.getOrNull(state.snapshot)?.snapshotSequence === 21),
                Stream.runHead,
              );
              expect(registry.get(summaryAtom).versionKey).toBe("removed:1");
              expect(registry.get(directAtom).status).toBe("ready");
              expect(reads).toBe(2);

              // Later genuine shell update at seq 25 revives/updates the summary cleanly.
              currentSummary = rev3Summary;
              yield* Queue.offer(shellItems, {
                kind: "thread.updated",
                location: "active",
                sequence: 25,
                thread: {
                  ...v2ThreadShell,
                  toolkitPolicySummary: rev3Summary,
                } as typeof v2ThreadShell,
              });
            } else {
              // Detail receives unknown-event (seq 21) and message.updated (seq 22) without a fresh app-thread row:
              // threadRowSequence stays at 10, so removal at seq 20 survives!
              yield* Queue.offer(threadItems, {
                kind: "unknown-event",
                sequence: 21,
                eventType: "future.event",
              });
              yield* Queue.offer(threadItems, {
                kind: "event",
                sequence: 22,
                event: {
                  id: EventId.make("evt-direct-msg-22"),
                  type: "message.updated",
                  threadId: v2ThreadId,
                  occurredAt: v2Now,
                  payload: {
                    id: MessageId.make("direct-unrelated-msg-22"),
                    threadId: v2ThreadId,
                    runId: null,
                    nodeId: null,
                    role: "assistant",
                    text: "unrelated",
                    streaming: false,
                    createdBy: "agent",
                    creationSource: "server",
                    createdAt: v2Now,
                    updatedAt: v2Now,
                    attachments: [],
                  },
                },
              });
              yield* AtomRegistry.toStream(registry, envDetails.sequenceAtom(ref)).pipe(
                Stream.filter((sequence) => sequence >= 22),
                Stream.runHead,
              );
              expect(registry.get(envDetails.threadRowSequenceAtom(ref))).toBe(10);
              expect(registry.get(summaryAtom).versionKey).toBe("removed:1");
              expect(registry.get(directAtom).status).toBe("ready");
              expect(reads).toBe(2);

              // Later genuine detail thread-row update at seq 25 revives/updates the summary cleanly.
              currentSummary = rev3Summary;
              yield* Queue.offer(threadItems, {
                kind: "event",
                sequence: 25,
                event: {
                  id: EventId.make("evt-direct-meta-25"),
                  type: "thread.metadata-updated",
                  threadId: v2ThreadId,
                  occurredAt: v2Now,
                  payload: {
                    ...v2Projection.thread,
                    toolkitPolicySummary: rev3Summary,
                  } as typeof v2Projection.thread,
                },
              });
            }

            yield* AtomRegistry.toStream(registry, directAtom).pipe(
              Stream.filter(
                (state) =>
                  state.status === "ready" && state.snapshot.sampledAt === 1_700_000_703_000,
              ),
              Stream.runHead,
            );
            expect(registry.get(summaryAtom).summary).toEqual(rev3Summary);
            expect(reads).toBe(3);
          });

        yield* runDirectStreamScenario("detail-removes");
        yield* runDirectStreamScenario("shell-removes");
      }),
  );

  it.effect(
    "settles an un-superseded interrupted read to unavailable error instead of hanging in loading while ignoring controller cancellations",
    () =>
      Effect.gen(function* () {
        const registry = yield* makeRegistry;
        const contextAtom = Atom.make(baseContext);
        const firstInterrupted = yield* Deferred.make<void>();
        const secondReply = yield* Deferred.make<ThreadToolsSnapshot>();
        const thirdInterrupted = yield* Deferred.make<void>();
        let calls = 0;

        const tools = createThreadToolsAtoms({
          contextAtom: () => contextAtom,
          read: () => {
            calls += 1;
            if (calls === 1) {
              // Un-superseded external interrupt while the slot stays mounted on the same request.
              return Effect.interrupt.pipe(
                Effect.onInterrupt(() => Deferred.succeed(firstInterrupted, undefined)),
              );
            }
            if (calls === 2) {
              return Deferred.await(secondReply);
            }
            // Third read is cancelled by a controller transition (grant downgrade -> forbidden).
            return Effect.never.pipe(
              Effect.onInterrupt(() => Deferred.succeed(thirdInterrupted, undefined)),
            );
          },
        });

        const atom = tools.directAtom({
          environmentId: ENV_A,
          threadId: THREAD_ID,
          expanded: true,
        });
        yield* AtomRegistry.mount(registry, atom);
        yield* Deferred.await(firstInterrupted);
        expect(yield* awaitStatus(registry, atom, "error")).toEqual(
          Option.some({ status: "error", reason: "unavailable" }),
        );

        // Manual refresh recovers cleanly to ready, then another un-superseded interrupt preserves previous.
        registry.refresh(atom);
        expect(registry.get(atom)).toEqual({ status: "loading" });
        yield* Deferred.succeed(secondReply, ownerWarmSnapshot);
        expect(yield* awaitStatus(registry, atom, "ready")).toEqual(
          Option.some({ status: "ready", snapshot: ownerWarmSnapshot }),
        );

        // Controller-initiated cancellation (forbidden) must NOT revert forbidden to error.
        registry.refresh(atom);
        expect(registry.get(atom)).toEqual({ status: "loading", previous: ownerWarmSnapshot });
        registry.set(contextAtom, { ...baseContext, grant: "forbidden", grantGeneration: 2 });
        yield* Deferred.await(thirdInterrupted);
        expect(registry.get(atom)).toEqual({ status: "forbidden" });
      }),
  );

  it.effect(
    "treats rehydrated direct shell cache rows as unsequenced display seeds that live policy updates outrank",
    () =>
      Effect.gen(function* () {
        const registry = yield* makeRegistry;
        const rev1Summary: ToolkitPolicySummary = {
          version: 1,
          revision: 1,
          off: ["browser"],
          unknownOffCount: 0,
          restrictedWork: "active",
        };
        const rev2Summary: ToolkitPolicySummary = {
          version: 1,
          revision: 2,
          off: ["browser"],
          unknownOffCount: 0,
          restrictedWork: "active",
        };
        const rev3Summary: ToolkitPolicySummary = {
          version: 1,
          revision: 3,
          off: ["browser"],
          unknownOffCount: 1,
          restrictedWork: "active",
        };

        // 1. Live sequenced detail outranks a conflicting unsequenced cached shell seed,
        //    and an unsequenced cached shell cannot resurrect a summary after a sequenced removal.
        const liveBeatsCached = advanceToolkitPolicySummaryTracker(
          INITIAL_TOOLKIT_POLICY_SUMMARY_TRACKER,
          {
            detail: {
              source: { id: THREAD_ID, toolkitPolicySummary: rev1Summary },
              sequence: 10,
            },
            shell: {
              source: { id: THREAD_ID, toolkitPolicySummary: rev2Summary },
              sequence: undefined,
            },
          },
        );
        expect(liveBeatsCached.observation.summary).toEqual(rev1Summary);

        const removedLive = advanceToolkitPolicySummaryTracker(liveBeatsCached, {
          detail: { source: { id: THREAD_ID }, sequence: 20 },
          shell: {
            source: { id: THREAD_ID, toolkitPolicySummary: rev2Summary },
            sequence: undefined,
          },
        });
        expect(removedLive.observation.versionKey).toBe("removed:1");

        const afterDetailDrop = advanceToolkitPolicySummaryTracker(removedLive, {
          detail: null,
          shell: {
            source: { id: THREAD_ID, toolkitPolicySummary: rev2Summary },
            sequence: undefined,
          },
        });
        expect(afterDetailDrop.observation.versionKey).toBe("removed:1");

        // 2. End-to-end direct cache bootstrap with saved cursor 21 (from an unrelated thread's
        //    delta) keeps the resume cursor at 21, leaves per-thread positions unset, displays
        //    the cached row as a seed before live detail arrives, and lets live detail removal
        //    at seq 20 invalidate Tools immediately.
        const shellItems = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const threadItems = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const target = new PrimaryConnectionTarget({
          environmentId: ENV_A,
          label: "Cached Shell Host",
          httpBaseUrl: "https://cached-shell.example.test",
          wsBaseUrl: "wss://cached-shell.example.test",
        });
        const prepared: PreparedConnection = {
          environmentId: ENV_A,
          label: target.label,
          httpBaseUrl: target.httpBaseUrl,
          socketUrl: target.wsBaseUrl,
          httpAuthorization: null,
          target,
        };
        const supportedConfig = {
          environment: {
            environmentId: ENV_A,
            label: "Cached Shell Host",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "1.0.0",
            capabilities: { threadToolsReadVersion: 1 },
          },
          settings: DEFAULT_SERVER_SETTINGS,
        } as unknown as ServerConfig;
        const rpcSession = {
          client: {
            [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(shellItems),
            [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: () => Stream.fromQueue(threadItems),
          },
          initialConfig: Effect.succeed(supportedConfig),
          subscribeServerConfig: () => Stream.never,
          ready: Effect.void,
          probe: Effect.void,
          inboundFrames: Effect.succeed(0),
          closed: Effect.never,
        } as unknown as RpcSession;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target,
          state: yield* SubscriptionRef.make<SupervisorConnectionState>({
            ...AVAILABLE_CONNECTION_STATE,
            phase: "connected",
            generation: 1,
          }),
          session: yield* SubscriptionRef.make(Option.some(rpcSession)),
          prepared: yield* SubscriptionRef.make(Option.some(prepared)),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const envRegistryService: Partial<EnvironmentRegistry.EnvironmentRegistry["Service"]> = {
          run: (_id, effect) =>
            Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          followStream: (_id, stream) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        };
        const runtime = Atom.runtime(
          Layer.mergeAll(
            Layer.succeed(
              EnvironmentRegistry.EnvironmentRegistry,
              envRegistryService as EnvironmentRegistry.EnvironmentRegistry["Service"],
            ),
            Layer.succeed(Persistence.EnvironmentCacheStore, {
              loadShell: () =>
                Effect.succeedSome({
                  ...v2ShellSnapshot,
                  snapshotSequence: 21,
                  threads: [
                    { ...v2ThreadShell, toolkitPolicySummary: rev2Summary } as typeof v2ThreadShell,
                    { ...v2ThreadShell, id: ThreadId.make("cached-unrelated") },
                  ],
                }),
              saveShell: () => Effect.void,
              loadThread: () => Effect.succeedNone,
              saveThread: () => Effect.void,
              removeThread: () => Effect.void,
            } as unknown as Persistence.EnvironmentCacheStore["Service"]),
            Layer.succeed(ShellSnapshotLoader.ShellSnapshotLoader, {
              load: () => Effect.succeedNone,
            }),
            Layer.succeed(ThreadSnapshotLoader.ThreadSnapshotLoader, {
              load: () => Effect.succeed({ _tag: "unavailable" as const }),
            }),
          ),
        );

        const envShell = createEnvironmentShellAtoms(runtime);
        const envThreads = createEnvironmentThreadStateAtoms(runtime);
        const envDetails = createEnvironmentThreadDetailAtoms(envThreads.stateAtom);

        let currentSummary: ToolkitPolicySummary | undefined = rev2Summary;
        let reads = 0;
        const allowedSession = AsyncResult.success({
          authenticated: true,
          sessionMethod: "bearer",
          permissions: AuthStandardClientScopes,
        } as unknown as AuthSessionState);
        const structureAtomFamily = Atom.family((id: ThreadId) =>
          Atom.map(
            envDetails.quietThreadAtom({ environmentId: ENV_A, threadId: id }),
            (entry) => entry?.projection ?? null,
          ).pipe(Atom.setIdleTTL(0)),
        );
        const shellRowAtomFamily = Atom.family((id: ThreadId) =>
          Atom.map(envShell.stateValueAtom(ENV_A), (state) => {
            const raw =
              Option.getOrNull(state.snapshot)?.threads.find((candidate) => candidate.id === id) ??
              null;
            return raw === null ? null : presentThreadShell(ENV_A, raw);
          }).pipe(Atom.setIdleTTL(0)),
        );
        const shellSeqAtomFamily = Atom.family((id: ThreadId) =>
          Atom.map(envShell.stateValueAtom(ENV_A), (state) => state.threadSequences?.get(id)).pipe(
            Atom.setIdleTTL(0),
          ),
        );
        const tools = createEnvironmentThreadToolsAtoms(runtime, {
          serverConfigAtom: () => Atom.make<ServerConfig | null>(supportedConfig),
          sessionStateAtom: () => Atom.make(allowedSession),
          threadStructureAtom: (ref) => structureAtomFamily(ref.threadId),
          threadShellAtom: (ref) => shellRowAtomFamily(ref.threadId),
          threadSequenceAtom: envDetails.threadRowSequenceAtom,
          threadShellSequenceAtom: (ref) => shellSeqAtomFamily(ref.threadId),
          read: () =>
            Effect.sync((): ThreadToolsSnapshot => ({
              ...ownerWarmSnapshot,
              threadId: v2ThreadId,
              sampledAt: 1_700_000_750_000 + ++reads * 1_000,
              policy:
                currentSummary === undefined
                  ? {
                      revision: 0,
                      off: [],
                      unknownOffCount: 0,
                      restrictedWork: "inactive",
                      edit: "read_only",
                    }
                  : {
                      revision: currentSummary.revision,
                      off: currentSummary.off,
                      unknownOffCount: currentSummary.unknownOffCount,
                      restrictedWork: currentSummary.restrictedWork,
                      edit: "read_only",
                    },
            })),
        });

        const ref = { environmentId: ENV_A, threadId: v2ThreadId };
        const sessionGenAtom = environmentSessionGenerationAtom(runtime, ENV_A);
        yield* AtomRegistry.mount(registry, sessionGenAtom);
        yield* AtomRegistry.toStream(registry, sessionGenAtom).pipe(
          Stream.filter((generation) => generation >= 1),
          Stream.runHead,
        );
        yield* AtomRegistry.mount(registry, envShell.stateAtom(ENV_A));
        yield* AtomRegistry.toStream(registry, envShell.stateValueAtom(ENV_A)).pipe(
          Stream.filter((state) => Option.getOrNull(state.snapshot)?.snapshotSequence === 21),
          Stream.runHead,
        );
        // Cached transport cursor stays 21 while per-row observation position is unset.
        expect(registry.get(shellSeqAtomFamily(v2ThreadId))).toBeUndefined();

        // Cached shell row serves as display seed before live detail connects.
        const summaryAtom = tools.summaryAtom(ref);
        yield* AtomRegistry.mount(registry, summaryAtom);
        expect(registry.get(summaryAtom).summary).toEqual(rev2Summary);

        yield* Queue.offer(threadItems, {
          kind: "snapshot",
          snapshotSequence: 10,
          projection: {
            ...v2Projection,
            thread: {
              ...v2Projection.thread,
              toolkitPolicySummary: rev2Summary,
            } as typeof v2Projection.thread,
          },
        });
        yield* Queue.offer(threadItems, { kind: "synchronized" });
        yield* AtomRegistry.mount(registry, envThreads.stateAtom(ENV_A, v2ThreadId));
        yield* AtomRegistry.toStream(registry, envDetails.sequenceAtom(ref)).pipe(
          Stream.filter((sequence) => sequence === 10),
          Stream.runHead,
        );
        const directAtom = tools.directAtom({ ...ref, expanded: true });
        yield* AtomRegistry.mount(registry, directAtom);
        yield* AtomRegistry.toStream(registry, directAtom).pipe(
          Stream.filter((state) => state.status === "ready"),
          Stream.runHead,
        );
        expect(reads).toBe(1);

        // Live detail removes policy at seq 20 while cached shell still has rev 2 under cursor 21.
        currentSummary = undefined;
        yield* Queue.offer(threadItems, {
          kind: "event",
          sequence: 20,
          event: {
            id: EventId.make("evt-cached-shell-detail-remove-20"),
            type: "thread.metadata-updated",
            threadId: v2ThreadId,
            occurredAt: v2Now,
            payload: v2Projection.thread,
          },
        });
        yield* AtomRegistry.toStream(registry, envDetails.sequenceAtom(ref)).pipe(
          Stream.filter((sequence) => sequence === 20),
          Stream.runHead,
        );
        expect(registry.get(summaryAtom).versionKey).toBe("removed:1");
        yield* AtomRegistry.toStream(registry, directAtom).pipe(
          Stream.filter(
            (state) => state.status === "ready" && state.snapshot.sampledAt === 1_700_000_752_000,
          ),
          Stream.runHead,
        );
        expect(reads).toBe(2);

        // A later fresh shell delta for this thread stamps its position and updates cleanly.
        currentSummary = rev3Summary;
        yield* Queue.offer(shellItems, {
          kind: "thread.updated",
          location: "active",
          sequence: 25,
          thread: {
            ...v2ThreadShell,
            toolkitPolicySummary: rev3Summary,
          } as typeof v2ThreadShell,
        });
        yield* AtomRegistry.toStream(registry, directAtom).pipe(
          Stream.filter(
            (state) => state.status === "ready" && state.snapshot.sampledAt === 1_700_000_753_000,
          ),
          Stream.runHead,
        );
        expect(registry.get(shellSeqAtomFamily(v2ThreadId))).toBe(25);
        expect(registry.get(summaryAtom).summary).toEqual(rev3Summary);
        expect(reads).toBe(3);
      }),
  );

  it.effect(
    "does not retain an externally mounted owner detail atom via tracked-get fallback when passive warm inputs are omitted",
    () =>
      Effect.gen(function* () {
        const registry = yield* makeRegistry;
        const ownerId = ThreadId.make("no-fallback-owner");
        const childId = ThreadId.make("no-fallback-child");
        const ownerStructureAtom = Atom.make<ThreadStructure | null>({
          ...v2Projection,
          thread: { ...v2Projection.thread, id: ownerId, title: "External owner" },
        } as unknown as ThreadStructure).pipe(Atom.setIdleTTL(0));
        const childStructureAtom = Atom.make<ThreadStructure | null>({
          ...v2Projection,
          thread: {
            ...v2Projection.thread,
            id: childId,
            creationSource: "provider",
            lineage: {
              rootThreadId: ownerId,
              parentThreadId: ownerId,
              relationshipToParent: "subagent",
            },
          },
        } as unknown as ThreadStructure).pipe(Atom.setIdleTTL(0));
        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
            run: () => Effect.die("unexpected run"),
            followStream: () => Stream.empty,
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
        );
        const tools = createEnvironmentThreadToolsAtoms(runtime, {
          serverConfigAtom: () => Atom.make<ServerConfig | null>(null),
          sessionStateAtom: () => Atom.make(AsyncResult.initial()),
          threadStructureAtom: (ref) =>
            ref.threadId === childId ? childStructureAtom : ownerStructureAtom,
          threadShellAtom: () => Atom.make<EnvironmentThreadShell | null>(null),
        });

        const unmountOwner = registry.mount(ownerStructureAtom);
        const childTargetAtom = tools.targetAtom({ environmentId: ENV_A, threadId: childId });
        const unmountTarget = registry.mount(childTargetAtom);
        expect(registry.get(childTargetAtom)).toEqual({ kind: "unattributable" });

        const ownerNodeRemoved = yield* Deferred.make<void>();
        const prevOnNodeRemoved = registry.onNodeRemoved;
        registry.onNodeRemoved = (node) => {
          prevOnNodeRemoved?.(node);
          if (node.atom === ownerStructureAtom) Deferred.doneUnsafe(ownerNodeRemoved, Exit.void);
        };
        unmountOwner();
        yield* Deferred.await(ownerNodeRemoved);
        registry.onNodeRemoved = prevOnNodeRemoved;
        expect(registry.getNodes().has(ownerStructureAtom)).toBe(false);
        unmountTarget();

        // Shared createDirectThreadToolsAtoms binding wires passive warm detail, archived
        // shell rows, and per-thread shell sequences without mounting cold owner detail.
        const archivedOwnerId = ThreadId.make("shared-binding-archived-owner");
        const archivedChildId = ThreadId.make("shared-binding-archived-child");
        const archivedPolicy: ToolkitPolicySummary = {
          version: 1,
          revision: 2,
          off: ["browser"],
          unknownOffCount: 0,
          restrictedWork: "active",
        };
        const coldOwnerDetailAtom = Atom.make<{ readonly projection: ThreadStructure } | null>(
          null,
        ).pipe(Atom.setIdleTTL(0));
        const shellStateAtom = Atom.make({
          snapshot: Option.some({
            ...v2ShellSnapshot,
            snapshotSequence: 10,
            threads: [
              {
                ...v2ThreadShell,
                id: archivedChildId,
                creationSource: "provider" as const,
                lineage: {
                  rootThreadId: archivedOwnerId,
                  parentThreadId: archivedOwnerId,
                  relationshipToParent: "subagent" as const,
                },
              },
            ],
            archivedThreads: [
              {
                ...v2ThreadShell,
                id: archivedOwnerId,
                title: "Archived shared owner",
                toolkitPolicySummary: archivedPolicy,
              } as typeof v2ThreadShell,
            ],
          }),
          threadSequences: new Map<ThreadId, number>([[archivedOwnerId, 10]]),
        });
        const sharedDirect = createDirectThreadToolsAtoms(runtime, {
          labelPrefix: "shared-direct-test",
          serverConfigAtom: () => Atom.make<ServerConfig | null>(null),
          sessionStateAtom: () => Atom.make(AsyncResult.initial()),
          shellStateValueAtom: () => shellStateAtom,
          threadShellAtom: (ref) =>
            Atom.map(shellStateAtom, (state) => {
              const raw =
                Option.getOrNull(state.snapshot)?.threads.find(
                  (candidate) => candidate.id === ref.threadId,
                ) ?? null;
              return raw === null ? null : presentThreadShell(ref.environmentId, raw);
            }).pipe(Atom.setIdleTTL(0)),
          threadDetails: {
            quietThreadAtom: (ref) =>
              ref.threadId === archivedOwnerId ? coldOwnerDetailAtom : Atom.make(null),
            warmQuietThreadAtom: () => Atom.make(null),
            warmDeletedAtom: () => Atom.make(false),
            threadRowSequenceAtom: () => Atom.make<number | undefined>(undefined),
            warmThreadRowSequenceAtom: () => Atom.make<number | undefined>(undefined),
          },
        });
        const sharedTargetAtom = sharedDirect.targetAtom({
          environmentId: ENV_A,
          threadId: archivedChildId,
        });
        const sharedSummaryAtom = sharedDirect.summaryAtom({
          environmentId: ENV_A,
          threadId: archivedChildId,
        });
        const unmountSharedTarget = registry.mount(sharedTargetAtom);
        const unmountSharedSummary = registry.mount(sharedSummaryAtom);
        expect(registry.get(sharedTargetAtom)).toEqual({
          kind: "owning_thread",
          targetThreadId: archivedOwnerId,
          ownerTitle: "Archived shared owner",
        });
        expect(registry.get(sharedSummaryAtom).summary).toEqual(archivedPolicy);
        expect(registry.getNodes().has(coldOwnerDetailAtom)).toBe(false);
        unmountSharedSummary();
        unmountSharedTarget();
      }),
  );

  it("rejects deleted owning threads and deleted intermediate ancestors as unattributable", () => {
    const deletedOwnerId = ThreadId.make("deleted-owner");
    const liveOwnerId = ThreadId.make("live-owner");
    const deletedIntermediateId = ThreadId.make("deleted-intermediate");
    const childOfDeletedOwnerId = ThreadId.make("child-of-deleted-owner");
    const grandchildOfDeletedMidId = ThreadId.make("grandchild-of-deleted-mid");

    const rows = new Map<ThreadId, Record<string, unknown>>([
      [
        deletedOwnerId,
        {
          id: deletedOwnerId,
          title: "Deleted owner",
          creationSource: "web",
          lineage: {
            rootThreadId: deletedOwnerId,
            parentThreadId: null,
            relationshipToParent: null,
          },
          deletedAt: v2Now,
        },
      ],
      [
        liveOwnerId,
        {
          id: liveOwnerId,
          title: "Live owner",
          creationSource: "web",
          lineage: { rootThreadId: liveOwnerId, parentThreadId: null, relationshipToParent: null },
          deletedAt: null,
        },
      ],
      [
        deletedIntermediateId,
        {
          id: deletedIntermediateId,
          title: "Deleted intermediate",
          creationSource: "provider",
          lineage: {
            rootThreadId: liveOwnerId,
            parentThreadId: liveOwnerId,
            relationshipToParent: "subagent",
          },
          deletedAt: v2Now,
        },
      ],
      [
        childOfDeletedOwnerId,
        {
          id: childOfDeletedOwnerId,
          title: "Child of deleted owner",
          creationSource: "provider",
          lineage: {
            rootThreadId: deletedOwnerId,
            parentThreadId: deletedOwnerId,
            relationshipToParent: "subagent",
          },
          deletedAt: null,
        },
      ],
      [
        grandchildOfDeletedMidId,
        {
          id: grandchildOfDeletedMidId,
          title: "Grandchild of deleted mid",
          creationSource: "provider",
          lineage: {
            rootThreadId: liveOwnerId,
            parentThreadId: deletedIntermediateId,
            relationshipToParent: "subagent",
          },
          deletedAt: null,
        },
      ],
    ]);
    const lookup = (id: ThreadId) =>
      rows.get(id) as Parameters<typeof resolveThreadToolsTarget>[1] extends (
        id: ThreadId,
      ) => infer R
        ? R
        : never;

    expect(resolveThreadToolsTarget(childOfDeletedOwnerId, lookup)).toEqual({
      kind: "unattributable",
    });
    expect(resolveThreadToolsTarget(grandchildOfDeletedMidId, lookup)).toEqual({
      kind: "unattributable",
    });
  });

  it.effect(
    "reactively tracks a direct warm-only owning thread across mount, unmount, and deletion tombstone without taking ownership",
    () =>
      Effect.gen(function* () {
        const registry = yield* makeRegistry;
        const ownerId = v2ThreadId;
        const childId = ThreadId.make("direct-warm-only-child");
        const rev2Summary: ToolkitPolicySummary = {
          version: 1,
          revision: 2,
          off: ["browser"],
          unknownOffCount: 0,
          restrictedWork: "active",
        };
        const ownerShell = {
          ...v2ThreadShell,
          id: ownerId,
          title: "Warm-only direct owner",
          toolkitPolicySummary: rev2Summary,
        } as typeof v2ThreadShell;
        const childShell = {
          ...v2ThreadShell,
          id: childId,
          title: "Warm-only direct child",
          creationSource: "provider" as const,
          lineage: {
            rootThreadId: ownerId,
            parentThreadId: ownerId,
            relationshipToParent: "subagent" as const,
          },
        };
        const shellItems = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const childItems = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        let ownerItems = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        let ownerStreamClosed = yield* Deferred.make<void>();
        const subscribeThreadIds: Array<ThreadId> = [];
        const unmountRefreshStarted = yield* Deferred.make<void>();
        const unmountRefreshInterrupted = yield* Deferred.make<void>();
        const deleteRefreshStarted = yield* Deferred.make<void>();
        const deleteRefreshInterrupted = yield* Deferred.make<void>();
        let reads = 0;

        const target = new PrimaryConnectionTarget({
          environmentId: ENV_A,
          label: "Direct Warm Host",
          httpBaseUrl: "https://direct-warm.example.test",
          wsBaseUrl: "wss://direct-warm.example.test",
        });
        const prepared: PreparedConnection = {
          environmentId: ENV_A,
          label: target.label,
          httpBaseUrl: target.httpBaseUrl,
          socketUrl: target.wsBaseUrl,
          httpAuthorization: null,
          target,
        };
        const supportedConfig = {
          environment: {
            environmentId: ENV_A,
            label: "Direct Warm Host",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "1.0.0",
            capabilities: { threadToolsReadVersion: 1 },
          },
          settings: DEFAULT_SERVER_SETTINGS,
        } as unknown as ServerConfig;
        const rpcSession = {
          client: {
            [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(shellItems),
            [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: ({
              threadId,
            }: {
              readonly threadId: ThreadId;
            }) => {
              subscribeThreadIds.push(threadId);
              if (threadId === childId) return Stream.fromQueue(childItems);
              const currentOwnerClosed = ownerStreamClosed;
              return Stream.fromQueue(ownerItems).pipe(
                Stream.ensuring(Deferred.succeed(currentOwnerClosed, undefined)),
              );
            },
          },
          initialConfig: Effect.succeed(supportedConfig),
          subscribeServerConfig: () => Stream.never,
          ready: Effect.void,
          probe: Effect.void,
          inboundFrames: Effect.succeed(0),
          closed: Effect.never,
        } as unknown as RpcSession;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target,
          state: yield* SubscriptionRef.make<SupervisorConnectionState>({
            ...AVAILABLE_CONNECTION_STATE,
            phase: "connected",
            generation: 1,
          }),
          session: yield* SubscriptionRef.make(Option.some(rpcSession)),
          prepared: yield* SubscriptionRef.make(Option.some(prepared)),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const envRegistryService: Partial<EnvironmentRegistry.EnvironmentRegistry["Service"]> = {
          run: (_id, effect) =>
            Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          followStream: (_id, stream) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        };
        const runtime = Atom.runtime(
          Layer.mergeAll(
            Layer.succeed(
              EnvironmentRegistry.EnvironmentRegistry,
              envRegistryService as EnvironmentRegistry.EnvironmentRegistry["Service"],
            ),
            Layer.succeed(Persistence.EnvironmentCacheStore, {
              loadShell: () => Effect.succeedNone,
              saveShell: () => Effect.void,
              loadThread: () => Effect.succeedNone,
              saveThread: () => Effect.void,
              removeThread: () => Effect.void,
            } as unknown as Persistence.EnvironmentCacheStore["Service"]),
            Layer.succeed(ShellSnapshotLoader.ShellSnapshotLoader, {
              load: () => Effect.succeedNone,
            }),
            Layer.succeed(ThreadSnapshotLoader.ThreadSnapshotLoader, {
              load: () => Effect.succeed({ _tag: "unavailable" as const }),
            }),
          ),
        );

        const envShell = createEnvironmentShellAtoms(runtime);
        const envThreads = createEnvironmentThreadStateAtoms(runtime);
        const envDetails = createEnvironmentThreadDetailAtoms(envThreads.stateAtom, {
          warmStateAtom: envThreads.warmStateAtom,
        });

        const allowedSession = AsyncResult.success({
          authenticated: true,
          sessionMethod: "bearer",
          permissions: AuthStandardClientScopes,
        } as unknown as AuthSessionState);
        const structureAtomFamily = Atom.family((id: ThreadId) =>
          Atom.map(
            envDetails.quietThreadAtom({ environmentId: ENV_A, threadId: id }),
            (entry) => entry?.projection ?? null,
          ).pipe(Atom.setIdleTTL(0)),
        );
        const warmStructureAtomFamily = Atom.family((id: ThreadId) =>
          Atom.map(
            envDetails.warmQuietThreadAtom({ environmentId: ENV_A, threadId: id }),
            (entry) => entry?.projection ?? null,
          ).pipe(Atom.setIdleTTL(0)),
        );
        const shellRowAtomFamily = Atom.family((id: ThreadId) =>
          Atom.map(envShell.stateValueAtom(ENV_A), (state) => {
            const raw =
              Option.getOrNull(state.snapshot)?.threads.find((candidate) => candidate.id === id) ??
              null;
            return raw === null ? null : presentThreadShell(ENV_A, raw);
          }).pipe(Atom.setIdleTTL(0)),
        );
        const shellSeqAtomFamily = Atom.family((id: ThreadId) =>
          Atom.map(envShell.stateValueAtom(ENV_A), (state) => state.threadSequences?.get(id)).pipe(
            Atom.setIdleTTL(0),
          ),
        );
        const tools = createEnvironmentThreadToolsAtoms(runtime, {
          serverConfigAtom: () => Atom.make<ServerConfig | null>(supportedConfig),
          sessionStateAtom: () => Atom.make(allowedSession),
          threadStructureAtom: (ref) => structureAtomFamily(ref.threadId),
          warmThreadStructureAtom: (ref) => warmStructureAtomFamily(ref.threadId),
          warmThreadDeletedAtom: envDetails.warmDeletedAtom,
          threadShellAtom: (ref) => shellRowAtomFamily(ref.threadId),
          threadSequenceAtom: envDetails.threadRowSequenceAtom,
          warmThreadSequenceAtom: envDetails.warmThreadRowSequenceAtom,
          threadShellSequenceAtom: (ref) => shellSeqAtomFamily(ref.threadId),
          read: ({ input }) => {
            reads += 1;
            if (reads === 2) {
              return Deferred.succeed(unmountRefreshStarted, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Deferred.succeed(unmountRefreshInterrupted, undefined)),
              );
            }
            if (reads === 4) {
              return Deferred.succeed(deleteRefreshStarted, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Deferred.succeed(deleteRefreshInterrupted, undefined)),
              );
            }
            return Effect.succeed<ThreadToolsSnapshot>({
              ...ownerWarmSnapshot,
              threadId: input.threadId,
              sampledAt: 1_700_000_950_000 + reads * 1_000,
              policy: {
                revision: rev2Summary.revision,
                off: rev2Summary.off,
                unknownOffCount: rev2Summary.unknownOffCount,
                restrictedWork: rev2Summary.restrictedWork,
                edit: "read_only",
              },
            });
          },
        });

        // Bounded shell intentionally OMITS ownerId.
        yield* Queue.offer(shellItems, {
          kind: "snapshot",
          snapshot: { ...v2ShellSnapshot, snapshotSequence: 10, threads: [childShell] },
        });
        yield* Queue.offer(childItems, {
          kind: "snapshot",
          snapshotSequence: 10,
          projection: {
            ...v2Projection,
            thread: {
              ...v2Projection.thread,
              id: childId,
              title: childShell.title,
              creationSource: "provider",
              lineage: childShell.lineage,
            },
          },
        });
        yield* Queue.offer(childItems, { kind: "synchronized" });

        const childRef = { environmentId: ENV_A, threadId: childId };
        const sessionGenAtom = environmentSessionGenerationAtom(runtime, ENV_A);
        yield* AtomRegistry.mount(registry, sessionGenAtom);
        yield* AtomRegistry.toStream(registry, sessionGenAtom).pipe(
          Stream.filter((generation) => generation >= 1),
          Stream.runHead,
        );
        yield* AtomRegistry.mount(registry, envShell.stateAtom(ENV_A));
        yield* AtomRegistry.mount(registry, envThreads.stateAtom(ENV_A, childId));
        yield* AtomRegistry.toStream(registry, envShell.stateValueAtom(ENV_A)).pipe(
          Stream.filter((state) => Option.getOrNull(state.snapshot)?.snapshotSequence === 10),
          Stream.runHead,
        );
        yield* AtomRegistry.toStream(registry, envDetails.sequenceAtom(childRef)).pipe(
          Stream.filter((sequence) => sequence === 10),
          Stream.runHead,
        );

        const targetAtom = tools.targetAtom(childRef);
        const summaryAtom = tools.summaryAtom(childRef);
        const directAtom = tools.directAtom({ ...childRef, expanded: true });
        yield* AtomRegistry.mount(registry, targetAtom);
        yield* AtomRegistry.mount(registry, summaryAtom);
        yield* AtomRegistry.mount(registry, directAtom);

        // Starts unattributable with 0 owner subscriptions and 0 reads.
        expect(registry.get(targetAtom)).toEqual({ kind: "unattributable" });
        expect(registry.get(summaryAtom).present).toBe(false);
        expect(registry.get(directAtom)).toEqual({ status: "unattributable" });
        expect(subscribeThreadIds).toEqual([childId]);
        expect(reads).toBe(0);

        // Inverse transition: mount warm owner elsewhere (NO shell tick) -> resolves, updates badge, runs 1 read.
        yield* Queue.offer(ownerItems, {
          kind: "snapshot",
          snapshotSequence: 10,
          projection: {
            ...v2Projection,
            thread: {
              ...v2Projection.thread,
              title: ownerShell.title,
              toolkitPolicySummary: rev2Summary,
            } as typeof v2Projection.thread,
          },
        });
        yield* Queue.offer(ownerItems, { kind: "synchronized" });
        const unmountOwner1 = registry.mount(envThreads.stateAtom(ENV_A, ownerId));
        yield* AtomRegistry.toStream(registry, directAtom).pipe(
          Stream.filter((state) => state.status === "ready"),
          Stream.runHead,
        );
        expect(registry.get(targetAtom)).toEqual({
          kind: "owning_thread",
          targetThreadId: ownerId,
          ownerTitle: ownerShell.title,
        });
        expect(registry.get(summaryAtom).summary).toEqual(rev2Summary);
        expect(reads).toBe(1);

        // Start a deferred Refresh, then unmount the warm owner (NO shell tick):
        // owner stream MUST close (zero ownership taken), pending read MUST interrupt, attribution MUST clear.
        registry.refresh(directAtom);
        yield* Deferred.await(unmountRefreshStarted);
        unmountOwner1();
        yield* Deferred.await(ownerStreamClosed);
        yield* Deferred.await(unmountRefreshInterrupted);
        expect(registry.get(directAtom)).toEqual({ status: "unattributable" });
        expect(registry.get(targetAtom)).toEqual({ kind: "unattributable" });
        expect(registry.get(summaryAtom).present).toBe(false);

        // Remount warm owner, also add a stale shell row for owner, start deferred Refresh,
        // then deliver thread.deleted on owner detail (NO shell removal) -> detail tombstone overrides stale shell.
        ownerItems = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        ownerStreamClosed = yield* Deferred.make<void>();
        yield* Queue.offer(ownerItems, {
          kind: "snapshot",
          snapshotSequence: 30,
          projection: {
            ...v2Projection,
            thread: {
              ...v2Projection.thread,
              title: ownerShell.title,
              toolkitPolicySummary: rev2Summary,
            } as typeof v2Projection.thread,
          },
        });
        yield* Queue.offer(ownerItems, { kind: "synchronized" });
        const unmountOwner2 = registry.mount(envThreads.stateAtom(ENV_A, ownerId));
        yield* AtomRegistry.toStream(registry, directAtom).pipe(
          Stream.filter((state) => state.status === "ready"),
          Stream.runHead,
        );
        expect(reads).toBe(3);

        yield* Queue.offer(shellItems, {
          kind: "thread.updated",
          location: "active",
          sequence: 35,
          thread: ownerShell,
        });
        yield* AtomRegistry.toStream(registry, envShell.stateValueAtom(ENV_A)).pipe(
          Stream.filter((state) => Option.getOrNull(state.snapshot)?.snapshotSequence === 35),
          Stream.runHead,
        );

        registry.refresh(directAtom);
        yield* Deferred.await(deleteRefreshStarted);
        yield* Queue.offer(ownerItems, {
          kind: "event",
          sequence: 40,
          event: {
            id: EventId.make("evt-direct-owner-deleted-40"),
            type: "thread.deleted",
            threadId: ownerId,
            occurredAt: v2Now,
            payload: {
              ...v2Projection.thread,
              deletedAt: v2Now,
            },
          },
        });
        yield* Deferred.await(deleteRefreshInterrupted);
        yield* AtomRegistry.toStream(registry, directAtom).pipe(
          Stream.filter((state) => state.status === "unattributable"),
          Stream.runHead,
        );
        expect(registry.get(targetAtom)).toEqual({ kind: "unattributable" });
        expect(registry.get(summaryAtom).present).toBe(false);
        unmountOwner2();
        yield* Deferred.await(ownerStreamClosed);
        // Closing the deleted owner's detail before shell catch-up must NOT fall back to the
        // stale shell row or issue another Tools read.
        expect(registry.get(targetAtom)).toEqual({ kind: "unattributable" });
        expect(registry.get(summaryAtom).present).toBe(false);
        expect(registry.get(directAtom)).toEqual({ status: "unattributable" });
        expect(reads).toBe(4);

        // Once the shell catches up by removing the deleted owner, state stays clean with 0 reads.
        yield* Queue.offer(shellItems, {
          kind: "thread.removed",
          location: "active",
          sequence: 41,
          threadId: ownerId,
        });
        yield* AtomRegistry.toStream(registry, envShell.stateValueAtom(ENV_A)).pipe(
          Stream.filter((state) => Option.getOrNull(state.snapshot)?.snapshotSequence === 41),
          Stream.runHead,
        );
        expect(registry.get(targetAtom)).toEqual({ kind: "unattributable" });
        expect(registry.get(summaryAtom).present).toBe(false);
        expect(reads).toBe(4);
      }),
  );

  it("formats valid timestamps and returns null for out-of-range or unformattable values", () => {
    expect(formatThreadToolsTimestamp(1_700_000_000_000, "en-US")).toEqual(expect.any(String));
    expect(formatThreadToolsTimestamp(8_640_000_000_000_000, "en-US")).toEqual(expect.any(String));
    expect(formatThreadToolsTimestamp(8_640_000_000_000_001, "en-US")).toBeNull();
    expect(formatThreadToolsTimestamp(-8_640_000_000_000_001, "en-US")).toBeNull();
    expect(formatThreadToolsTimestamp(Number.NaN, "en-US")).toBeNull();
    expect(formatThreadToolsTimestamp(Number.POSITIVE_INFINITY, "en-US")).toBeNull();
    expect(formatThreadToolsTimestamp(1_700_000_000_000, "not_a_real_locale_tag!!!")).toBeNull();
  });
});
