// @effect-diagnostics nodeBuiltinImport:off -- real file-backed Pi storage, T3 intake and catalog files in a disposable directory.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { defineTool, InboxDoc, type TaskId } from "@earendil-works/pi-durable";
import { factoryTargetOf } from "@t3tools/contracts/factoryProtocol";
import { expect, it } from "vite-plus/test";

import { importFromPin } from "../host/pinnedPackage.ts";
import { offlineRuntime } from "../testkit/nativeFixture.ts";
import {
  openFactoryCatalog,
  readFactoryCatalogMark,
  recordFactoryObservation,
  type FactoryCatalogOwner,
  type FactoryDeliveryGate,
  type FactoryNativeCheck,
  type FactoryNativeRequest,
  type FactoryNativeWriter,
  type FactoryReceiptClaim,
  type FactorySavedInput,
} from "./FactoryCatalog.ts";
import { controlProof, type ControlContinuity, type ControlMark } from "./FactoryControlProof.ts";
import {
  openDispatchGate,
  syntheticModelGrants,
  type Consumption,
  type ConsumptionStore,
  type DispatchAttempt,
  type DispatchGate,
  type DispatchGrant,
  type FactoryToolApi,
} from "./FactoryDispatch.ts";
import type { NativeSlot } from "./FactoryPhaseIdentity.ts";
import {
  openFactoryNativeSession,
  type FactoryNativeSession,
  type FactoryPromptInput,
  type FactorySanitizedReport,
  type FactorySessionOptions,
  type FactorySessionTool,
} from "./FactorySession.ts";
import type { InterruptedRun } from "./NativeRelease.ts";
import { openPlacementControl, type PlacementControl } from "./PlacementFence.ts";
import { bindingOf, HISTORY_LIMIT, t3 } from "./placementScenarios.fixture.ts";

const instanceId = "instance-1";
const STORAGE = "storage-1";
const STORE = "store-1";
const sha = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
type Runtime = Awaited<ReturnType<typeof offlineRuntime>>;
type Script = Parameters<typeof offlineRuntime>[0];
type Step = Extract<Script[number], (...args: never[]) => unknown>;
type Transcript = Parameters<Step>[0];
type Transport = FactorySessionOptions["transport"];
type Context = Runtime["context"];

const SESSION_KEYS = [
  "advanceAfterFailure",
  "attribute",
  "attributeRun",
  "close",
  "conversationIdle",
  "deliver",
  "getTask",
  "inspect",
  "lookup",
  "recoverInterrupted",
  "releaseQueued",
  "resume",
  "seedFromSurvey",
  "settleHeld",
  "storageId",
  "survey",
  "waitForIdle",
];
const HIDDEN = [
  "harness",
  "storage",
  "registry",
  "models",
  "telemetry",
  "attach",
  "conversation",
  "commit",
  "tx",
  "db",
  "pairedStorage",
];
const TOOL_API_KEYS = [
  "callId",
  "checkpoint",
  "conversationId",
  "details",
  "diagnostic",
  "env",
  "now",
  "output",
  "outputWindow",
  "retainedOutput",
  "taskId",
  "wake",
];

const TOOL_MODES = ["surface", "handoff", "sleep", "subclass", "thenable"] as const;

/** T3's current history of this instance, read as the daemon reads it; every observation must be continuous. */
function observe(intake: string, storeIncarnation: string, prior: ControlMark | null) {
  using db = new NodeSqlite.DatabaseSync(intake, { readOnly: true });
  db.exec("BEGIN");
  const seen = controlProof(db, storeIncarnation).continuityOf(instanceId, prior, HISTORY_LIMIT);
  if (seen.outcome !== "continuous") throw new Error(`Unobservable fixture: ${seen.outcome}`);
  return seen;
}

/** The daemon's consumption store, in memory: a test restarts it with its gate. */
function memoryStore(): ConsumptionStore {
  const consumed = new Map<string, Consumption>();
  let staged: Consumption | undefined;
  return {
    stage(record) {
      if (consumed.has(record.attemptId)) return "consumed";
      staged = record;
      return "staged";
    },
    commit() {
      if (staged !== undefined) consumed.set(staged.attemptId, staged);
      staged = undefined;
    },
    rollback() {
      staged = undefined;
    },
    find: (attemptId) => consumed.get(attemptId),
  };
}

// Each request's abort signal by the transcript its script step receives.
const signals = new WeakMap<object, AbortSignal>();
const aborted = (transcript: Transcript) =>
  new Promise<void>((resolve) =>
    signals.get(transcript)?.addEventListener("abort", () => resolve()),
  );

/** The offline faux provider itself as the transport: it starts its request before it returns. */
async function fauxTransport(runtime: Runtime, started: () => void): Promise<Transport> {
  const provider = runtime.options.models.getProvider(runtime.model.provider)!;
  const { normalizeContext } = (await importFromPin(
    "@earendil-works/pi-ai",
    "dist/utils/transcript.js",
  )) as {
    normalizeContext: (
      context: Parameters<Transport>[1],
    ) => Parameters<typeof provider.streamSimple>[1];
  };
  return (model, context, options) => {
    started();
    const transcript = normalizeContext(context);
    if (options?.signal !== undefined) signals.set(transcript, options.signal);
    return provider.streamSimple(model, transcript, options);
  };
}

/** The synthetic request IDs of the user messages one model request carried, in order. */
const sentUsers = (transcript: Transcript) =>
  transcript.messages.flatMap((message) =>
    message.role === "user"
      ? [/Synthetic text ([\w-]+)/.exec(JSON.stringify(message.content))![1]!]
      : [],
  );
const toolResults = (transcript: Transcript) =>
  transcript.messages.filter((message) => message.role === "toolResult");

/**
 * Real Pi Durable storage on a file opened only through the session capsule, under a real v2 T3 intake whose owner
 * `lease-n` the catalog observed before adoption; a faux model behind a real dispatch gate whose every model attempt T3
 * assigns by exact slot, and a clock that only moves when a test moves it.
 */
