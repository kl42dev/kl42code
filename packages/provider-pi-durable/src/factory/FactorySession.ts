import {
  createRegistry,
  type Agent,
  type AgentChange,
  type ConversationId,
  type DocumentReader,
  type Harness,
  type HarnessInspection,
  type HarnessOptions,
  type HarnessSettings,
  type PromptSection,
  type Report,
  type ReportInfo,
  type TaskId,
  type TaskInspection,
  type TaskRecord,
} from "@earendil-works/pi-durable";

import { importFromPin } from "../host/pinnedPackage.ts";
import type { FactoryNativeWriter } from "./FactoryCatalog.ts";
import { isText } from "./FactoryControlProof.ts";
import { gatedModels, gatedTool, type DispatchGate } from "./FactoryDispatch.ts";
import { createFactoryPiWriter, type FactoryNativeSurvey } from "./FactoryPiWriter.ts";
import {
  advanceAfterFailure,
  releaseQueued,
  type InterruptedRun,
  type ReleaseOutcome,
  type ReleasePermission,
  type ReleaseWriter,
} from "./NativeRelease.ts";
import {
  openFencedHarness,
  openFencedSqliteStorage,
  isPlacementRefusal,
  PlacementRefusal,
  seedPlacedInputs,
  settleHeldHarness,
  type PlacementControl,
  type StoreScope,
} from "./PlacementFence.ts";

type Context = Parameters<Harness["inspect"]>[0];
type ExecutionEnv = Parameters<PromptSection["render"]>[0]["env"];
type Writer = ReturnType<typeof createFactoryPiWriter>;
type ModelOptions = Parameters<typeof gatedModels>[0];
type JsonValue =
  TaskInspection["record"] extends TaskRecord<infer I, infer _S, infer _R> ? I : never;

/** The pure-data part of an `AgentChange`: no extension, tool or model-tool objects reach the writer. */
export type FactoryAgentConfig = Omit<AgentChange, "extensions" | "tools" | "modelTools">;
/** Harness settings without a default extension selection, so the phase recorder always stays selected. */
export type FactorySessionSettings = Omit<HarnessSettings, "extensions">;
export type FactorySessionTool = Omit<Parameters<typeof gatedTool>[0], "gate">;

/** What a section sees of the request's agent: names and data only. */
export interface FactoryPromptAgent {
  readonly model?: Agent["model"];
  readonly thinkingLevel: Agent["thinkingLevel"];
  readonly instructions?: string;
  readonly cwd?: string;
  readonly maxTurns?: number;
  readonly compaction?: Agent["compaction"];
  readonly toolNames: readonly string[];
}

export interface FactoryPromptInput {
  readonly conversationId: ConversationId;
  readonly agent: FactoryPromptAgent;
  readonly env: ExecutionEnv;
  readonly shown: Readonly<Record<string, string>>;
  readonly read: DocumentReader;
}

export interface FactoryPromptSection {
  readonly key: string;
  readonly tag?: boolean;
  render(
    input: FactoryPromptInput,
    context: Context,
  ): string | undefined | Promise<string | undefined>;
}

export type FactorySanitizedReport = ReportInfo & { readonly errorMessage: string };

type TaskState = TaskInspection["state"];
export type FactoryTaskInspection = {
  readonly record: TaskInspection["record"];
  readonly state:
    | Exclude<TaskState, { readonly kind: "blocked" }>
    | {
        readonly kind: "blocked";
        readonly reason: Extract<TaskState, { readonly kind: "blocked" }>["reason"];
        readonly errorMessage?: string;
      };
};
export type FactorySessionInspection = Omit<HarnessInspection, "tasks"> & {
  readonly tasks: readonly FactoryTaskInspection[];
};

