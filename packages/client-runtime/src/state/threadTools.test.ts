import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentAuthorizationError,
  EnvironmentId,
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
  type ServerConfig,
  type ThreadToolsReadInput,
  type ThreadToolsSnapshot,
  type ToolkitPolicySummary,
} from "@t3tools/contracts";
import { TEAM_HOST_PERMISSIONS } from "@t3tools/contracts/teamHostAccess";
import {
  threadToolsFutureDescriptorFixture,
  threadToolsReadFixtures,
  threadToolsRevisionFixture,
  type ThreadToolsReadKey,
  type ThreadToolsReadState,
} from "@t3tools/client-runtime/state/thread-tools-fixtures";
import {
  createEnvironmentThreadToolsAtoms,
  createThreadToolsAtoms,
  deriveThreadToolsAttachmentSignature,
  deriveThreadToolsSettingsSignature,
  describeThreadToolsCopy,
  describeThreadToolsError,
  presentLinkedThreadTools,
  presentThreadToolsSnapshot,
  resolveThreadToolsTarget,
  selectAuthoritativeToolkitPolicySummary,
  selectLinkedThreadToolsState,
  selectThreadToolkitPolicySummary,
  supportsThreadToolsRead,
  type ThreadToolsDirectContext,
} from "@t3tools/client-runtime/state/thread-tools";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { mFallback } from "gt-i18n";
import { vi } from "vite-plus/test";
import {
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { requestThreadToolsRead } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import type { EnvironmentThreadShell, ThreadStructure } from "./models.ts";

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

  it("presents direct snapshots, role-restricted provider omission, capability diffs, empty-vs-unknown provider collections, and linked views", () => {
    expect(describeThreadToolsCopy("no_attachment", mFallback)).toBe(
      "No active T3 tool connection",
    );
    expect(describeThreadToolsCopy("attachment_unknown", mFallback)).toBe("Connection unknown");
    expect(describeThreadToolsCopy("catalog_unconfirmed", mFallback)).toBe(
      "The setting applies to new calls. The agent may still show an older list.",
    );
    expect(describeThreadToolsError("timeout", mFallback)).toContain("timed out");

    const warm = presentThreadToolsSnapshot(ownerWarmSnapshot, "en-US", mFallback);
    expect(warm.attachment.label).toBe("Connected");
    // backgroundWait issued is "unknown" while nextAttachment is "withheld" -> MUST NOT diff unknown against known.
    expect(warm.attachment.nextAttachmentDiffs).toEqual([]);
    expect(warm.forge.label).toBe("Available");
    expect(warm.deviceReadiness.label).toBe("Ready");
    expect(warm.deviceReadiness.notice).toBeNull();
    expect(warm.catalog.modeLabel).toBe("Deferred (tool search)");
    expect(warm.catalog.caution).toBe(
      "The setting applies to new calls. The agent may still show an older list.",
    );
    expect(warm.groups.map((group) => group.label)).toEqual([
      "Browser preview",
      "Simulators & emulators",
    ]);
    expect(warm.groups[0]?.tools[0]).toMatchObject({
      name: "preview_status",
      protocolListingLabel: "Listed",
      serverListEvidenceLabel: "In server list",
      callGateLabel: "Conditional at call time",
      hiddenReasonLabel: null,
    });
    expect(warm.provider).not.toBeNull();
    expect(warm.provider?.driverLabel).toBe("Claude");
    expect(warm.provider?.deliveryLabel).toBe("Claude HTTP with tool search");
    expect(warm.provider?.native.countNote).toContain("12");
    expect(warm.provider?.native.knownNames).toEqual(["read", "glob"]);
    expect(warm.provider?.mcp.servers.map((server) => server.displayName)).toEqual([
      "@scope/name:connector",
      "Server 2",
    ]);
    expect(warm.provider?.mcp.servers[0]?.toolCountLabel).toContain("3");
    expect(warm.provider?.extensions.plugins[0]?.displayName).toBe("plugin@marketplace");

    // Known-vs-known capability difference IS reported.
    const diffed = presentThreadToolsSnapshot(
      {
        ...ownerWarmSnapshot,
        attachment: {
          ...ownerWarmSnapshot.attachment,
          nextAttachment: { ...ownerWarmSnapshot.attachment.nextAttachment, browser: "withheld" },
        },
      },
      "en-US",
      mFallback,
    );
    expect(diffed.attachment.nextAttachmentDiffs).toEqual([
      {
        key: "browser",
        label: "Browser",
        issuedLabel: "Granted",
        nextAttachmentLabel: "Withheld",
      },
    ]);

    // Restricted roles omit the provider block completely.
    const narrow = presentThreadToolsSnapshot(restrictedSnapshot, "en-US", mFallback);
    expect(narrow.provider).toBeNull();

    // Stopped thread distinguishes no attachment + unknown provider details.
    const stopped = presentThreadToolsSnapshot(stoppedSnapshot, "en-US", mFallback);
    expect(stopped.attachment.label).toBe("No active T3 tool connection");
    expect(stopped.groups[0]?.tools[0]?.hiddenReasonLabel).toBe("No active T3 tool connection");
    expect(stopped.provider?.native.emptyNotice).toBe("Provider details unavailable");
    expect(stopped.provider?.mcp.emptyNotice).toBe("Provider details unavailable");
    expect(stopped.provider?.extensions.emptyNotice).toBe("Provider details unavailable");

    // Observed empty provider collections are distinct from unknown.
    const observedEmpty = presentThreadToolsSnapshot(
      {
        ...ownerWarmSnapshot,
        provider: {
          ...ownerWarmSnapshot.provider,
          native: { coverage: "observed", knownNames: [] },
          mcp: { coverage: "observed", servers: [] },
          extensions: { coverage: "observed", plugins: [] },
        },
      },
      "en-US",
      mFallback,
    );
    expect(observedEmpty.provider?.native.emptyNotice).toBe("No native tools observed.");
    expect(observedEmpty.provider?.mcp.emptyNotice).toBe("No provider MCP servers observed.");
    expect(observedEmpty.provider?.extensions.emptyNotice).toBe("No extensions observed.");

    // Device unavailable notice is independent of issued device capability.
    const devUnavailable = presentThreadToolsSnapshot(
      threadToolsReadFixtures.deviceUnavailable.state.snapshot,
      "en-US",
      mFallback,
    );
    expect(devUnavailable.deviceReadiness.notice).toBe("Device host is unavailable.");
    expect(devUnavailable.attachment.issued.find((item) => item.key === "devices")?.state).toBe(
      "granted",
    );

    // Policy error and unknown descriptor count surface explicit notices.
    const policyErr = presentThreadToolsSnapshot(
      threadToolsReadFixtures.policyError.state.snapshot,
      "en-US",
      mFallback,
    );
    expect(policyErr.policy.editNotice).toBe(
      "Tool settings could not be verified. Registered groups and connection details are still shown.",
    );
    expect(policyErr.groups[0]?.choiceLabel).toBe("Unknown");

    const future = presentThreadToolsSnapshot(
      threadToolsFutureDescriptorFixture.expected,
      "en-US",
      mFallback,
    );
    expect(future.unknownDescriptorCount).toBe(2);
    expect(future.unknownDescriptorNotice).toContain("2");

    // Linked present vs older-peer absent summary.
    const linked = presentLinkedThreadTools(
      threadToolsReadFixtures.linked.state.summary,
      "Build Box",
      mFallback,
    );
    expect(linked.hasSummary).toBe(true);
    expect(linked.destinationNote).toBe(
      "Open this thread on Build Box to inspect full tool details.",
    );
    expect(linked.summary?.offGroups).toEqual([{ id: "browser", label: "Browser preview" }]);
    expect(linked.summary?.unknownOffNotice).toContain("1");
    expect(linked.summary?.restrictedWorkLabel).toBe("Active");

    const olderPeer = presentLinkedThreadTools(undefined, "Build Box", mFallback);
    expect(olderPeer.hasSummary).toBe(false);
    expect(olderPeer.summary).toBeNull();
    expect(olderPeer.notice).toBe("Tool settings are unknown from this linked preview.");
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

        // Stateless helper matches authoritative precedence across detail and shell.
        expect(
          selectAuthoritativeToolkitPolicySummary({
            projection: makeDetail(undefined),
            shell: makeShell(committedSummary),
          }),
        ).toBeUndefined();
        expect(
          selectAuthoritativeToolkitPolicySummary({
            projection: null,
            shell: makeShell(committedSummary),
          }),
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

        // 4. Direct helper guards lineage cycles as unattributable and keeps unloaded parent IDs attributable.
        const cycleA = ThreadId.make("cycle-a");
        const cycleB = ThreadId.make("cycle-b");
        expect(
          resolveThreadToolsTarget(cycleA, (id) => ({
            creationSource: "provider",
            lineage: {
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
                  lineage: { relationshipToParent: "subagent", parentThreadId: unloadedOwner },
                }
              : null,
          ),
        ).toEqual({ kind: "owning_thread", targetThreadId: unloadedOwner });
      }),
  );
});