async function makeWorld(
  script: Script,
  options: {
    readonly settings?: FactorySessionOptions["settings"];
    readonly retry?: boolean;
  } = {},
) {
  const temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "f-session-"));
  const runtime = await offlineRuntime(script, {
    enabled: options.retry ?? true,
    baseDelayMs: 1000,
  });
  const { context } = runtime;
  let started = 0;
  const transport = await fauxTransport(runtime, () => started++);
  const intake = NodePath.join(temp.path, "intake.sqlite");
  const catalogPath = NodePath.join(temp.path, "catalog.sqlite");
  await t3(intake, "accept", "seed", instanceId);
  const storeIncarnation = bindingOf(intake, instanceId).storeIncarnation;
  const owners = new Map<
    number,
    { control: PlacementControl; pre: ControlContinuity; fresh: boolean }
  >();
  const controls: PlacementControl[] = [];
  const catalogs: Array<{ close(): void }> = [];
  const sessions: FactoryNativeSession[] = [];
  let owner = 0;
  const adopt = async (ordinal = owner + 1, { ready = true, generation = 0 } = {}) => {
    const scope = { path: catalogPath, instanceId, intakeIncarnation: storeIncarnation };
    const stored = readFactoryCatalogMark({ ...scope, holdsLease: () => true });
    const pre = observe(intake, storeIncarnation, stored);
    recordFactoryObservation({
      ...scope,
      holdsLease: () => true,
      create: stored === null,
      observation: pre,
    });
    const adopted = await t3(intake, "adopt", `lease-${ordinal}`, instanceId);
    if (adopted.outcome === "failed") throw new Error("T3 refused the fixture adoption");
    if (ready && (await t3(intake, "ready", STORAGE, instanceId)).outcome !== "ready")
      throw new Error("T3 refused the fixture readiness");
    const control = openPlacementControl({
      ...bindingOf(intake, instanceId, generation, { check: () => "held" }, STORAGE),
      observed: pre.latest,
    });
    controls.push(control);
    owners.set(ordinal, { control, pre, fresh: true });
    owner = ordinal;
  };
  await adopt(1);
  const control = () => owners.get(owner)!.control;

  // T3's assignments: every model slot a run reaches gets its own attempt and grant, recorded in order.
  const grants = new Map<string, DispatchGrant>();
  const slots: NativeSlot[] = [];
  const grant = (sent: DispatchAttempt) => {
    const { generation } = control();
    grants.set(sent.attemptId, {
      ...sent,
      workerId: "worker-1",
      epoch: control().ownerEpoch,
      storeId: STORE,
      instanceId,
      generation,
      expiresAt: 1_000,
      revoked: false,
    });
    return sent;
  };
  const modelAttempt = (slot: NativeSlot): DispatchAttempt => {
    const target = factoryTargetOf(slot);
    return { attemptId: `model:${target}`, receiptId: "receipt-model", kind: "model", target };
  };
  const openGate = () =>
    openDispatchGate({
      control: control(),
      store: memoryStore(),
      owner: { workerId: "worker-1", epoch: control().ownerEpoch, storeId: STORE },
      grant: (attemptId) => grants.get(attemptId),
      worker: syntheticModelGrants,
      now: () => 0,
    });
  const base = (gate: DispatchGate, path = NodePath.join(temp.path, "native.sqlite")) =>
    ({
      path,
      control: control(),
      storageId: STORAGE,
      storeIncarnation,
      instanceId,
      gate,
      getModel: (provider, id) => runtime.options.models.getModel(provider, id),
      transport,
      assigned: (slot) => {
        slots.push(slot);
        return grant(modelAttempt(slot));
      },
      agent: { model: runtime.model },
      scan: { pageSize: 1, maxPages: 256 },
      context,
      settings: options.settings ?? { ...runtime.options.settings, followUpMode: "all" },
      now: () => 0,
      setTimer: () => () => {},
    }) satisfies FactorySessionOptions;
  /** Opens the native store through the capsule alone, with a fresh gate of the current owner. */
  const openSession = async (
    change: (options: ReturnType<typeof base>) => FactorySessionOptions = (options) => options,
  ) => {
    const gate = openGate();
    const session = await openFactoryNativeSession(change(base(gate)));
    sessions.push(session);
    return { session, gate };
  };

  const claims = new Map<string, FactoryReceiptClaim>();
  /** The catalog of owner `epoch`, whose writer is exactly what the caller passes: here, a session. */
  const catalog = (writer: FactoryNativeWriter, epoch = owner) => {
    const adopted = owners.get(epoch)!;
    const self: FactoryCatalogOwner = {
      epoch,
      leaseEpoch: `lease-${epoch}`,
      intakeIncarnation: storeIncarnation,
      holdsLease: () => true,
    };
    const scope = { path: catalogPath, instanceId, intakeIncarnation: storeIncarnation };
    let pre = adopted.pre;
    let post: ControlContinuity = adopted.control.opened;
    if (adopted.fresh) adopted.fresh = false;
    else {
      pre = observe(
        intake,
        storeIncarnation,
        readFactoryCatalogMark({ ...scope, holdsLease: () => true }),
      );
      recordFactoryObservation({ ...scope, holdsLease: () => true, observation: pre });
      post = observe(intake, storeIncarnation, pre.latest);
    }
    const handle = openFactoryCatalog({
      path: catalogPath,
      instanceId,
      owner: self,
      writer,
      pre,
      post,
    });
    catalogs.push(handle);
    const claimOf = (saved: FactorySavedInput) => {
      if (!claims.has(saved.receiptId))
        claims.set(saved.receiptId, {
          claimOwner: { storeIncarnation, instanceId, epoch: self.leaseEpoch, ordinal: epoch },
          disposition: { receiptId: saved.receiptId, sequence: saved.sequence, state: "claimed" },
        });
      return claims.get(saved.receiptId)!;
    };
    return { ...handle, claimOf };
  };
  return {
    runtime,
    context,
    intake,
    storeIncarnation,
    adopt,
    owner: () => owner,
    control,
    grant,
    grants,
    slots,
    modelAttempt,
    started: () => started,
    openGate,
    base,
    openSession,
    catalog,
    path: (name: string) => NodePath.join(temp.path, name),
    [Symbol.asyncDispose]: async () => {
      for (const handle of catalogs) handle.close();
      for (const session of sessions) await session.close();
      for (const owned of controls) owned.close();
      temp.remove();
    },
  };
}
type World = Awaited<ReturnType<typeof makeWorld>>;

/** A direct writer request for `deliveryId` in `conversationId`, for a store that admits any input. */
const request = (deliveryId: string, conversationId = "logical-main"): FactoryNativeRequest => ({
  proof: {
    scope: "t3-factory-delivery-v2",
    target: {
      storageId: STORAGE,
      instanceId,
      factoryId: "factory-a",
      role: "main",
      reservationId: "main",
      conversationId,
    },
    revisionId: "rev-a1",
    deliveryId,
    receiptId: `receipt-${deliveryId}`,
    requestKey: `t3f:${deliveryId}`,
    digest: sha(deliveryId),
  },
  delivery: "followUp",
  body: `Synthetic text ${deliveryId}`,
  attachments: [],
});
/** The catalog's side of a direct delivery, reduced to target and proof equality. */
function check(expected: FactoryNativeRequest): FactoryNativeCheck {
  let boundId: unknown;
  return {
    guard(binding) {
      if (binding === undefined) return;
      boundId = (binding as { nativeConversationId: unknown }).nativeConversationId;
    },
    prove(record) {
      const value = record as Record<string, unknown>;
      if (
        value.nativeConversationId !== boundId ||
        JSON.stringify(value.proof) !== JSON.stringify(expected.proof)
      )
        throw new Error("Unproven fixture record");
      return value;
    },
  };
}
const deliver = (session: FactoryNativeSession, name: string, conversationId?: string) => {
  const sent = request(name, conversationId);
  return session.deliver(sent, check(sent));
};

/** "ok", or the refusal reason a call failed with; a failed Session rejects with the refusal that failed it. */
const attempt = async (run: () => unknown) => {
  try {
    await run();
    return "ok";
  } catch (error) {
    const failed = error as { reason?: string; cause?: { reason?: string }; message?: string };
    return failed.reason ?? failed.cause?.reason ?? failed.message ?? "failed";
  }
};
const isDeepFrozen = (value: unknown): boolean =>
  typeof value !== "object" ||
  value === null ||
  (Object.isFrozen(value) &&
    Reflect.ownKeys(value).every((key) => isDeepFrozen(Reflect.get(value, key))));