export interface FactorySessionOptions {
  readonly path: string;
  readonly control: PlacementControl;
  readonly storageId: string;
  readonly storeIncarnation: string;
  readonly instanceId: string;
  /** Default `receipts`: every placed input must be a T3 receipt this storage admitted. */
  readonly inputs?: "any" | "receipts";
  readonly gate: DispatchGate;
  readonly getModel: ModelOptions["getModel"];
  readonly transport: ModelOptions["transport"];
  readonly assigned: ModelOptions["assigned"];
  readonly agent: FactoryAgentConfig;
  readonly scan: { readonly pageSize: number; readonly maxPages: number };
  readonly context: Context;
  readonly settings?: FactorySessionSettings | (() => FactorySessionSettings | undefined);
  readonly tools?: readonly FactorySessionTool[];
  readonly sections?: readonly FactoryPromptSection[];
  readonly env?: HarnessOptions["env"];
  readonly now?: HarnessOptions["now"];
  readonly setTimer?: HarnessOptions["setTimer"];
  readonly onWake?: HarnessOptions["onWake"];
  readonly onReport?: (report: FactorySanitizedReport) => void;
  readonly identity?: HarnessOptions["identity"];
}

export interface FactoryNativeSession extends FactoryNativeWriter {
  readonly storageId: string;
  deliver: FactoryNativeWriter["deliver"];
  lookup: FactoryNativeWriter["lookup"];
  survey(query: { readonly storageId: string }): Promise<FactoryNativeSurvey>;
  /** Restores the queued Factory admissions of this paused store from the survey this session just returned. */
  seedFromSurvey(survey: object): void;
  recoverInterrupted(): ReturnType<Writer["recoverInterrupted"]>;
  attribute: Writer["attribute"];
  attributeRun: Writer["attributeRun"];
  conversationIdle: Writer["conversationIdle"];
  releaseQueued(permission: ReleasePermission): Promise<ReleaseOutcome>;
  advanceAfterFailure(
    failure: Pick<InterruptedRun, keyof StoreScope | "conversationId" | "taskId">,
  ): Promise<ReleaseOutcome>;
  /** Marks and settles every live task of this paused session; scheduling runs afterwards, so reopen before reuse. */
  settleHeld(): Promise<readonly TaskRecord<JsonValue, JsonValue, JsonValue>[]>;
  inspect(): Promise<FactorySessionInspection>;
  getTask<R = JsonValue>(id: TaskId<R>): Promise<TaskRecord<JsonValue, JsonValue, R> | undefined>;
  resume(): void;
  /** Waits only while scheduling already runs: a paused session stays paused. */
  waitForIdle(): Promise<void>;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

const refuse = (cause?: unknown) =>
  new PlacementRefusal(
    cause === undefined ? { reason: "invalid-control" } : { reason: "invalid-control", cause },
  );
const isRecord = (value: unknown): value is object =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isCallback = (value: unknown) => value === undefined || typeof value === "function";
const isPositive = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;
function messageOf(error: unknown): string {
  if (error instanceof Error) {
    try {
      const message: unknown = error.message;
      if (typeof message === "string") return message;
    } catch {
      return "[unreadable error message]";
    }
  }
  try {
    return String(error);
  } catch {
    return "[unstringifiable error]";
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Reflect.ownKeys(value)) deepFreeze(Reflect.get(value, key));
  }
  return value;
}
const frozenCopy = <T>(value: T): T => deepFreeze(structuredClone(value));

/** Reads `extensions` and `afterFailedRun` once per resolution; either one set refuses, so a live read stays pinned. */
function pinSessionSettings(value: unknown): HarnessSettings {
  if (value === undefined) return Object.freeze({ afterFailedRun: "keep" });
  if (!isRecord(value)) throw refuse();
  const { extensions, afterFailedRun, ...rest } = value as HarnessSettings;
  if (extensions !== undefined) throw refuse();
  if (afterFailedRun !== undefined && afterFailedRun !== "keep") throw refuse();
  return { ...rest, afterFailedRun: "keep" };
}

