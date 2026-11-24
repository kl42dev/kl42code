// @effect-diagnostics nodeBuiltinImport:off -- the lease holder opens local Pi SQLite storage.
import * as NodeFS from "node:fs";
import * as NativeLibrary from "@earendil-works/pi-durable";
import {
  AgentDoc,
  CompactionTask,
  configure,
  GenerationTask,
  Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  ToolResultEntry,
  type Conversation,
  type ConversationId,
  type EntryId,
  type HarnessOptions,
  type ModelRef,
  type Storage as NativeStorage,
  type TaskGraph,
  type TaskGraphWatch,
  type Tx,
  type UserInput,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  PiDurableRuntime,
  type PiDurableAdmissionKey,
  type PiDurableBinding,
  type PiDurableExecution,
  type PiDurableExecutionPolicy,
  type PiDurableInput,
  type PiDurableMaintenanceInput,
  type PiDurableProtectedSteer,
  type PiDurableSteerSeal,
  type PiDurableWorkCounts,
} from "@t3tools/contracts/piDurableHost";
import * as Schema from "effect/Schema";

import pin from "../../runtime/pin.json" with { type: "json" };
import {
  checkPrivateFile,
  ensureLeaseFile,
  readPrivateFile,
  resolveSessionPaths,
  writePrivateFile,
} from "../paths.ts";
import { allowsPiDurableExecution } from "../executionPolicy.ts";
import {
  admissionFingerprint,
  protectedSteerFingerprint,
} from "../protocol/admissionFingerprint.ts";
import { HostError, sameRuntimePin } from "../protocol/management.ts";
import type { ManagedModelConfiguration } from "./models.ts";
import type { CodingExecutionFactory } from "./codingTools.ts";
import { pageHistory } from "./history.ts";
import type { ImageRuntime } from "./images.ts";
import type { InstructionRevision } from "./instructions.ts";
import {
  admitNativeCompaction,
  admitNativeInput,
  admitProtectedSteer,
  lookupNativeAdmission,
  lookupNativeMaintenance,
  lookupProtectedSteer,
  nativeThreadId,
  ownsNativeWork,
} from "./nativeBinding.ts";
import { makeNativeFeed, type NativeFeed } from "./nativeState.ts";
import type { acquireHostOwnership } from "./ownership.ts";

const StorageRecord = Schema.Struct({
  version: Schema.Literal(1),
  state: Schema.Literals(["creating", "ready"]),
  instanceId: Schema.String,
  storageId: Schema.String,
  writer: PiDurableRuntime,
  creationId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
});
const decodeStorage = Schema.decodeUnknownSync(Schema.fromJsonString(StorageRecord));
// Each listed version can open earlier listed versions with the same format and writer schema.
const compatibleLibraryVersions: readonly string[] = ["1.6.0"];
type Owner = Pick<ReturnType<typeof acquireHostOwnership>, "paths" | "record">;
type Context = Parameters<Harness["inspect"]>[0];
type Guard = () => void;
const unguarded = () => {};

export interface NativeRuntime {
  readonly context: Context;
  readonly options: HarnessOptions;
  readonly configuration?: ManagedModelConfiguration;
  readonly execution?: CodingExecutionFactory;
  readonly images?: ImageRuntime;
}

export interface NativeSession {
  readonly binding: PiDurableBinding;
  readonly instanceId: Owner["record"]["instanceId"];
  readonly harness: Harness;
  readonly conversation: Conversation;
  readonly context: Context;
  readonly findHead: (
    at: Parameters<NativeStorage["findLatestHeadMarker"]>[1],
  ) => ReturnType<NativeStorage["findLatestHeadMarker"]>;
}

interface ObservedFeed {
  readonly feed: NativeFeed;
  subscribers: number;
}

interface BoundAbort {
  readonly deliveryId: string;
  readonly background: boolean;
  readonly start: () => void;
  readonly finished: Promise<void>;
}

interface Storage {
  readonly harness: Harness;
  readonly creationId: string | undefined;
  readonly db: NativeStorage;
  readonly graph: TaskGraphWatch;
  readonly graphListeners: Set<(value: TaskGraph) => void>;
  readonly feeds: Map<number, ObservedFeed>;
  readonly bound: Set<number>;
  readonly aborts: Map<number, BoundAbort>;
  readonly execution: ReturnType<CodingExecutionFactory> | undefined;
  requiresResume: boolean;
}