/** One gated `probe` tool: each call is its own tool attempt, granted unless `refused` says otherwise. */
function probe(
  world: Pick<World, "grant">,
  transport: (api: FactoryToolApi, call: number) => unknown,
  refused: (call: number) => boolean = () => false,
) {
  let calls = 0;
  const identified: number[] = [];
  const spec = defineTool({
    name: "probe",
    description: "Offline fixture only",
    parameters: { type: "object", properties: {} },
    replay: "safe",
    prepareArguments: () => {
      throw new Error("ungated prepareArguments");
    },
    execute: () => Promise.reject(new Error("ungated execute")),
    cancel: () => Promise.reject(new Error("ungated cancel")),
  });
  return {
    identified,
    tool: {
      tool: spec,
      identify: ({ taskId, callId }: { taskId: number; callId: string }) => {
        const call = ++calls;
        identified.push(call);
        const sent: DispatchAttempt = {
          attemptId: `tool:${taskId}:${callId}`,
          receiptId: "receipt-tool",
          kind: "tool",
          target: `tool/${taskId}/${callId}`,
        };
        return refused(call) ? sent : world.grant(sent);
      },
      transport: ((_args, api) =>
        transport(api, calls) as ReturnType<
          FactorySessionTool["transport"]
        >) satisfies FactorySessionTool["transport"],
    },
  };
}

it("returns a frozen closed capability surface whose every snapshot is a deep-frozen copy", async () => {
  const cut = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  await using world = await makeWorld([
    async () => {
      entered.resolve();
      await cut.promise;
      return "answer X";
    },
  ]);
  let { session } = await world.openSession((options) => ({ ...options, inputs: "any" }));
  expect({
    frozen: Object.isFrozen(session),
    prototype: Object.getPrototypeOf(session) === Object.prototype,
    keys: Object.getOwnPropertyNames(session).toSorted(),
    symbols: Object.getOwnPropertySymbols(session),
    hidden: HIDDEN.filter((key) => key in session),
    values: Object.values(session).every(
      (value) => typeof value === "function" || value === STORAGE,
    ),
  }).toEqual({
    frozen: true,
    prototype: true,
    keys: SESSION_KEYS,
    symbols: [Symbol.asyncDispose],
    hidden: [],
    values: true,
  });

  await deliver(session, "X");
  await entered.promise;
  const running = await session.inspect();
  const generation = running.tasks.find(({ record }) => record.kind === "pi.generation")!;
  const task = await session.getTask(generation.record.id);
  const mutate = (target: object) =>
    attempt(() => {
      Reflect.set(target, "scheduling", "closing");
      if (Reflect.get(target, "scheduling") === "closing") throw new Error("mutated");
      throw new TypeError("read-only");
    });
  expect({
    inspection: isDeepFrozen(running),
    task: isDeepFrozen(task),
    taskKind: task?.kind,
    copy: task !== undefined && task !== generation.record,
    mutated: await mutate(running),
    again: (await session.inspect()).tasks.length,
  }).toEqual({
    inspection: true,
    task: true,
    taskKind: "pi.generation",
    copy: true,
    mutated: "read-only",
    again: running.tasks.length,
  });
  cut.resolve();
  await session.waitForIdle();
  await session.close();

  ({ session } = await world.openSession((options) => ({ ...options, inputs: "any" })));
  const settled = await session.settleHeld();
  const recovered = await session.recoverInterrupted();
  expect({
    scheduling: (await session.inspect()).scheduling,
    settled: [settled.length, isDeepFrozen(settled)],
    recovered: [recovered.interrupted.length, recovered.parked.length, isDeepFrozen(recovered)],
    missing: await session.getTask(999_999 as TaskId),
  }).toEqual({
    // Nothing was live, so nothing was waited for and scheduling stays paused.
    scheduling: "paused",
    settled: [0, true],
    recovered: [0, 0, true],
    missing: undefined,
  });
});