type ChordContext = {
  readonly BACKGROUND_CONTEXT: Context;
  readonly withTelemetry: (telemetry: Context["telemetry"], context: Context) => Context;
  readonly withoutAbortSignal: (context: Context) => Context;
};
let chord: Promise<ChordContext> | undefined;
/** The caller's context with its telemetry replaced by the pin's no-op, plus an uncancellable copy for close. */
async function sessionContextsOf(
  context: Context,
): Promise<{ readonly sessionContext: Context; readonly cleanupContext: Context }> {
  chord ??= importFromPin("@earendil-works/chord", "dist/context/index.js")
    .then((module) => module as ChordContext)
    .catch((error: unknown) => {
      chord = undefined;
      throw error;
    });
  const { BACKGROUND_CONTEXT, withTelemetry, withoutAbortSignal } = await chord;
  if (typeof withTelemetry !== "function" || typeof withoutAbortSignal !== "function")
    throw new Error("Unexpected pinned context module");
  const sessionContext = withTelemetry(BACKGROUND_CONTEXT.telemetry, context);
  return { sessionContext, cleanupContext: withoutAbortSignal(sessionContext) };
}

type ForbiddenKey =
  | "conversationCreated"
  | "registry"
  | "models"
  | "telemetry"
  | "storage"
  | "harness"
  | "readOnly";

/** Every option read once, forbidden fields included, and checked before anything is opened. */
function snapshotOptions(options: unknown) {
  if (!isRecord(options)) throw refuse();
  let read;
  try {
    const {
      path,
      control,
      storageId,
      storeIncarnation,
      instanceId,
      inputs = "receipts",
      gate,
      getModel,
      transport,
      assigned,
      agent,
      scan,
      context,
      settings,
      tools,
      sections,
      env,
      now,
      setTimer,
      onWake,
      onReport,
      identity,
      conversationCreated,
      registry,
      models,
      telemetry,
      storage,
      harness,
      readOnly,
    } = options as FactorySessionOptions & Partial<Record<ForbiddenKey, unknown>>;
    if (
      [conversationCreated, registry, models, telemetry, storage, harness].some(
        (value) => value !== undefined,
      ) ||
      (readOnly !== undefined && readOnly !== false)
    )
      throw refuse();
    if (
      ![path, storageId, storeIncarnation, instanceId].every(isText) ||
      (inputs !== "any" && inputs !== "receipts") ||
      !isRecord(control) ||
      control.storeIncarnation !== storeIncarnation ||
      control.instanceId !== instanceId ||
      control.storageId !== storageId ||
      !isRecord(gate) ||
      ![getModel, transport, assigned].every((f) => typeof f === "function") ||
      ![env, now, setTimer, onWake, onReport].every(isCallback) ||
      !isRecord(scan) ||
      !isRecord(context) ||
      typeof (context as { readonly value?: unknown }).value !== "function" ||
      !isRecord(agent) ||
      (identity !== undefined && !isRecord(identity)) ||
      (settings !== undefined && typeof settings !== "function" && !isRecord(settings))
    )
      throw refuse();
    const { pageSize, maxPages } = scan;
    if (!isPositive(pageSize) || !isPositive(maxPages) || !isPositive(pageSize * maxPages))
      throw refuse();
    const { storeId, dispatch, outcome } = gate;
    if (!isText(storeId) || typeof dispatch !== "function" || typeof outcome !== "function")
      throw refuse();
    const { extensions, tools: agentTools, modelTools, ...data } = agent as AgentChange;
    if (extensions !== undefined || agentTools !== undefined || modelTools !== undefined)
      throw refuse();
    pinSessionSettings(typeof settings === "function" ? settings() : settings);
    const sealedGate: DispatchGate = Object.freeze({ storeId, dispatch, outcome });
    read = {
      path,
      control,
      storageId,
      storeIncarnation,
      instanceId,
      inputs,
      gate: sealedGate,
      getModel,
      transport,
      assigned,
      agent: frozenCopy(data),
      scan: { pageSize, maxPages },
      context,
      settings,
      tools: sessionTools(tools, sealedGate),
      sections: sessionSections(sections),
      env,
      now,
      setTimer,
      onWake,
      onReport,
      identity: identity === undefined ? undefined : structuredClone(identity),
    };
  } catch (error) {
    throw isPlacementRefusal(error) ? error : refuse(error);
  }
  return read;
}

