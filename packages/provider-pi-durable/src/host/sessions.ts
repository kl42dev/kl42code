// @effect-diagnostics nodeBuiltinImport:off -- the lease holder opens local Pi SQLite storage.
import * as NodeFS from "node:fs";
import {
  AgentDoc,
  configure,
  Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type Conversation,
  type ConversationId,
  type HarnessOptions,
  type ModelRef,
  type Storage as NativeStorage,
  type TaskGraph,
  type TaskGraphWatch,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  PiDurableRuntime,
  type PiDurableBinding,
  type PiDurableInput,
  type PiDurableWorkCounts,
} from "@t3tools/contracts/piDurableHost";
import * as Schema from "effect/Schema";

import {
  checkPrivateFile,
  ensureLeaseFile,
  readPrivateFile,
  resolveSessionPaths,
  writePrivateFile,
} from "../paths.ts";
import { HostError, sameRuntimePin } from "../protocol/management.ts";
import { admitNativeInput, lookupNativeAdmission, nativeThreadId } from "./nativeBinding.ts";
import type { acquireHostOwnership } from "./ownership.ts";

const StorageRecord = Schema.Struct({
  version: Schema.Literal(1),
  state: Schema.Literals(["creating", "ready"]),
  instanceId: Schema.String,
  storageId: Schema.String,
  writer: PiDurableRuntime,
});
const decodeStorage = Schema.decodeUnknownSync(Schema.fromJsonString(StorageRecord));
type Owner = Pick<ReturnType<typeof acquireHostOwnership>, "paths" | "record">;
type Context = Parameters<Harness["inspect"]>[0];
type Guard = () => void;
const unguarded = () => {};

export interface NativeRuntime {
  readonly context: Context;
  readonly options: HarnessOptions;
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

interface Storage {
  readonly harness: Harness;
  readonly db: NativeStorage;
  readonly graph: TaskGraphWatch;
  readonly bound: Set<number>;
  requiresResume: boolean;
}

interface Slot {
  tail: Promise<void>;
  pending: number;
  storage?: Storage | undefined;
  opening?: Promise<Storage> | undefined;
}

function prepareDatabase(owner: Owner, storageId: string, create: boolean) {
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
    const previous = metadata.writer;
    if (
      previous.piDurableVersion !== writer.piDurableVersion ||
      previous.storage.format !== writer.storage.format ||
      previous.storage.writer !== writer.storage.writer ||
      !sameRuntimePin(previous.pin, writer.pin)
    ) {
      throw new HostError({ code: "incompatible-storage" });
    }
  }
  const creating = metadata.state === "creating";
  const file = checkPrivateFile(paths.database);
  for (const suffix of ["-wal", "-shm", "-journal"]) checkPrivateFile(paths.database + suffix);
  if (creating && create) ensureLeaseFile(paths.database);
  else if (creating || !file?.size) throw new HostError({ code: "binding-missing" });
  return {
    database: paths.database,
    creating,
    finishCreation: () =>
      writePrivateFile(paths.metadata, JSON.stringify({ ...metadata, state: "ready" })),
  };
}

function workCounts(graph: TaskGraph, paused: boolean): PiDurableWorkCounts {
  const counts = { active: 0, background: 0, parked: 0 };
  for (const task of Object.values(graph.tasks)) {
    if (
      paused ||
      task.blocked ||
      (task.state.status === "sleeping" && task.state.until === undefined)
    ) {
      counts.parked++;
    } else if (task.background) counts.background++;
    else counts.active++;
  }
  if (paused && counts.parked === 0) counts.parked = 1;
  return counts;
}

