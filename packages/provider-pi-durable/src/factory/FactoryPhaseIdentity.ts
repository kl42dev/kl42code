import {
  CompactionTask,
  defineExtension,
  GenerationTask,
  hook,
  type Harness,
  type HarnessOptions,
  type TaskId,
} from "@earendil-works/pi-durable";

type Telemetry = NonNullable<HarnessOptions["telemetry"]>;
type Span = Parameters<Parameters<Telemetry["startSpan"]>[1]>[0];
type Context = Parameters<Harness["getTask"]>[1];

export type PhaseEntry = "streamSimple" | "completeSimple";

/** The native request slot of one Harness call. Not unique per send: overflow and a resumed summary reuse it. */
export interface NativeSlot {
  readonly storeId: string;
  readonly storageId: string;
  readonly entry: PhaseEntry;
  readonly conversationId: number;
  readonly taskId: number;
  readonly attempt: number;
}

export type PhaseRefusal =
  | "absent"
  | "foreign"
  | "wrong-phase"
  | "malformed"
  | "ended"
  | "reused"
  | "no-conversation"
  | "unbound"
  | "mismatch";

export type Resolved = { readonly slot: NativeSlot } | { readonly refused: PhaseRefusal };
/** A summary's slot is known only after `confirm` re-reads its committed task. */
export type Identity = Resolved | { readonly confirm: (context: Context) => Promise<Resolved> };

interface Phase {
  readonly task: unknown;
  readonly phase: unknown;
  readonly kind: unknown;
  readonly taskId: unknown;
  readonly attempt: unknown;
  live: boolean;
  used: boolean;
  conversationId?: number;
}

const EXPECTED = {
  streamSimple: [GenerationTask.definition.name, "request"],
  completeSimple: [CompactionTask.definition.name, "summarize"],
} as const;
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const refuse = (refused: PhaseRefusal) => ({ refused });

/**
 * Pass `telemetry` to one trusted Harness and `attach` it here. Install `extension` last so a
 * later beforeRequest hook cannot take the bound slot ahead of the model call.
 */
export function createPhaseRecorder(binding: {
  readonly storeId: string;
  readonly storageId: string;
}) {
  const { storeId, storageId } = binding;
  if (![storeId, storageId].every((id) => typeof id === "string" && id !== "" && id.isWellFormed()))
    throw new Error("Invalid store binding");
  // Only phase spans carry a record; other spans of this recorder map to null.
  const phases = new WeakMap<object, Phase | null>();
  let tasks: Pick<Harness, "getTask"> | undefined;

  const context = (root: boolean): Telemetry => ({
    async startSpan(options, callback) {
      const span: Span = {
        ...context(false),
        addLink() {},
        addEvent() {},
        setAttributes() {},
        setStatus() {},
      };
      const attributes = options.attributes ?? {};
      const phase =
        root && options.name === "pi.durable.phase"
          ? {
              task: attributes["task.name"],
              phase: attributes.phase,
              kind: attributes.kind,
              taskId: attributes["task.id"],
              attempt: attributes.attempt,
              live: true,
              used: false,
            }
          : null;
      phases.set(span, phase);
      try {
        return await callback(span);
      } finally {
        if (phase !== null) phase.live = false;
      }
    },
  });

  const beforeRequest = (
    _request: unknown,
    api: { taskId: number; conversationId: number },
    at: Context,
  ) => {
    const phase = phases.get(at.telemetry);
    if (
      !phase?.live ||
      phase.used ||
      phase.task !== GenerationTask.definition.name ||
      phase.phase !== "request" ||
      phase.kind !== "run"
    )
      return undefined;
    if (
      phase.conversationId !== undefined &&
      (phase.conversationId !== api.conversationId || phase.taskId !== api.taskId)
    )
      phase.used = true;
    else if (phase.taskId === api.taskId && isId(api.conversationId))
      phase.conversationId = api.conversationId;
    return undefined;
  };

  const identify = (
    entry: PhaseEntry,
    options: { readonly telemetry?: unknown } | undefined,
  ): Identity => {
    const span = options?.telemetry;
    if (span === undefined) return refuse("absent");
    if (typeof span !== "object" || span === null || !phases.has(span)) return refuse("foreign");
    const phase = phases.get(span);
    if (!phase) return refuse("wrong-phase");
    if (phase.used) return refuse("reused");
    phase.used = true;
    if (!phase.live) return refuse("ended");
    const [task, name] = EXPECTED[entry];
    if (phase.kind !== "run" || phase.task !== task || phase.phase !== name)
      return refuse("wrong-phase");
    const { taskId, attempt } = phase;
    if (!isId(taskId) || !isId(attempt)) return refuse("malformed");
    const slot = (conversationId: number) => ({
      slot: { storeId, storageId, entry, conversationId, taskId, attempt },
    });
    if (entry === "streamSimple")
      return phase.conversationId === undefined
        ? refuse("no-conversation")
        : slot(phase.conversationId);
    let confirming = false;
    return {
      confirm: async (at) => {
        if (confirming) return refuse("reused");
        confirming = true;
        if (!phase.live) return refuse("ended");
        if (tasks === undefined) return refuse("unbound");
        const record = await tasks.getTask(taskId as TaskId, at);
        // The phase may have settled while the read was pending.
        if (!phase.live) return refuse("ended");
        const checkpoint = record?.state.status === "running" ? record.state.checkpoint : undefined;
        if (
          record?.kind !== task ||
          record.id !== taskId ||
          record.abortRequested === true ||
          typeof checkpoint !== "object" ||
          checkpoint === null ||
          Array.isArray(checkpoint) ||
          checkpoint.phase !== name ||
          checkpoint.attempt !== attempt ||
          !isId(record.conversationId)
        )
          return refuse("mismatch");
        return slot(record.conversationId);
      },
    };
  };

  return {
    telemetry: context(true),
    extension: defineExtension({
      name: "t3.factory.phase-identity",
      hooks: [hook(GenerationTask, { beforeRequest })],
    }),
    attach: (harness: Pick<Harness, "getTask">) => {
      if (tasks !== undefined) throw new Error("Phase recorder already attached");
      tasks = harness;
    },
    identify,
  };
}