/** Each caller tool as a gated tool built from its name, description and parameters alone. */
function sessionTools(tools: unknown, gate: DispatchGate) {
  if (tools === undefined) return [];
  if (!Array.isArray(tools)) throw refuse();
  const names = new Set<string>();
  return Array.from(tools, (entry: unknown) => {
    if (!isRecord(entry)) throw refuse();
    const { tool, identify, transport } = entry as Partial<FactorySessionTool>;
    if (typeof identify !== "function" || typeof transport !== "function" || !isRecord(tool))
      throw refuse();
    const { name, description, parameters } = tool;
    if (
      !isText(name) ||
      names.has(name) ||
      typeof description !== "string" ||
      !isRecord(parameters)
    )
      throw refuse();
    names.add(name);
    return gatedTool({
      tool: { name, description, parameters: structuredClone(parameters) },
      gate,
      identify,
      transport,
    });
  });
}

/** Each caller section rendered on a frozen data copy of its input, its settled result checked. */
function sessionSections(sections: unknown): PromptSection[] {
  if (sections === undefined) return [];
  if (!Array.isArray(sections)) throw refuse();
  const keys = new Set<string>();
  return Array.from(sections, (entry: unknown) => {
    if (!isRecord(entry)) throw refuse();
    const { key, tag, render } = entry as Partial<FactoryPromptSection>;
    if (!isText(key) || keys.has(key) || (tag !== undefined && typeof tag !== "boolean"))
      throw refuse();
    if (typeof render !== "function") throw refuse();
    keys.add(key);
    return {
      key,
      ...(tag === undefined ? {} : { tag }),
      async render(raw, callContext) {
        const { model, thinkingLevel, instructions, cwd, maxTurns, compaction, tools } = raw.agent;
        const agent: FactoryPromptAgent = structuredClone({
          ...(model === undefined ? {} : { model }),
          thinkingLevel,
          ...(instructions === undefined ? {} : { instructions }),
          ...(cwd === undefined ? {} : { cwd }),
          ...(maxTurns === undefined ? {} : { maxTurns }),
          ...(compaction === undefined ? {} : { compaction }),
          toolNames: tools.map((tool) => tool.name),
        });
        const { read } = raw;
        const input: FactoryPromptInput = Object.freeze({
          conversationId: raw.conversationId,
          agent: deepFreeze(agent),
          env: raw.env,
          shown: Object.freeze({ ...raw.shown }),
          read: Object.freeze({
            snapshot: read.snapshot.bind(read),
            snapshotAsOf: read.snapshotAsOf.bind(read),
          }),
        });
        // A native await: a forged thenable or Promise subclass settles into the same check.
        const rendered: unknown = await render(input, callContext);
        if (rendered !== undefined && typeof rendered !== "string")
          throw new Error("Factory prompt section must return a string or undefined");
        return rendered;
      },
    };
  });
}

/**
 * Opens one Factory native session: fenced storage, its only Harness, a private registry whose last extension is the
 * phase recorder, gated models and the paired writer, none of which a caller, tool, section, `env` or `onReport` ever
 * holds. Every option is read once and checked before the store is opened; a failed open closes what it opened.
 */