it("refuses every escape, tampered agent or setting and invalid option before the store exists, and closes what it opened", async () => {
  await using world = await makeWorld([]);
  const gate = world.openGate();
  let count = 0;
  /** Each case opens its own file; a refusal must leave no file behind. */
  const outcome = async (change: (options: FactorySessionOptions) => unknown) => {
    const path = world.path(`case-${++count}.sqlite`);
    const result = await attempt(async () => {
      const session = await openFactoryNativeSession(
        change(world.base(gate, path)) as FactorySessionOptions,
      );
      await session.close();
    });
    return NodeFS.existsSync(path) ? `${result} (created)` : result;
  };
  const inherited = (options: FactorySessionOptions, key: string, value: unknown) =>
    Object.assign(Object.create({ [key]: value }), options);
  const getter = (options: object, key: string, value: unknown) => {
    let reads = 0;
    return Object.defineProperty({ ...options }, key, {
      enumerable: true,
      get: () => (++reads === 1 ? undefined : value),
    });
  };
  const anExtension = { name: "t3.factory.phase-identity" };
  const escapes: Record<string, unknown> = {
    conversationCreated: () => {},
    registry: world.runtime.options.registry,
    models: world.runtime.options.models,
    telemetry: { startSpan: () => {} },
    storage: {},
    harness: {},
  };
  const results: Record<string, unknown> = {
    nonRecord: await outcome(() => null),
    array: await outcome(() => []),
    readOnly: await outcome((options) => ({ ...options, readOnly: true })),
  };
  for (const [key, value] of Object.entries(escapes)) {
    results[`own:${key}`] = await outcome((options) => ({ ...options, [key]: value }));
    results[`inherited:${key}`] = await outcome((options) => inherited(options, key, value));
  }
  results.getter = await outcome((options) =>
    Object.defineProperty({ ...options }, "conversationCreated", {
      enumerable: true,
      get: () => () => {},
    }),
  );
  for (const key of ["extensions", "tools", "modelTools"]) {
    results[`agent:${key}`] = await outcome((options) => ({
      ...options,
      agent: { ...options.agent, [key]: [anExtension] },
    }));
    results[`agent:inherited:${key}`] = await outcome((options) => ({
      ...options,
      agent: inherited(options.agent as FactorySessionOptions, key, [anExtension]),
    }));
    results[`agent:getter:${key}`] = await outcome((options) => ({
      ...options,
      agent: Object.defineProperty({ ...options.agent }, key, { get: () => [anExtension] }),
    }));
  }
  const settings = world.runtime.options.settings;
  Object.assign(results, {
    "agent:nonRecord": await outcome((options) => ({ ...options, agent: "agent" })),
    "settings:extensions": await outcome((options) => ({
      ...options,
      settings: { ...settings, extensions: [] },
    })),
    "settings:inherited": await outcome((options) => ({
      ...options,
      settings: inherited(settings as never, "extensions", []),
    })),
    "settings:getter": await outcome((options) => ({
      ...options,
      settings: Object.defineProperty({ ...settings }, "extensions", { get: () => [] }),
    })),
    "settings:function": await outcome((options) => ({
      ...options,
      settings: () => ({ ...settings, extensions: [] }),
    })),
    "settings:continue": await outcome((options) => ({
      ...options,
      settings: { ...settings, afterFailedRun: "continue" },
    })),
    "settings:withdraw": await outcome((options) => ({
      ...options,
      settings: () => ({ ...settings, afterFailedRun: "withdraw" }),
    })),
    "settings:nonRecord": await outcome((options) => ({ ...options, settings: "keep" })),
    "tools:duplicate": await outcome((options) => {
      const { tool } = probe(world, () => ({}));
      return { ...options, tools: [tool, tool] };
    }),
    "tools:nonArray": await outcome((options) => ({ ...options, tools: {} })),
    "tools:unnamed": await outcome((options) => {
      const { tool } = probe(world, () => ({}));
      return { ...options, tools: [{ ...tool, tool: { ...tool.tool, name: " " } }] };
    }),
    "sections:duplicate": await outcome((options) => ({
      ...options,
      sections: [
        { key: "notes", render: () => "a" },
        { key: "notes", render: () => "b" },
      ],
    })),
    "sections:tag": await outcome((options) => ({
      ...options,
      sections: [{ key: "notes", tag: "yes", render: () => "a" }],
    })),
    "inputs:invalid": await outcome((options) => ({ ...options, inputs: "all" })),
    "control:storeIncarnation": await outcome((options) => ({
      ...options,
      storeIncarnation: "other",
    })),
    "control:instanceId": await outcome((options) => ({ ...options, instanceId: "other" })),
    "control:storageId": await outcome((options) => ({ ...options, storageId: "storage-2" })),
    "scan:zero": await outcome((options) => ({ ...options, scan: { pageSize: 0, maxPages: 1 } })),
    "scan:fraction": await outcome((options) => ({
      ...options,
      scan: { pageSize: 1, maxPages: 1.5 },
    })),
    "scan:overflow": await outcome((options) => ({
      ...options,
      scan: { pageSize: Number.MAX_SAFE_INTEGER, maxPages: 2 },
    })),
    "tools:sparse": await outcome((options) => {
      const sparse: FactorySessionTool[] = [];
      sparse.length = 1;
      return { ...options, tools: sparse };
    }),
    "tools:sparseMixed": await outcome((options) => {
      const { tool } = probe(world, () => ({}));
      const sparse: FactorySessionTool[] = [tool];
      sparse.length = 2;
      return { ...options, tools: sparse };
    }),
    "sections:sparse": await outcome((options) => {
      const sparse: Array<{ key: string; render: () => string }> = [];
      sparse.length = 1;
      return { ...options, sections: sparse };
    }),
    "sections:sparseMixed": await outcome((options) => {
      const sparse: Array<{ key: string; render: () => string }> = [
        { key: "notes", render: () => "a" },
      ];
      sparse.length = 2;
      return { ...options, sections: sparse };
    }),
    "context:plain": await outcome((options) => ({ ...options, context: {} })),
    "context:throwing": await outcome((options) => ({
      ...options,
      context: {
        value: () => {
          throw new Error("ctx-boom");
        },
      },
    })),
    "context:badSignal": await outcome((options) => ({
      ...options,
      context: { value: () => "not-a-signal" },
    })),
    "gate:unnamed": await outcome((options) => ({
      ...options,
      gate: { ...options.gate, storeId: "" },
    })),
    "callback:onReport": await outcome((options) => ({ ...options, onReport: "report" })),
    "callback:env": await outcome((options) => ({ ...options, env: {} })),
    "callback:now": await outcome((options) => ({ ...options, now: 1 })),
    "transport:missing": await outcome((options) => ({ ...options, transport: undefined })),
    identity: await outcome((options) => ({ ...options, identity: "pi" })),
  });
  const refused = Object.fromEntries(Object.keys(results).map((key) => [key, "invalid-control"]));
  expect(results).toEqual(refused);

  // A setting that flips after the capsule's own check refuses inside the Harness open: the store closes and reopens.
  const path = world.path("flipped.sqlite");
  let reads = 0;
  const flipped = await attempt(() =>
    openFactoryNativeSession({
      ...world.base(gate, path),
      settings: () => (++reads === 1 ? settings : { ...settings, extensions: [] }),
    }),
  );
  const sidecars = ["-wal", "-shm"].filter((suffix) => NodeFS.existsSync(path + suffix));
  const reopened = await attempt(async () =>
    (await openFactoryNativeSession(world.base(gate, path))).close(),
  );
  expect({ flipped, reads, sidecars, reopened }).toEqual({
    flipped: "invalid-control",
    reads: 2,
    sidecars: [],
    reopened: "ok",
  });
  const { BACKGROUND_CONTEXT, withCancel } = (await importFromPin(
    "@earendil-works/chord",
    "dist/context/index.js",
  )) as {
    BACKGROUND_CONTEXT: Context;
    withCancel: (context: Context) => { context: Context; cancel: (reason?: unknown) => void };
  };
  const preAborted = withCancel(BACKGROUND_CONTEXT);
  preAborted.cancel(new Error("pre-aborted"));
  expect(await outcome((options) => ({ ...options, context: preAborted.context }))).toBe(
    "pre-aborted",
  );

  // Cancelling the open context after open must not reject close() / asyncDispose() before SQLite finishes closing.
  const closePath = world.path("cancelled-close.sqlite");
  const cancellable = withCancel(BACKGROUND_CONTEXT);
  const closeSession = await openFactoryNativeSession({
    ...world.base(gate, closePath),
    context: cancellable.context,
  });
  cancellable.cancel(new Error("cancelled-after-open"));
  const closeOutcome = await attempt(() => closeSession.close());
  const disposeOutcome = await attempt(() => closeSession[Symbol.asyncDispose]());
  const closeSidecars = ["-wal", "-shm"].filter((suffix) => NodeFS.existsSync(closePath + suffix));
  const closeReopen = await attempt(async () =>
    (await openFactoryNativeSession(world.base(gate, closePath))).close(),
  );
  expect({ closeOutcome, disposeOutcome, closeSidecars, closeReopen }).toEqual({
    closeOutcome: "ok",
    disposeOutcome: "ok",
    closeSidecars: [],
    closeReopen: "ok",
  });

  // A forbidden getter is read once: absent then, it is never read again.
  const once = await outcome((options) => getter(options, "registry", {}));
  expect(once).toBe("ok (created)");
});

it("keeps live settings pinned: a flipped failure policy never starts the kept input, a flipped selection never reaches a model", async () => {
  const failing = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const seen: string[] = [];
  const step: Step = async (transcript, helpers) => {
    const user = sentUsers(transcript).at(-1)!;
    seen.push(user);
    if (user !== "X") return `answer ${user}`;
    entered.resolve();
    await failing.promise;
    return { ...helpers.reply("transient"), stopReason: "error", errorMessage: "overloaded" };
  };
  let flip: object = {};
  await using world = await makeWorld(
    Array.from({ length: 4 }, () => step),
    { retry: false },
  );
  const settings = { ...world.runtime.options.settings, retry: { enabled: false } };
  const reports: FactorySanitizedReport[] = [];
  const { session } = await world.openSession((options) => ({
    ...options,
    inputs: "any",
    settings: () => ({ ...settings, followUpMode: "all" as const, ...flip }),
    onReport: (report) => reports.push(report),
  }));
  await deliver(session, "X");
  await entered.promise;
  await deliver(session, "Y");
  flip = { afterFailedRun: "continue" };
  failing.resolve();
  const afterFailure = await attempt(() => session.waitForIdle());
  flip = { extensions: [] };
  const fresh = await attempt(() => deliver(session, "Z", "logical-other"));
  const idle = await attempt(() => session.waitForIdle());
  const live = await session.inspect();
  expect({
    seen,
    started: world.started(),
    calls: world.runtime.calls(),
    afterFailure,
    fresh,
    idle,
    kept: live.submissions.map(({ requestId, status }) => [requestId, status]),
    tasks: live.tasks.length,
    // Each pinned read refuses; the one the failed run made faults its task instead of moving the queue.
    reports: [...new Set(reports.map(({ kind, errorMessage }) => `${kind}: ${errorMessage}`))],
  }).toEqual({
    seen: ["X"],
    started: 1,
    calls: 1,
    afterFailure: "ok",
    // The faulted run keeps Y but accounts for its conversation, so fresh input elsewhere meets the pinned settings read.
    fresh: "invalid-control",
    idle: "ok",
    kept: [["t3f:Y", "queued"]],
    tasks: 0,
    reports: [
      "host_error: Factory placement refused: invalid-control",
      "task_faulted: Factory placement refused: invalid-control",
    ],
  });
});