interface Slot {
  tail: Promise<void>;
  pending: number;
  storage?: Storage | undefined;
  opening?: Promise<Storage> | undefined;
}

function prepareDatabase(owner: Owner, storageId: string, create: boolean, creationId?: string) {
  const paths = resolveSessionPaths(owner.paths, storageId, create);
  const writer = owner.record.runtime;
  const bytes = readPrivateFile(paths.metadata, 4096);
  let metadata: typeof StorageRecord.Type;
  if (bytes === undefined) {
    if (!create) throw new HostError({ code: "binding-missing" });
    if (NodeFS.readdirSync(paths.directory).some((name) => name !== "storage.json.tmp")) {
      throw new HostError({ code: "identity-mismatch" });
    }
    metadata = {
      version: 1,
      state: "creating",
      instanceId: owner.record.instanceId,
      storageId,
      writer,
      ...(creationId === undefined ? {} : { creationId }),
    };
    writePrivateFile(paths.metadata, JSON.stringify(metadata));
  } else {
    try {
      metadata = decodeStorage(bytes.toString("utf8"));
    } catch {
      throw new HostError({ code: "incompatible-storage" });
    }
    if (metadata.instanceId !== owner.record.instanceId || metadata.storageId !== storageId) {
      throw new HostError({ code: "identity-mismatch" });
    }
    if (create && metadata.creationId !== creationId) {
      throw new HostError({ code: "identity-mismatch" });
    }
    const previous = metadata.writer;
    const libraryVersions = { stored: previous.piDurableVersion, current: writer.piDurableVersion };
    const storedIndex = compatibleLibraryVersions.indexOf(libraryVersions.stored);
    if (
      previous.storage.format !== writer.storage.format ||
      previous.storage.writer !== writer.storage.writer ||
      (libraryVersions.stored !== libraryVersions.current &&
        (storedIndex === -1 ||
          compatibleLibraryVersions.indexOf(libraryVersions.current) <= storedIndex))
    ) {
      throw new HostError({ code: "incompatible-storage", libraryVersions });
    }
  }
  const creating = metadata.state === "creating";
  const file = checkPrivateFile(paths.database);
  for (const suffix of ["-wal", "-shm", "-journal"]) checkPrivateFile(paths.database + suffix);
  if (creating && create) ensureLeaseFile(paths.database);
  else if (creating || !file?.size) throw new HostError({ code: "binding-missing" });
  if (
    metadata.writer.piDurableVersion !== writer.piDurableVersion ||
    !sameRuntimePin(metadata.writer.pin, writer.pin)
  ) {
    // SQLite may write during open. Record the new writer before that can happen.
    metadata = { ...metadata, writer };
    writePrivateFile(paths.metadata, JSON.stringify(metadata));
  }
  return {
    database: paths.database,
    creating,
    creationId: metadata.creationId,
    finishCreation: () =>
      writePrivateFile(paths.metadata, JSON.stringify({ ...metadata, state: "ready" })),
  };
}

function workCounts(graph: TaskGraph): PiDurableWorkCounts {
  const counts = { active: 0, background: 0, parked: 0 };
  for (const task of Object.values(graph.tasks)) {
    if (task.blocked || (task.state.status === "sleeping" && task.state.until === undefined)) {
      counts.parked++;
    } else if (task.background) counts.background++;
    else counts.active++;
  }
  return counts;
}

export function verifiesCurrentRunOnlyWriter(writer: Owner["record"]["runtime"]) {
  return (
    writer.storage.format === pin.protocol.storage.format &&
    writer.storage.writer === pin.currentRunOnly.writer &&
    writer.piDurableVersion === pin.libraries["@earendil-works/pi-durable"] &&
    Reflect.get(NativeLibrary, "T3_CURRENT_RUN_ONLY") === pin.currentRunOnly.writer
  );
}