export function makeNativeSessions(owner: Owner, runtime: NativeRuntime) {
  const { context, options } = runtime;
  const slots = new Map<string, Slot>();
  const listeners = new Set<() => void>();
  let closing: Promise<void> | undefined;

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

  async function closeStorage(slot: Slot, storage: Storage) {
    await storage.graph.stop();
    await storage.harness.close(context);
    slot.storage = undefined;
    slot.opening = undefined;
    notify();
  }

  async function closeIfIdle(slot: Slot, storage: Storage) {
    if (slot.storage !== storage || storage.bound.size || storage.requiresResume) return;
    const { tasks, submissions } = await storage.harness.inspect(context);
    if (tasks.length || submissions.length) return;
    await closeStorage(slot, storage);
  }

  async function openStorage(storageId: string, slot: Slot, create: boolean): Promise<Storage> {
    const files = prepareDatabase(owner, storageId, create);
    const db = await openNodeSqliteStorage(files.database);
    const { settings } = options;
    let harness: Harness | undefined;
    try {
      harness = await Harness.open(
        db,
        {
          ...options,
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
        db,
        graph,
        bound: new Set<number>(),
        requiresResume: tasks.length > 0 || submissions.length > 0,
      };
      slot.storage = storage;
      graph.start(async (call) => {
        if (call.kind !== "value") return;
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

  async function bind(binding: PiDurableBinding, create: boolean, guard: Guard) {
    if (closing) throw new HostError({ code: "stopping" });
    const { storageId, conversationId } = binding;
    const slot = slots.get(storageId) ?? { tail: Promise.resolve(), pending: 0 };
    slots.set(storageId, slot);
    return enqueue(storageId, slot, async () => {
      guard();
      slot.opening ??= openStorage(storageId, slot, create).catch((cause) => {
        slot.opening = undefined;
        throw cause;
      });
      const storage = await slot.opening;
      try {
        const conversation = await storage.harness.conversation(
          conversationId as ConversationId,
          context,
        );
        if (conversation === undefined) throw new HostError({ code: "binding-missing" });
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

  function acceptsModel(model: ModelRef | undefined) {
    const models = typeof options.models === "function" ? options.models() : options.models;
    return model !== undefined && models.getModel(model.provider, model.modelId) !== undefined;
  }

  function assertReady(storage: Storage) {
    if (storage.requiresResume) throw new HostError({ code: "resume-required" });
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
    ).then((results) => {
      const failure = results.find((result) => result.status === "rejected");
      if (failure !== undefined) throw failure.reason;
    });
    return closing;
  }

  return {
    create: (storageId: string, guard: Guard = unguarded) =>
      bind({ storageId, conversationId: ROOT_CONVERSATION_ID }, true, guard),
    open: (binding: PiDurableBinding, guard: Guard = unguarded) => bind(binding, false, guard),
    async release(binding: PiDurableBinding) {
      const slot = slots.get(binding.storageId);
      if (slot === undefined) return;
      await enqueue(binding.storageId, slot, async () => {
        const storage = slot.storage;
        if (storage === undefined) return;
        storage.bound.delete(binding.conversationId);
        await closeIfIdle(slot, storage);
      });
    },
    withSession: <T>(binding: PiDurableBinding, run: (session: NativeSession) => T | Promise<T>) =>
      use(binding, run),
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
            if (!acceptsModel(model)) throw new HostError({ code: "model-unavailable" });
            assertReady(storage);
            const live = await tx.doc(LiveDoc, conversation.id);
            if (live.run || live.compactions?.length) throw new HostError({ code: "session-busy" });
            guard();
            await configure(tx, conversation.id, { model });
          }, context),
        guard,
      ),
    submit: (binding: PiDurableBinding, input: PiDurableInput, guard: Guard = unguarded) =>
      use(
        binding,
        async ({ conversation, harness, instanceId }, storage) => {
          const model = (await harness.snapshot(AgentDoc, conversation.id, context))?.model;
          await conversation.commit(
            (tx) =>
              admitNativeInput(tx, conversation, binding, instanceId, input, () => {
                guard();
                assertReady(storage);
                if (!acceptsModel(model)) throw new HostError({ code: "model-unavailable" });
              }),
            context,
          );
          const receipt = await conversation.commit(
            (tx) => lookupNativeAdmission(tx, conversation, input.identity.deliveryId),
            context,
          );
          if (receipt === undefined) throw new HostError({ code: "session-failed" });
          return receipt;
        },
        guard,
      ),
    lookupAdmission: (binding: PiDurableBinding, deliveryId: string) =>
      use(binding, ({ conversation }) =>
        conversation.commit((tx) => lookupNativeAdmission(tx, conversation, deliveryId), context),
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
    compact: (binding: PiDurableBinding, instructions?: string, guard: Guard = unguarded) =>
      use(
        binding,
        async ({ conversation, harness }, storage) => {
          assertReady(storage);
          const live = await harness.snapshot(LiveDoc, conversation.id, context);
          if (live?.run || live?.compactions?.length) throw new HostError({ code: "session-busy" });
          const model = (await harness.snapshot(AgentDoc, conversation.id, context))?.model;
          if (!acceptsModel(model)) throw new HostError({ code: "model-unavailable" });
          guard();
          return conversation.compact(instructions, context);
        },
        guard,
      ),
    resume: (binding: PiDurableBinding, guard: Guard = unguarded) =>
      use(
        binding,
        async ({ conversation, harness }, storage) => {
          if (!storage.requiresResume) return false;
          const model = (await harness.snapshot(AgentDoc, conversation.id, context))?.model;
          if (!acceptsModel(model)) throw new HostError({ code: "model-unavailable" });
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
        if (storage === undefined) continue;
        const work = workCounts(storage.graph.value, storage.requiresResume);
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