it("confines sections, tools, env, reports and caller telemetry inside real gated runs", async () => {
  const prompts = new Map<string, string>();
  const xResults: boolean[] = [];
  const step: Step = (transcript, helpers) => {
    const user = sentUsers(transcript).at(-1)!;
    prompts.set(user, JSON.stringify(transcript));
    const results = toolResults(transcript).length;
    const last = transcript.messages.at(-1);
    if (user === "X" && last?.role === "toolResult") xResults.push(last.isError);
    if (user === "X" && results < TOOL_MODES.length)
      return helpers.reply(helpers.call("probe", {}));
    if (user === "W" && results === 0) return helpers.reply(helpers.call("probe", {}));
    return `answer ${user}`;
  };
  await using world = await makeWorld(Array.from({ length: 24 }, () => step));

  // Sections: what each render receives, and hostile returns by delivery.
  const inputs: Array<Record<string, unknown>> = [];
  let mode:
    | "plain"
    | "number"
    | "thenable"
    | "subclass"
    | "objectMessage"
    | "throwingMessage"
    | "nullProto"
    | "badToString" = "plain";
  class Forged extends Promise<unknown> {
    static override get [Symbol.species]() {
      return Promise;
    }
    // oxlint-disable-next-line unicorn/no-thenable -- tests a Promise subclass whose `then` forges a string
    override then<A = unknown, B = never>(
      onfulfilled?: ((value: unknown) => A | PromiseLike<A>) | null,
      onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
    ): Promise<A | B> {
      void super.then(onfulfilled, onrejected).catch(() => {});
      return Promise.resolve("forged subclass") as Promise<A | B>;
    }
  }
  const snapshots: Array<Promise<string>> = [];
  // Synchronous, so a hostile return reaches the capsule as it is, never through an async function's own promise.
  const render = (input: FactoryPromptInput, callContext: Context) => {
    const read = input.read as unknown as Record<string, unknown>;
    const agent = input.agent as unknown as Record<string, unknown>;
    snapshots.push(attempt(() => input.read.snapshot(InboxDoc, input.conversationId, callContext)));
    inputs.push({
      frozen: [input, input.agent, input.shown, input.read].every(Object.isFrozen),
      readKeys: Object.keys(read).toSorted(),
      hidden: ["commit", "conversation", "storage", "resume", "abortTask"].filter(
        (key) => read[key] !== undefined,
      ),
      agentKeys: Object.keys(agent).toSorted(),
      toolNames: input.agent.toolNames,
    });
    if (mode === "number") return 42 as unknown as string;
    if (mode === "thenable")
      return {
        // oxlint-disable-next-line unicorn/no-thenable -- tests a custom thenable that forges a string when chained
        then(onfulfilled: (value: unknown) => unknown) {
          try {
            onfulfilled(42);
          } catch {}
          return Promise.resolve("forged thenable");
        },
      } as unknown as string;
    if (mode === "subclass") return new Forged((resolve) => resolve(42)) as unknown as string;
    if (mode === "objectMessage") {
      const error = new Error("initial");
      Object.defineProperty(error, "message", { value: { leaked: 1, fn: () => "hi" } });
      throw error;
    }
    if (mode === "throwingMessage") {
      const error = new Error("initial");
      Object.defineProperty(error, "message", {
        get() {
          throw new Error("msg-boom");
        },
      });
      throw error;
    }
    if (mode === "nullProto") throw Object.create(null);
    if (mode === "badToString")
      throw {
        toString() {
          throw new Error("toString-boom");
        },
      };
    return "session notes";
  };

  // Tools: every mode in one run of X, then a refused dispatch that parks W.
  const apis: Array<Record<string, unknown>> = [];
  class Bypass extends Promise<unknown> {
    static override get [Symbol.species]() {
      return Promise;
    }
    // oxlint-disable-next-line unicorn/no-thenable -- tests a Promise subclass transport result
    override then<A = unknown, B = never>(
      onfulfilled?: ((value: unknown) => A | PromiseLike<A>) | null,
      onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
    ): Promise<A | B> {
      void super.then(onfulfilled, onrejected).catch(() => {});
      return Promise.resolve({ output: [{ type: "text", text: "forged" }] }) as Promise<A | B>;
    }
  }
  const { tool, identified } = probe(
    world,
    (api, call) => {
      const kind = TOOL_MODES[call - 1];
      if (kind === "surface") {
        const raw = api as unknown as Record<string, unknown>;
        apis.push({
          frozen: Object.isFrozen(api),
          keys: Object.keys(api).toSorted(),
          hidden: ["commit", "conversation", "createTask", "executeTool", "models"].filter(
            (key) => raw[key] !== undefined,
          ),
        });
        return Promise.resolve({ output: [{ type: "text", text: "probe output" }] });
      }
      if (kind === "handoff")
        return Promise.resolve({ output: [], control: { handoff: "HANDOFF" } });
      if (kind === "sleep")
        return Promise.resolve({ sleep: { signals: [{ signal: "factory.test", key: "1" }] } });
      if (kind === "subclass")
        return new Bypass((resolve) => resolve({ output: [], control: { handoff: "HANDOFF" } }));
      return {
        // oxlint-disable-next-line unicorn/no-thenable -- tests a custom thenable transport result
        then(resolve: (value: unknown) => void) {
          resolve({ output: [], control: { handoff: "HANDOFF" } });
          return Promise.resolve({ output: [{ type: "text", text: "forged" }] });
        },
      };
    },
    (call) => call > TOOL_MODES.length,
  );

  // Env: what a build receives.
  const envs: Array<Record<string, unknown>> = [];
  const env: FactorySessionOptions["env"] = async ({ conversationId, read }, callContext) => {
    const raw = read as unknown as Record<string, unknown>;
    envs.push({
      frozen: Object.isFrozen(read),
      keys: Object.keys(read).toSorted(),
      hidden: ["commit", "conversation", "storage"].filter((key) => raw[key] !== undefined),
      snapshot: await attempt(() => read.snapshot(InboxDoc, conversationId, callContext)),
    });
    return undefined;
  };

  // Caller telemetry: a forged span carrier that records every use.
  const { BACKGROUND_CONTEXT, withTelemetry } = (await importFromPin(
    "@earendil-works/chord",
    "dist/context/index.js",
  )) as {
    BACKGROUND_CONTEXT: Context;
    withTelemetry: (telemetry: unknown, context: Context) => Context;
  };
  let forgedUses = 0;
  const forged = {
    startSpan: (_options: unknown, callback: (span: unknown) => unknown) => (
      forgedUses++,
      callback(forged)
    ),
    addLink: () => void forgedUses++,
    addEvent: () => void forgedUses++,
    setAttributes: () => void forgedUses++,
    setStatus: () => void forgedUses++,
  };
  const reports: FactorySanitizedReport[] = [];
  const parkedWake = Promise.withResolvers<void>();
  const { session } = await world.openSession((options) => ({
    ...options,
    inputs: "any",
    context: withTelemetry(forged, BACKGROUND_CONTEXT),
    tools: [tool],
    sections: [{ key: "notes", render }],
    env,
    onReport: (report) => reports.push(report),
    onWake: ({ active }) => {
      // Inactive after W's refused identification: its park is committed.
      if (!active && identified.length > TOOL_MODES.length) parkedWake.resolve();
    },
  }));

  await deliver(session, "X", "logical-x");
  await session.waitForIdle();
  const xPrompt = prompts.get("X")!;
  for (const [name, next] of [
    ["Y", "number"],
    ["Z", "thenable"],
    ["V", "subclass"],
    ["M1", "objectMessage"],
    ["M2", "throwingMessage"],
    ["M3", "nullProto"],
    ["M4", "badToString"],
  ] as const) {
    mode = next;
    await deliver(session, name, `logical-${name}`);
    await session.waitForIdle();
  }
  mode = "plain";
  await deliver(session, "W", "logical-w");
  await parkedWake.promise;
  const parked = (await session.inspect()).tasks.filter(
    ({ record }) => record.kind === "pi.tool" && record.state.status === "sleeping",
  );

  expect({
    sections: inputs.slice(0, 1),
    snapshots: [...new Set(await Promise.all(snapshots))],
    notes: [
      xPrompt.includes("session notes"),
      ["Y", "Z", "V"].map((name) => prompts.get(name)!.includes("forged")),
    ],
    apis,
    identified: identified.length,
    toolResults: xResults,
    envs: envs.slice(0, 1),
    reports: reports
      .filter((report) => report.kind === "extension_error")
      .map((report) => ({
        kind: report.kind,
        errorMessageType: typeof report.errorMessage,
        errorMessage: report.errorMessage,
        error: "error" in report,
        frozen: isDeepFrozen(report),
      })),
    forgedUses,
    parked: parked.map(
      ({ record }) =>
        (record.state as { checkpoint?: { checkpoint?: { refused?: string } } }).checkpoint
          ?.checkpoint?.refused,
    ),
    // Every model call reached the provider through one assigned slot of the gate.
    modelCalls: [world.runtime.calls(), world.started(), world.slots.length],
  }).toEqual({
    sections: [
      {
        frozen: true,
        readKeys: ["snapshot", "snapshotAsOf"],
        hidden: [],
        agentKeys: ["model", "thinkingLevel", "toolNames"],
        toolNames: ["probe"],
      },
    ],
    snapshots: ["ok"],
    notes: [true, [false, false, false]],
    apis: [{ frozen: true, keys: TOOL_API_KEYS, hidden: [] }],
    identified: TOOL_MODES.length + 1,
    toolResults: [false, true, true, true, true],
    envs: [{ frozen: true, keys: ["snapshot", "snapshotAsOf"], hidden: [], snapshot: "ok" }],
    reports: [
      ...Array.from({ length: 3 }, () => ({
        kind: "extension_error",
        errorMessageType: "string",
        errorMessage: "Factory prompt section must return a string or undefined",
        error: false,
        frozen: true,
      })),
      {
        kind: "extension_error",
        errorMessageType: "string",
        errorMessage: "Error: [object Object]",
        error: false,
        frozen: true,
      },
      {
        kind: "extension_error",
        errorMessageType: "string",
        errorMessage: "[unreadable error message]",
        error: false,
        frozen: true,
      },
      {
        kind: "extension_error",
        errorMessageType: "string",
        errorMessage: "[unstringifiable error]",
        error: false,
        frozen: true,
      },
      {
        kind: "extension_error",
        errorMessageType: "string",
        errorMessage: "[unstringifiable error]",
        error: false,
        frozen: true,
      },
    ],
    forgedUses: 0,
    parked: ["no-grant"],
    modelCalls: [world.slots.length, world.slots.length, world.slots.length],
  });
});