export function makeNativeSessions(owner: Owner, runtime: NativeRuntime) {
  const { context, options } = runtime;
  const writer = owner.record.runtime;
  const currentRunOnly = verifiesCurrentRunOnlyWriter(writer);
  const slots = new Map<string, Slot>();
  const listeners = new Set<() => void>();
  let closing: Promise<void> | undefined;
  let feedSequence = 0;

  function notify() {
    for (const listener of listeners) listener();
  }

  function enqueue<T>(storageId: string, slot: Slot, run: () => Promise<T>): Promise<T> {
    slot.pending++;
    const result = slot.tail.then(run).finally(() => {
      slot.pending--;
      if (!slot.pending && slot.storage === undefined) slots.delete(storageId);
    });
    slot.tail = result.then(unguarded, unguarded);
    return result;
  }

  async function closeFeed(storage: Storage, conversationId: number) {
    const observed = storage.feeds.get(conversationId);
    storage.feeds.delete(conversationId);
    await observed?.feed.close();
  }

  function closeFeeds(storage: Storage) {
    return Promise.all([...storage.feeds.keys()].map((id) => closeFeed(storage, id)));
  }

  async function closeStorage(slot: Slot, storage: Storage) {
    await closeFeeds(storage);
    await storage.graph.stop();
    await storage.harness.close(context);
    await storage.execution?.close();
    slot.storage = undefined;
    slot.opening = undefined;
    notify();
  }

  async function closeIfIdle(slot: Slot, storage: Storage) {
    if (slot.storage !== storage || storage.bound.size || storage.aborts.size) return;
    if (!storage.requiresResume) {
      const { tasks, submissions } = await storage.harness.inspect(context);
      if (tasks.length || submissions.length) return;
    }
    await closeStorage(slot, storage);
  }

  async function openStorage(
    storageId: string,
    slot: Slot,
    create: boolean,
    creationId?: string,
  ): Promise<Storage> {
    if (writer.storage.writer === pin.currentRunOnly.writer && !currentRunOnly) {
      throw new HostError({ code: "incompatible-storage" });
    }
    const files = prepareDatabase(owner, storageId, create, creationId);
    const db = await openNodeSqliteStorage(files.database);
    const { settings } = options;
    let harness: Harness | undefined;
    const execution = runtime.execution?.(async (conversationId, query, toolContext) => {
      const conversation = await harness?.conversation(conversationId, toolContext);
      if (conversation === undefined || harness === undefined) {
        throw new HostError({ code: "binding-missing" });
      }
      return pageHistory(
        {
          binding: { storageId, conversationId },
          instanceId: owner.record.instanceId,
          harness,
          conversation,
          context: toolContext,
          findHead: (at) => db.findLatestHeadMarker(conversationId, at, toolContext),
        },
        query,
      );
    }, context);
    try {
      harness = await Harness.open(
        db,
        {
          ...options,
          ...execution?.options,
          settings: () => ({
            ...(typeof settings === "function" ? settings() : settings),
            afterFailedRun: "withdraw",
            progress: { partialIntervalMs: 100, outputIntervalMs: 100, persistWithinMs: 1000 },
          }),
        },
        context,
      );
      if (files.creating) {
        await harness.root(context);
        files.finishCreation();
      } else if ((await harness.conversation(ROOT_CONVERSATION_ID, context)) === undefined) {
        throw new HostError({ code: "binding-missing" });
      }
      const { tasks, submissions } = await harness.inspect(context);
      const graph = await harness.watchTaskGraph(context);
      const storage = {
        harness,
        creationId: files.creationId,
        db,
        graph,
        graphListeners: new Set<(graph: TaskGraph) => void>(),
        feeds: new Map<number, ObservedFeed>(),
        bound: new Set<number>(),
        aborts: new Map<number, BoundAbort>(),
        execution,
        requiresResume: tasks.length > 0 || submissions.length > 0,
      };
      slot.storage = storage;
      graph.start(async (call) => {
        if (call.kind !== "value") return;
        for (const listener of storage.graphListeners) listener(call.value);
        notify();
        if (
          closing === undefined &&
          storage.bound.size === 0 &&
          Object.keys(call.value.tasks).length === 0
        ) {
          void enqueue(storageId, slot, () => closeIfIdle(slot, storage)).catch(unguarded);
        }
      });
      notify();
      return storage;
    } catch (error) {
      if (harness !== undefined) await harness.close(context);
      else await db.close(context);
      throw error;
    }
  }

  async function bind(
    binding: PiDurableBinding,
    create: boolean,
    guard: Guard,
    execution?: PiDurableExecution,
    creationId?: string,
  ) {
    if (closing) throw new HostError({ code: "stopping" });
    if (runtime.execution !== undefined && !allowsPiDurableExecution(execution?.policy)) {
      throw new HostError({ code: "unsupported-runtime-mode" });
    }
    const { storageId, conversationId } = binding;
    const slot = slots.get(storageId) ?? { tail: Promise.resolve(), pending: 0 };
    slots.set(storageId, slot);
    return enqueue(storageId, slot, async () => {
      guard();
      slot.opening ??= openStorage(storageId, slot, create, creationId).catch((cause) => {
        slot.opening = undefined;
        throw cause;
      });
      const storage = await slot.opening;
      try {
        if (create && storage.creationId !== creationId) {
          throw new HostError({ code: "identity-mismatch" });
        }
        const conversation = await storage.harness.conversation(
          conversationId as ConversationId,
          context,
        );
        if (conversation === undefined) throw new HostError({ code: "binding-missing" });
        if (creationId !== undefined) {
          const entry = await conversation.commit(
            (tx) => tx.latestEntryId(conversation.id),
            context,
          );
          if (entry !== undefined || storage.requiresResume) {
            throw new HostError({ code: "resume-required" });
          }
        }
        guard();
        if (execution !== undefined) {
          await storage.execution?.bind(
            conversationId,
            execution,
            async () => {
              const live = await storage.harness.snapshot(LiveDoc, conversation.id, context);
              return (
                !storage.requiresResume && live?.run === undefined && !live?.compactions?.length
              );
            },
            guard,
          );
        }
        guard();
        storage.bound.add(conversationId);
        return { binding, nativeThreadId: nativeThreadId(binding) };
      } catch (cause) {
        await closeIfIdle(slot, storage);
        throw cause;
      }
    });
  }

  async function use<T>(
    binding: PiDurableBinding,
    run: (session: NativeSession, storage: Storage) => T | Promise<T>,
    guard: Guard = unguarded,
  ): Promise<T> {
    if (closing) throw new HostError({ code: "stopping" });
    const slot = slots.get(binding.storageId);
    if (slot === undefined) throw new HostError({ code: "binding-missing" });
    return enqueue(binding.storageId, slot, async () => {
      guard();
      const storage = slot.storage;
      if (storage === undefined || !storage.bound.has(binding.conversationId)) {
        throw new HostError({ code: "binding-missing" });
      }
      const conversation = await storage.harness.conversation(
        binding.conversationId as ConversationId,
        context,
      );
      if (conversation === undefined) throw new HostError({ code: "binding-missing" });
      guard();
      return run(
        {
          binding,
          instanceId: owner.record.instanceId,
          conversation,
          harness: storage.harness,
          context,
          findHead: (at) => storage.db.findLatestHeadMarker(conversation.id, at, context),
        },
        storage,
      );
    });
  }

  function resolveModel(model: ModelRef | undefined) {
    const models = typeof options.models === "function" ? options.models() : options.models;
    return model === undefined ? undefined : models.getModel(model.provider, model.modelId);
  }

  function assertReady(storage: Storage) {
    if (storage.requiresResume) throw new HostError({ code: "resume-required" });
  }

  function assertAdmitting(storage: Storage, conversationId: number) {
    assertReady(storage);
    if (storage.aborts.has(conversationId)) throw new HostError({ code: "session-busy" });
  }

  async function observe(session: NativeSession, storage: Storage) {
    const id = session.conversation.id;
    const existing = storage.feeds.get(id);
    if (existing !== undefined) return existing;
    if (storage.feeds.size >= 64) throw new HostError({ code: "session-busy" });
    const feed = await makeNativeFeed(
      session,
      {
        value: () => storage.graph.value,
        subscribe(listener) {
          storage.graphListeners.add(listener);
          return () => {
            storage.graphListeners.delete(listener);
          };
        },
      },
      () => ({ epoch: owner.record.epoch, sequence: ++feedSequence }),
    );
    const observed = { feed, subscribers: 0 };
    storage.feeds.set(id, observed);
    return observed;
  }

  function interruptAndClose() {
    closing ??= Promise.allSettled(
      [...slots].map(([id, slot]) =>
        enqueue(id, slot, async () => {
          const storage = slot.storage;
          if (storage === undefined) return;
          const { harness } = storage;
          try {
            const info = await harness.inspect(context);
            if (info.scheduling === "running") {
              const conversations = new Set([
                ...info.tasks.map(({ record }) => record.conversationId),
                ...info.submissions.map(({ conversationId }) => conversationId),
              ]);
              for (const conversationId of conversations) {
                const conversation = await harness.conversation(conversationId, context);
                await conversation?.abort(context, { background: true });
              }
            }
          } finally {
            await closeStorage(slot, storage);
          }
        }),
      ),
    )
      .then((results) => {
        const failure = results.find((result) => result.status === "rejected");
        if (failure !== undefined) throw failure.reason;
      })
      .finally(() => runtime.images?.close());
    return closing;
  }

  return {
    async isIdle() {
      const idle = await Promise.all(
        [...slots].map(([id, slot]) =>
          enqueue(id, slot, async () => {
            if (slot.storage === undefined || slot.storage.requiresResume) return true;
            const { tasks, submissions } = await slot.storage.harness.inspect(context);
            return tasks.length === 0 && submissions.length === 0;
          }),
        ),
      );
      return idle.every(Boolean);
    },
    create: (
      storageId: string,
      guard: Guard = unguarded,
      execution?: PiDurableExecution,
      creationId?: string,
    ) =>
      bind({ storageId, conversationId: ROOT_CONVERSATION_ID }, true, guard, execution, creationId),
    open: (binding: PiDurableBinding, guard: Guard = unguarded, execution?: PiDurableExecution) =>
      bind(binding, false, guard, execution),
    updatePolicy: (
      binding: PiDurableBinding,
      policy: PiDurableExecutionPolicy,
      guard: Guard = unguarded,
    ) =>
      use(
        binding,
        (_session, storage) => {
          if (storage.execution === undefined)
            throw new HostError({ code: "unsupported-operation" });
          return storage.execution.updatePolicy(binding.conversationId, policy);
        },
        guard,
      ),
    withApprovals: <T>(
      binding: PiDurableBinding,
      operation: (
        approvals: NonNullable<ReturnType<CodingExecutionFactory>["approvals"]>,
        session: NativeSession,
        schedulingPaused: boolean,
      ) => Promise<T>,
      guard: Guard,
    ) =>
      use(
        binding,
        (session, storage) => {
          const approvals = storage.execution?.approvals;
          if (approvals === undefined) throw new HostError({ code: "unsupported-operation" });
          return operation(approvals, session, storage.requiresResume);
        },
        guard,
      ),
    observe: (binding: PiDurableBinding, guard: Guard = unguarded) =>
      use(
        binding,
        async (session, storage) => {
          const observed = await observe(session, storage);
          observed.subscribers++;
          let released = false;
          return {
            feed: observed.feed,
            async release() {
              if (released) return;
              released = true;
              const { storageId, conversationId } = binding;
              const slot = slots.get(storageId);
              if (slot?.storage !== storage) return;
              await enqueue(storageId, slot, async () => {
                if (storage.feeds.get(conversationId) !== observed) return;
                if (--observed.subscribers === 0) await closeFeed(storage, conversationId);
              });
            },
          };
        },
        guard,
      ),
    detach() {
      return Promise.all(
        [...slots].map(([id, slot]) =>
          enqueue(id, slot, async () => {
            const storage = slot.storage;
            if (storage === undefined) return;
            storage.bound.clear();
            await closeFeeds(storage);
            await closeIfIdle(slot, storage);
          }),
        ),
      );
    },
    async release(binding: PiDurableBinding, guard: Guard = unguarded) {
      const slot = slots.get(binding.storageId);
      if (slot === undefined) return;
      await enqueue(binding.storageId, slot, async () => {
        guard();
        const storage = slot.storage;
        if (storage === undefined) return;
        storage.bound.delete(binding.conversationId);
        await closeFeed(storage, binding.conversationId);
        await closeIfIdle(slot, storage);
      });
    },
    withSession: <T>(
      binding: PiDurableBinding,
      run: (session: NativeSession) => T | Promise<T>,
      guard: Guard = unguarded,
    ) => use(binding, (session) => run(session), guard),
    configure: (binding: PiDurableBinding, model: ModelRef, guard: Guard = unguarded) =>
      use(
        binding,
        ({ conversation }, storage) =>
          conversation.commit(async (tx) => {
            const current = await tx.doc(AgentDoc, conversation.id);
            if (
              model.provider === current.model?.provider &&
              model.modelId === current.model.modelId
            )
              return;
            if (resolveModel(model) === undefined)
              throw new HostError({ code: "model-unavailable" });
            assertAdmitting(storage, binding.conversationId);
            const live = await tx.doc(LiveDoc, conversation.id);
            if (live.run || live.compactions?.length) throw new HostError({ code: "session-busy" });
            guard();
            await configure(tx, conversation.id, { model });
          }, context),
        guard,
      ),
    submit: (
      binding: PiDurableBinding,
      input: PiDurableInput,
      guard: Guard = unguarded,
      admission: "open" | "existing-work-only" = "open",
      authorize: Guard = unguarded,
      policy?: PiDurableExecutionPolicy,
      instructions?: InstructionRevision,
      attachedMessageDigest?: string,
      steerSeal?: PiDurableSteerSeal,
    ) =>
      use(
        binding,
        async ({ conversation, harness, instanceId }, storage) => {
          if (steerSeal !== undefined && !currentRunOnly) {
            throw new HostError({ code: "unsupported-operation" });
          }
          const fingerprint = admissionFingerprint(instanceId, binding, input);
          const attachedMessageFingerprint =
            attachedMessageDigest === undefined
              ? undefined
              : admissionFingerprint(instanceId, binding, input, attachedMessageDigest);
          const lookup = (tx: Tx) =>
            lookupNativeAdmission(
              tx,
              conversation,
              input.identity.deliveryId,
              attachedMessageFingerprint ?? fingerprint,
            );
          const allowNewWork = admission === "open";
          const authorizeAdmission = (model: ModelRef | undefined) => {
            guard();
            if (!allowNewWork) throw new HostError({ code: "replacement-blocked" });
            authorize();
            storage.execution?.authorize(binding.conversationId, policy);
            if (
              runtime.configuration !== undefined &&
              input.mode === "start" &&
              instructions === undefined
            ) {
              throw new HostError({ code: "instruction-unavailable" });
            }
            assertAdmitting(storage, binding.conversationId);
            if (input.mode === "steer" && input.model !== undefined) {
              throw new HostError({ code: "session-busy" });
            }
            if (resolveModel(model) === undefined)
              throw new HostError({ code: "model-unavailable" });
          };
          let content: UserInput | undefined;
          if (input.attachments?.length && allowNewWork) {
            const previous = await conversation.commit(lookup, context);
            if (previous === undefined) {
              const model =
                input.model ?? (await harness.snapshot(AgentDoc, conversation.id, context))?.model;
              authorizeAdmission(model);
              if (runtime.images === undefined)
                throw new HostError({ code: "attachment-unsupported" });
              content = await runtime.images.prepareContent(input, resolveModel(model));
            }
          }
          await conversation.commit(async (tx) => {
            const current = await tx.doc(AgentDoc, conversation.id);
            const model = input.model ?? current.model;
            const admitted = await admitNativeInput(
              tx,
              conversation,
              input,
              {
                fingerprint,
                ...(attachedMessageFingerprint === undefined ? {} : { attachedMessageFingerprint }),
              },
              () => authorizeAdmission(model),
              content,
              instructions,
              steerSeal === undefined ? undefined : { binding, steerSeal },
            );
            if (admitted && input.model !== undefined) {
              await configure(tx, conversation.id, { model: input.model });
            }
          }, context);
          const receipt = await conversation.commit(lookup, context);
          if (receipt === undefined) throw new HostError({ code: "session-failed" });
          return receipt;
        },
        guard,
      ),
    stageToolImage: (
      binding: PiDurableBinding,
      entryId: number,
      imageIndex: number,
      attachmentId: string,
      guard: Guard = unguarded,
    ) =>
      use(
        binding,
        async ({ conversation }) => {
          if (runtime.images === undefined) throw new HostError({ code: "unsupported-operation" });
          if (imageIndex >= 16) throw new HostError({ code: "attachment-missing" });
          const entry = await conversation.commit((tx) => tx.entry(entryId as EntryId), context);
          if (
            entry === undefined ||
            entry.conversationId !== conversation.id ||
            !ToolResultEntry.is(entry)
          ) {
            throw new HostError({ code: "attachment-missing" });
          }
          const result = entry.model?.[0];
          if (result?.role !== "toolResult") throw new HostError({ code: "attachment-missing" });
          const block = result.content[imageIndex];
          if (block?.type !== "image") throw new HostError({ code: "attachment-missing" });
          const preceding = result.content
            .slice(0, imageIndex)
            .filter((item) => item.type === "image");
          guard();
          return runtime.images.stageToolImage(attachmentId, block, guard, preceding);
        },
        guard,
      ),
    lookupAdmission: (
      binding: PiDurableBinding,
      deliveryId: string,
      fingerprint: string,
      guard: Guard = unguarded,
    ) =>
      use(
        binding,
        ({ conversation }) =>
          conversation.commit(
            (tx) => lookupNativeAdmission(tx, conversation, deliveryId, fingerprint),
            context,
          ),
        guard,
      ),
    lookupProtectedSteer: (binding: PiDurableBinding, key: PiDurableAdmissionKey, guard: Guard) =>
      use(
        binding,
        ({ conversation }) => {
          if (!currentRunOnly) throw new HostError({ code: "unsupported-operation" });
          return conversation.commit(
            (tx) => lookupProtectedSteer(tx, conversation, binding, key),
            context,
          );
        },
        guard,
      ),
    submitProtectedSteer: (
      binding: PiDurableBinding,
      steer: PiDurableProtectedSteer,
      guard: Guard,
      admission: "open" | "existing-work-only",
      authorizeModel: Guard,
      policy?: PiDurableExecutionPolicy,
    ) =>
      use(
        binding,
        async ({ conversation, instanceId }, storage) => {
          if (!currentRunOnly) throw new HostError({ code: "unsupported-operation" });
          const fingerprint = protectedSteerFingerprint(instanceId, binding, steer);
          await conversation.commit(async (tx) => {
            const current = await tx.doc(AgentDoc, conversation.id);
            return admitProtectedSteer(
              tx,
              conversation,
              binding,
              steer,
              fingerprint,
              () => {
                guard();
                if (admission !== "open") throw new HostError({ code: "replacement-blocked" });
                assertAdmitting(storage, binding.conversationId);
              },
              () => {
                authorizeModel();
                storage.execution?.authorize(binding.conversationId, policy);
                if (resolveModel(current.model) === undefined) {
                  throw new HostError({ code: "model-unavailable" });
                }
              },
            );
          }, context);
          const proof = await conversation.commit(
            (tx) =>
              lookupProtectedSteer(tx, conversation, binding, {
                deliveryId: steer.identity.deliveryId,
                fingerprint,
              }),
            context,
          );
          if (proof === null) throw new HostError({ code: "session-failed" });
          return proof;
        },
        guard,
      ),
    abort: (binding: PiDurableBinding, background = false, guard: Guard = unguarded) =>
      use(
        binding,
        ({ conversation }, storage) => {
          assertReady(storage);
          return conversation.abort(context, { background });
        },
        guard,
      ),
    prepareBoundAbort: (
      binding: PiDurableBinding,
      deliveryId: string,
      background: boolean,
      guard: Guard = unguarded,
    ) =>
      use(
        binding,
        async ({ conversation }, storage) => {
          assertReady(storage);
          const previous = storage.aborts.get(binding.conversationId);
          if (previous?.deliveryId === deliveryId && (!background || previous.background))
            return previous;
          const owned = await conversation.commit(
            (tx) => ownsNativeWork(tx, conversation, deliveryId, background),
            context,
          );
          if (!owned) return undefined;
          guard();
          const finished = Promise.withResolvers<void>();
          let started = false;
          const abort: BoundAbort = {
            deliveryId,
            background,
            finished: finished.promise,
            start() {
              if (started) return;
              started = true;
              void (async () => {
                try {
                  await conversation.abort(context, { background });
                  await previous?.finished;
                  finished.resolve();
                } catch (cause) {
                  await previous?.finished.catch(unguarded);
                  finished.reject(cause);
                }
              })();
            },
          };
          storage.aborts.set(binding.conversationId, abort);
          const releaseFence = () => {
            if (storage.aborts.get(binding.conversationId) !== abort) return;
            storage.aborts.delete(binding.conversationId);
            const slot = slots.get(binding.storageId);
            if (slot !== undefined && closing === undefined && !storage.bound.size) {
              void enqueue(binding.storageId, slot, () => closeIfIdle(slot, storage)).catch(
                unguarded,
              );
            }
          };
          void finished.promise.then(releaseFence, releaseFence);
          return abort;
        },
        guard,
      ),
    lookupMaintenance: (
      binding: PiDurableBinding,
      deliveryId: string,
      fingerprint: string,
      guard: Guard = unguarded,
    ) =>
      use(
        binding,
        ({ conversation }) =>
          conversation.commit(
            (tx) => lookupNativeMaintenance(tx, conversation, deliveryId, fingerprint),
            context,
          ),
        guard,
      ),
    admitCompaction: (
      binding: PiDurableBinding,
      input: PiDurableMaintenanceInput,
      guard: Guard = unguarded,
      admission: "open" | "existing-work-only" = "open",
      authorize: Guard = unguarded,
      policy?: PiDurableExecutionPolicy,
    ) =>
      use(
        binding,
        async ({ conversation, harness }, storage) => {
          const { admitted, taskId, afterEntry } = await conversation.commit(async (tx) => {
            const result = await admitNativeCompaction(tx, conversation, input, () => {
              guard();
              if (admission !== "open") throw new HostError({ code: "replacement-blocked" });
              authorize();
              storage.execution?.authorize(binding.conversationId, policy);
              assertAdmitting(storage, binding.conversationId);
              if (resolveModel(input.model) === undefined)
                throw new HostError({ code: "model-unavailable" });
            });
            if (result.admitted) await configure(tx, conversation.id, { model: input.model });
            return result;
          }, context);
          if (admitted) harness.resume();
          return { taskId, afterEntry };
        },
        guard,
      ),
    compact: (
      binding: PiDurableBinding,
      instructions?: string,
      guard: Guard = unguarded,
      policy?: PiDurableExecutionPolicy,
    ) =>
      use(
        binding,
        async ({ conversation, harness }, storage) => {
          assertAdmitting(storage, binding.conversationId);
          storage.execution?.authorize(binding.conversationId, policy);
          const live = await harness.snapshot(LiveDoc, conversation.id, context);
          if (live?.run || live?.compactions?.length) throw new HostError({ code: "session-busy" });
          const model = (await harness.snapshot(AgentDoc, conversation.id, context))?.model;
          if (resolveModel(model) === undefined) throw new HostError({ code: "model-unavailable" });
          guard();
          return conversation.compact(instructions, context);
        },
        guard,
      ),
    resume: (binding: PiDurableBinding, guard: Guard = unguarded) =>
      use(
        binding,
        async (session, storage) => {
          if (!storage.requiresResume) return false;
          const { harness } = session;
          const inspection = await harness.inspect(context);
          const affected = new Set([
            ...inspection.tasks.map(({ record }) => record.conversationId),
            ...inspection.submissions.map(({ conversationId }) => conversationId),
          ]);
          if (!affected.has(session.conversation.id)) return false;
          for (const id of affected) {
            const conversation = await harness.conversation(id, context);
            if (conversation === undefined) throw new HostError({ code: "binding-missing" });
            const needsModel = inspection.tasks.some(
              ({ record }) =>
                record.conversationId === id &&
                (record.kind === GenerationTask.definition.name ||
                  record.kind === CompactionTask.definition.name),
            );
            if (needsModel) {
              const model = (await harness.snapshot(AgentDoc, id, context))?.model;
              if (resolveModel(model) === undefined)
                throw new HostError({ code: "model-unavailable" });
            }
          }
          guard();
          harness.resume();
          storage.requiresResume = false;
          notify();
          return true;
        },
        guard,
      ),
    counts() {
      const counts = { active: 0, background: 0, parked: 0 };
      for (const { storage } of slots.values()) {
        if (storage === undefined || storage.requiresResume) continue;
        const work = workCounts(storage.graph.value);
        counts.active += work.active;
        counts.background += work.background;
        counts.parked += work.parked;
      }
      return counts;
    },
    subscribe(change: () => void) {
      listeners.add(change);
      return () => {
        listeners.delete(change);
      };
    },
    interruptAndClose,
  };
}