export async function openFactoryNativeSession(
  options: FactorySessionOptions,
): Promise<FactoryNativeSession> {
  const read = snapshotOptions(options);
  const { storeIncarnation, instanceId, storageId, control, settings, scan, onReport } = read;
  const { env, now, setTimer, onWake, identity, tools, sections } = read;
  const { sessionContext, cleanupContext } = await sessionContextsOf(read.context);
  let signal: AbortSignal | undefined;
  try {
    signal = sessionContext.abortSignal;
  } catch (error) {
    throw refuse(error);
  }
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw refuse();
  if (signal?.aborted) {
    const reason: unknown = signal.reason;
    throw reason instanceof Error
      ? reason
      : new DOMException("The operation was aborted", "AbortError");
  }

  const registry = createRegistry();
  const { gate, getModel, transport, assigned } = read;
  const gated = gatedModels({
    gate,
    storageId,
    context: sessionContext,
    getModel,
    transport,
    assigned,
  });
  if (tools.length > 0 || sections.length > 0)
    registry.install({ name: "t3.factory.session", tools, sections });
  registry.install(gated.extension);
  if (registry.snapshot().installed().at(-1) !== gated.extension)
    throw new Error("The phase recorder must be installed last");

  const report: HarnessOptions["onReport"] =
    onReport === undefined
      ? undefined
      : ({ error, ...info }: Report) =>
          onReport(deepFreeze({ ...structuredClone(info), errorMessage: messageOf(error) }));

  const storage = await openFencedSqliteStorage(read.path, control, storageId, read.inputs);
  let harness: Harness | undefined;
  let writer: Writer;
  try {
    harness = await openFencedHarness(
      storage,
      {
        models: gated.models,
        telemetry: gated.telemetry,
        registry,
        readOnly: false,
        settings: () => pinSessionSettings(typeof settings === "function" ? settings() : settings),
        ...(env === undefined ? {} : { env }),
        ...(now === undefined ? {} : { now }),
        ...(setTimer === undefined ? {} : { setTimer }),
        ...(onWake === undefined ? {} : { onWake }),
        ...(report === undefined ? {} : { onReport: report }),
        ...(identity === undefined ? {} : { identity }),
      },
      sessionContext,
    );
    const opened = harness;
    gated.attach({ getTask: (id, at) => opened.getTask(id, at) });
    writer = createFactoryPiWriter({
      storeIncarnation,
      instanceId,
      storageId,
      harness,
      storage,
      agent: read.agent,
      context: sessionContext,
      scan,
    });
  } catch (error) {
    await (harness ?? storage).close(cleanupContext).catch(() => {});
    throw error;
  }
  const native = harness;
  const releaseWriter = (): ReleaseWriter => ({
    harness: native,
    storage,
    control,
    instanceId: control.instanceId,
    generation: control.generation,
    epoch: control.ownerEpoch,
    scanLimit: scan.pageSize * scan.maxPages,
  });
  const close = () => native.close(cleanupContext);
  const session: FactoryNativeSession = {
    storageId,
    deliver: writer.deliver,
    lookup: writer.lookup,
    survey: writer.survey,
    seedFromSurvey: (survey) => seedPlacedInputs(storage, survey),
    recoverInterrupted: async () => deepFreeze(await writer.recoverInterrupted()),
    attribute: writer.attribute,
    attributeRun: writer.attributeRun,
    conversationIdle: writer.conversationIdle,
    releaseQueued: (permission) => releaseQueued(releaseWriter(), permission, sessionContext),
    advanceAfterFailure: (failure) => advanceAfterFailure(releaseWriter(), failure, sessionContext),
    settleHeld: async () => frozenCopy(await settleHeldHarness(native, sessionContext)),
    async inspect() {
      const { scheduling, tasks, submissions } = await native.inspect(sessionContext);
      return frozenCopy({
        scheduling,
        submissions,
        tasks: tasks.map(({ record, state }): FactoryTaskInspection => {
          if (state.kind !== "blocked") return { record, state };
          const { error, reason } = state;
          return {
            record,
            state: {
              kind: "blocked",
              reason,
              ...(error === undefined ? {} : { errorMessage: messageOf(error) }),
            },
          };
        }),
      });
    },
    async getTask(id) {
      const record = await native.getTask(id, sessionContext);
      return record === undefined ? undefined : frozenCopy(record);
    },
    resume: () => native.resume(),
    async waitForIdle() {
      // Harness.waitForIdle enables scheduling; a reopened paused store wakes only through `resume`.
      if ((await native.inspect(sessionContext)).scheduling === "paused") return;
      await native.waitForIdle(sessionContext);
    },
    close,
    [Symbol.asyncDispose]: close,
  };
  return Object.freeze(session);
}