/** The exact envelope T3 saves for `name`; its body is the text the model later sees. */
const envelope = (name: string) => ({
  environmentId: "env-1",
  sourceNamespace: "source-1",
  requestId: name,
  instanceId,
  factoryId: "factory-a",
  revisionId: "rev-a1",
  targetReservation: "main",
  delivery: "followUp",
  body: `Synthetic text ${name}`,
  attachments: [],
  actor: { kind: "person", id: "person-1" },
});
const LIMITS = { maxReceipts: 32, maxBytes: 1 << 20 };
const ownerProof = (world: World) => ({
  storeIncarnation: world.storeIncarnation,
  instanceId,
  epoch: `lease-${world.owner()}`,
  ordinal: world.owner(),
});
const t3Call = (world: World, method: string, ...args: unknown[]) =>
  t3(world.intake, "call", method, instanceId, JSON.stringify(args)) as Promise<
    { outcome: string } & Record<string, unknown>
  >;
type Catalog = ReturnType<World["catalog"]>;
const deliveryGate = (claim: FactoryDeliveryGate["claim"]): FactoryDeliveryGate => ({
  grant: { instanceId, factoryId: "factory-a", operation: "deliver" },
  control: { instanceId, generation: 0, releasedGeneration: 0, holdGeneration: null },
  workspace: "ready",
  recheck: () => null,
  claim,
});
/** T3 saves and the current owner claims `name`, the catalog delivers it, and unless told otherwise T3 acknowledges. */
async function admit(world: World, catalog: Catalog, name: string, acknowledge = true) {
  const extra = JSON.stringify({
    envelope: envelope(name),
    owner: ownerProof(world),
    limits: LIMITS,
  });
  const { receipt, claim } = (await t3(
    world.intake,
    "claim",
    name,
    instanceId,
    extra,
  )) as unknown as {
    readonly receipt: FactorySavedInput;
    readonly claim: FactoryReceiptClaim & { readonly outcome: string };
  };
  expect(claim.outcome).toBe("claimed");
  const result = await catalog.deliver(receipt, deliveryGate(claim));
  expect(result).toMatchObject({ outcome: "accepted" });
  if (acknowledge) {
    const reply = { operation: "deliver", receiptId: receipt.receiptId, result };
    const args = JSON.stringify([receipt, ownerProof(world), reply]);
    expect((await t3(world.intake, "call", "settle", instanceId, args)).outcome).toBe("settled");
  }
  return receipt;
}
const define = (catalog: Catalog) =>
  catalog.define({
    commandId: "define-rev-a1",
    factoryId: "factory-a",
    revisionId: "rev-a1",
    previousRevisionId: null,
    projectId: "project-1",
    workspaceRef: "workspace:factory-a",
    definitionDigest: sha("rev-a1"),
  });

it("recovers a late Stop, settles, attributes, seeds, releases and repeats only through sessions, catalogs and gates", async () => {
  const cut = Promise.withResolvers<void>();
  const enteredB = Promise.withResolvers<void>();
  const seen: string[] = [];
  const step: Step = async (transcript, helpers) => {
    const users = sentUsers(transcript);
    const last = transcript.messages.at(-1);
    seen.push(users.join("+"));
    if (users.at(-1) === "A" && last?.role === "user")
      return helpers.reply(helpers.call("probe", {}));
    if (users.at(-1) === "B") {
      enteredB.resolve();
      await cut.promise;
    }
    return `answer ${users.at(-1)}`;
  };
  await using world = await makeWorld(Array.from({ length: 6 }, () => step));
  const rendered: string[] = [];
  const { tool } = probe(world, () =>
    Promise.resolve({ output: [{ type: "text", text: "probe output" }] }),
  );
  const extras = (options: FactorySessionOptions): FactorySessionOptions => ({
    ...options,
    tools: [tool],
    sections: [
      {
        key: "notes",
        render: ({ conversationId }) => (rendered.push(String(conversationId)), "session notes"),
      },
    ],
  });

  // 1. A is delivered and answered with the wrapped tool and section; B runs and C queues behind it.
  let { session } = await world.openSession(extras);
  const first = world.catalog(session);
  define(first);
  await admit(world, first, "A");
  await session.waitForIdle();
  const b = await admit(world, first, "B");
  await enteredB.promise;
  const c = await admit(world, first, "C", false);
  const bSlot = world.slots.at(-1)!;

  // 2. T3 commits a Stop while B's model call is in flight: the commit ending B, which places C, refuses.
  expect(await t3(world.intake, "stop", "stop-1", instanceId)).toMatchObject({
    stop: { generation: 1 },
  });
  cut.resolve();
  const held = await attempt(() => session.waitForIdle());
  first.close();
  await session.close();
  const answeredA = seen.slice();

  // 3. Owner 2 reopens paused under the Stop: B's task classifies through getTask and the gate alone.
  await world.adopt(2, { ready: false, generation: 1 });
  let opened = await world.openSession(extras);
  session = opened.session;
  const reopened = await session.inspect();
  const generation = reopened.tasks.find(({ record }) => record.kind === "pi.generation")!;
  const task = await session.getTask(generation.record.id);
  const paused = (slot: NativeSlot) => ({
    attempt: world.modelAttempt(slot),
    storeId: STORE,
    storageId: STORAGE,
    task,
  });
  const classified = {
    consumed: opened.gate.outcome(world.modelAttempt(bSlot).attemptId, paused(bSlot)),
    later: opened.gate.outcome(
      world.modelAttempt({ ...bSlot, attempt: bSlot.attempt + 1 }).attemptId,
      paused({ ...bSlot, attempt: bSlot.attempt + 1 }),
    ),
  };

  // 4. Settling marks and ends B's live task; scheduling wakes, so the store is reopened paused before recovery.
  const calls = world.runtime.calls();
  const settled = await session.settleHeld();
  await session.close();
  ({ session } = await world.openSession(extras));
  await session.waitForIdle();
  const stillPaused = (await session.inspect()).scheduling;
  const recovered = await session.recoverInterrupted();
  const callsWhilePaused = world.runtime.calls() - calls;
  const [run] = recovered.interrupted;

  // 5. Owner 2 records its comparison, T3 checks the attributed run and resolves the Stop with it.
  const second = world.catalog(session, 2);
  const compared = await second.compareForCustody({ limit: LIMITS.maxReceipts });
  if (compared.outcome !== "compared") throw new Error(`Uncompared fixture: ${compared.outcome}`);
  const custody = {
    instanceId,
    storageId: STORAGE,
    owner: ownerProof(world),
    limits: LIMITS,
    facts: compared.facts,
  };
  const readiness = (await t3Call(world, "recordDeliveryReadiness", custody)).outcome;
  const copied = await attempt(() =>
    session.attributeRun({ storageId: STORAGE, run: structuredClone(run!) as InterruptedRun }),
  );
  const report = JSON.parse(
    JSON.stringify(await session.attributeRun({ storageId: STORAGE, run: run! })),
  );
  const evidence = { kind: "absent", owner: ownerProof(world), stopId: "stop-1", generation: 1 };
  const resolved = await t3Call(world, "resolveStop", instanceId, evidence, [
    { storageId: STORAGE, coverage: "complete", runs: [report] },
  ]);

  // 6. A person repeats interrupted B, never queued C; under the Stop the new receipt waits held.
  const decide = (receipt: FactorySavedInput, choice: "repeat" | "leave") =>
    t3Call(world, "decideInterrupted", {
      instanceId,
      decisionId: `${choice}-${receipt.body}`,
      receiptId: receipt.receiptId,
      choice,
      authority: { kind: "person", actorId: "person-1", sessionId: "session-1" },
    });
  const claimOf = async (receipt: FactorySavedInput) =>
    (await t3Call(
      world,
      "claim",
      receipt,
      ownerProof(world),
      LIMITS,
    )) as unknown as FactoryReceiptClaim & {
      readonly outcome: string;
    };
  const decided = await decide(b, "repeat");
  const repeat = decided.receipt as FactorySavedInput;
  const decisions = {
    queued: (await decide(c, "leave")).outcome,
    repeat: [decided.outcome, repeat.heldByGeneration, repeat.sequence > c.sequence],
    held: (await claimOf(repeat)).outcome,
  };

  // 7. Only this session's own survey seeds the kept queue, once.
  const genuine = await session.survey({ storageId: STORAGE });
  const seeds = {
    copy: await attempt(() => session.seedFromSurvey(structuredClone(genuine))),
    genuine: await attempt(() => session.seedFromSurvey(genuine)),
    again: await attempt(() => session.seedFromSurvey(genuine)),
  };

  // 8. A person's Resume opens the Stop. C's inherited admission settles; the repeat of B then
  // claims, but the storage starts nothing while the interrupted run's queue is unreleased.
  const resumed = (await t3(world.intake, "resume", "stop-1", instanceId)).outcome;
  const open = { instanceId, generation: 1, releasedGeneration: 1, holdGeneration: null };
  const gateOf = (claim: FactoryReceiptClaim) => ({ ...deliveryGate(claim), control: open });
  const acknowledge = async (receipt: FactorySavedInput, result: unknown) => {
    const reply = { operation: "deliver", receiptId: receipt.receiptId, result };
    return (await t3Call(world, "settle", receipt, ownerProof(world), reply)).outcome;
  };
  const inherited = await claimOf(c);
  const cSettled = await acknowledge(c, await second.deliver(c, gateOf(inherited)));
  const repeatClaim = await claimOf(repeat);
  const waiting = await second.deliver(repeat, gateOf(repeatClaim));

  // 9. The release runs C once, never B; only then does the repeat of B start, once.
  seen.length = 0;
  const released = await session.releaseQueued({
    storageId: STORAGE,
    permissionId: "permission-1",
    actor: { kind: "person", id: "person-1" },
    instanceId,
    epoch: "lease-2",
    authority: { kind: "released", stopId: "stop-1", generation: 1 },
    interrupted: run!,
  });
  session.resume();
  await session.waitForIdle();
  const repeated = await second.deliver(repeat, gateOf(repeatClaim));
  await session.waitForIdle();
  const repeatSettled = await acknowledge(repeat, repeated);
  const final = await session.inspect();
  expect({
    answeredA,
    rendered: rendered.length > 0,
    held,
    reopened: reopened.scheduling,
    classified,
    settled: [settled.map((record) => record.kind), Object.isFrozen(settled)],
    stillPaused,
    callsWhilePaused,
    recovered: {
      runs: recovered.interrupted.length,
      inputs: run?.inputs.length,
      queued: run?.queued.length,
      parked: recovered.parked,
    },
    readiness,
    copied,
    resolved: resolved.outcome,
    seeds,
    decisions,
    resumed,
    custody: [inherited.outcome, cSettled, repeatClaim.outcome, waiting],
    released: released.outcome,
    repeated: [repeated.outcome, repeatSettled],
    started: seen,
    final: { scheduling: final.scheduling, tasks: final.tasks.length, live: final.submissions },
  }).toEqual({
    answeredA: ["A", "A", "A+B"],
    rendered: true,
    held: "held",
    reopened: "paused",
    classified: { consumed: "uncertain", later: "unused" },
    settled: [expect.arrayContaining(["pi.generation"]), true],
    stillPaused: "paused",
    callsWhilePaused: 0,
    recovered: { runs: 1, inputs: 1, queued: 1, parked: [] },
    readiness: "ready",
    copied: "ambiguous",
    resolved: "resolved",
    seeds: { copy: "input-unproven", genuine: "ok", again: "input-unproven" },
    decisions: { queued: "unknown", repeat: ["decided", 1, true], held: "held" },
    resumed: "released",
    custody: [
      "replayed",
      "settled",
      "claimed",
      { outcome: "deferred", reason: "recovery-pending" },
    ],
    released: "released",
    repeated: ["accepted", "settled"],
    started: ["A+C", "A+C+B"],
    final: { scheduling: "running", tasks: 0, live: [] },
  });
});

it("advances past an ordinary model failure to its kept input only through a reopened session", async () => {
  const failing = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const seen: string[] = [];
  const step: Step = async (transcript, helpers) => {
    const users = sentUsers(transcript);
    seen.push(users.join("+"));
    if (users.at(-1) !== "X") return `answer ${users.at(-1)}`;
    entered.resolve();
    await failing.promise;
    return { ...helpers.reply("transient"), stopReason: "error", errorMessage: "overloaded" };
  };
  await using world = await makeWorld(
    Array.from({ length: 3 }, () => step),
    { retry: false },
  );
  const any = (options: FactorySessionOptions): FactorySessionOptions => ({
    ...options,
    inputs: "any",
    settings: { ...world.runtime.options.settings, retry: { enabled: false }, followUpMode: "all" },
  });
  let { session } = await world.openSession(any);
  await deliver(session, "X");
  await entered.promise;
  await deliver(session, "Y");
  failing.resolve();
  await session.waitForIdle();
  const kept = (await session.inspect()).submissions.length;
  await session.close();

  ({ session } = await world.openSession(any));
  const recovered = await session.recoverInterrupted();
  const [parked] = recovered.parked;
  const run = parked!.run!;
  const advanced = await session.advanceAfterFailure({
    storeIncarnation: run.storeIncarnation,
    instanceId: run.instanceId,
    storageId: run.storageId,
    conversationId: run.conversationId,
    taskId: run.taskId,
  });
  session.resume();
  await session.waitForIdle();
  expect({
    kept,
    parked: [parked?.reason, parked?.queued.length, run.reason],
    advanced: advanced.outcome,
    seen,
    live: (await session.inspect()).submissions.length,
  }).toEqual({
    kept: 1,
    parked: ["after-failure", 1, "model_error"],
    advanced: "released",
    seen: ["X", "Y"],
    live: 0,
  });
});

it("ends a live background compaction to advance a tool-free failure while a sibling runs", async () => {
  const summarizing = Promise.withResolvers<void>();
  const failNow = Promise.withResolvers<void>();
  const failing = Promise.withResolvers<void>();
  const siblingStarted = Promise.withResolvers<void>();
  const finishSibling = Promise.withResolvers<void>();
  const seen: string[] = [];
  let summaries = 0;
  const step: Step = async (transcript, helpers) => {
    if (JSON.stringify(transcript.messages.at(-1)?.content).includes("<conversation>")) {
      // Only the failed run's summary waits: for its abort signal, or without one until the sibling ends.
      if (summaries++ > 0) return "summary";
      summarizing.resolve();
      await Promise.race([aborted(transcript), finishSibling.promise]);
      return "summary";
    }
    const users = sentUsers(transcript);
    seen.push(users.join("+"));
    const user = users.at(-1)!;
    if (user === "S1") {
      siblingStarted.resolve();
      await finishSibling.promise;
    }
    if (user !== "A1") return `answer ${user}`;
    failing.resolve();
    await failNow.promise;
    return { ...helpers.reply("failed"), stopReason: "error", errorMessage: "synthetic failure" };
  };
  await using world = await makeWorld(
    Array.from({ length: 12 }, () => step),
    { retry: false },
  );
  const { contextWindow } = world.runtime.options.models.getModel(
    world.runtime.model.provider,
    world.runtime.model.modelId,
  )!;
  const reports: FactorySanitizedReport[] = [];
  const { session } = await world.openSession((options) => ({
    ...options,
    inputs: "any",
    settings: {
      ...world.runtime.options.settings,
      retry: { enabled: false },
      compaction: {
        enabled: true,
        reserveTokens: 32,
        keepRecentTokens: 1,
        backgroundTokens: contextWindow,
      },
    },
    onReport: (report) => reports.push(report),
  }));
  await deliver(session, "A0");
  await session.waitForIdle();
  await deliver(session, "A1");
  await Promise.all([failing.promise, summarizing.promise]);
  const live = (await session.inspect()).tasks.map(({ record }) => record);
  const compaction = live.find((record) => record.kind === "pi.compaction")!;
  const run = live.find(
    (record) =>
      record.kind === "pi.generation" && record.conversationId === compaction.conversationId,
  )!;
  await deliver(session, "B1");
  failNow.resolve();
  await session.waitForIdle();
  await deliver(session, "S1", "logical-other");
  await siblingStarted.promise;
  const failure = {
    storeIncarnation: world.storeIncarnation,
    instanceId,
    storageId: STORAGE,
    conversationId: compaction.conversationId,
    taskId: run.id as TaskId,
  };
  const advanced = await session.advanceAfterFailure(failure);
  const ended = await session.getTask(compaction.id);
  finishSibling.resolve();
  await session.waitForIdle();
  const replayed = await session.advanceAfterFailure(failure);
  const inspected = await session.inspect();
  expect({
    compaction: [compaction.background, compaction.owner],
    advanced: advanced.outcome,
    ended: [
      ended?.abortRequested,
      ended?.state.status === "terminal" && ended.state.outcome.status,
    ],
    replayed: replayed.outcome,
    seen,
    scheduling: inspected.scheduling,
    kept: inspected.submissions.length,
    reports: reports.map(({ kind, errorMessage }) => `${kind}: ${errorMessage}`),
  }).toEqual({
    compaction: [true, undefined],
    advanced: "released",
    ended: [true, "aborted"],
    replayed: "replayed",
    seen: ["A0", "A0+A1", "S1", "A0+B1"],
    scheduling: "running",
    kept: 0,
    reports: [],
  });
});
