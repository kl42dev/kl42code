// @effect-diagnostics nodeBuiltinImport:off -- real file-backed Pi storage, T3 intake, ledger and catalog files in a disposable directory.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { TaskId } from "@earendil-works/pi-durable";
import { factoryTargetOf } from "@t3tools/contracts/factoryProtocol";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import { expect, it } from "vite-plus/test";

import { importFromPin } from "../host/pinnedPackage.ts";
import { offlineRuntime } from "../testkit/nativeFixture.ts";
import {
  openFactoryCatalog,
  readFactoryCatalogMark,
  recordFactoryObservation,
  type FactoryCatalogOwner,
  type FactoryDeliveryGate,
  type FactoryReceiptClaim,
  type FactorySavedInput,
} from "./FactoryCatalog.ts";
import { controlProof, type ControlContinuity, type ControlMark } from "./FactoryControlProof.ts";
import {
  openDispatchGate,
  type Consumption,
  type ConsumptionStore,
  type DispatchEligibilityVerdict,
  type DispatchGrant,
} from "./FactoryDispatch.ts";
import type { NativeSlot } from "./FactoryPhaseIdentity.ts";
import {
  openFactoryNativeSession,
  type FactoryNativeSession,
  type FactorySessionOptions,
  type FactorySessionTool,
} from "./FactorySession.ts";
import { openPlacementControl, type PlacementControl } from "./PlacementFence.ts";
import {
  bindingOf,
  HISTORY_LIMIT,
  INTAKE_STORE,
  SERVER_DIR,
  t3,
} from "./placementScenarios.fixture.ts";

// Accounts' fixed-instance decision, carried in this checkout and loaded in process without a static server import.
const ACCOUNTS = new URL(
  "../../../../apps/server/src/accounts/fixedInstanceDecision.ts",
  import.meta.url,
);
const ACCOUNTING = new URL(
  "../../../../apps/server/src/factory/FactoryAccounting.ts",
  import.meta.url,
);
type Verdict = DispatchEligibilityVerdict & { readonly [fact: string]: unknown };
type Authority = {
  readonly [reader: string]: (key: never) => unknown;
};
const { decideFixedInstance } = (await import(ACCOUNTS.href)) as {
  readonly decideFixedInstance: (
    request: { readonly attemptId: string; readonly binding: unknown },
    authority: Authority,
    now: number,
  ) => Verdict;
};

// T3's own intake in this process: a claim gate carries the destination's readers, which cannot cross processes.
type Outcome = { readonly outcome: string } & Record<string, unknown>;
type Intake = Record<
  "claim" | "deliveryHeads" | "cancelReceipt",
  (...args: ReadonlyArray<unknown>) => Effect.Effect<Outcome, Error>
>;
const { open: openIntake } = (await import(INTAKE_STORE.href)) as {
  readonly open: (path: string) => Effect.Effect<Intake, Error, Scope.Scope>;
};

const instanceId = "instance-1";
const STORAGE = "storage-1";
const STORE = "store-1";
const ENVIRONMENT = "env-1";
const sha = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
type Runtime = Awaited<ReturnType<typeof offlineRuntime>>;
type Script = Parameters<typeof offlineRuntime>[0];
type Step = Extract<Script[number], (...args: never[]) => unknown>;
type Transcript = Parameters<Step>[0];
type Transport = FactorySessionOptions["transport"];

/** T3's current history of this instance, read as the daemon reads it; every observation must be continuous. */
function observe(intake: string, storeIncarnation: string, prior: ControlMark | null) {
  using db = new NodeSqlite.DatabaseSync(intake, { readOnly: true });
  db.exec("BEGIN");
  const seen = controlProof(db, storeIncarnation).continuityOf(instanceId, prior, HISTORY_LIMIT);
  if (seen.outcome !== "continuous") throw new Error(`Unobservable fixture: ${seen.outcome}`);
  return seen;
}

/** The daemon's one consumption store for this native store, kept across its sessions and gates. */
function daemonStore() {
  const consumed = new Map<string, Consumption>();
  const staged: string[] = [];
  let open: Consumption | undefined;
  const store: ConsumptionStore = {
    stage(record) {
      if (consumed.has(record.attemptId)) return "consumed";
      open = record;
      staged.push(record.attemptId);
      return "staged";
    },
    commit() {
      if (open !== undefined) consumed.set(open.attemptId, open);
      open = undefined;
    },
    rollback() {
      open = undefined;
    },
    find: (attemptId) => consumed.get(attemptId),
  };
  return { store, staged, consumed: () => [...consumed.keys()] };
}

/** The offline faux provider itself as the transport: it starts its request before it returns. */
async function fauxTransport(runtime: Runtime): Promise<Transport> {
  const provider = runtime.options.models.getProvider(runtime.model.provider)!;
  const { normalizeContext } = (await importFromPin(
    "@earendil-works/pi-ai",
    "dist/utils/transcript.js",
  )) as {
    normalizeContext: (
      context: Parameters<Transport>[1],
    ) => Parameters<typeof provider.streamSimple>[1];
  };
  return (model, context, options) =>
    provider.streamSimple(model, normalizeContext(context), options);
}

/** The synthetic receipt names of the user messages one model request carried, in order. */
const sentUsers = (transcript: Transcript) =>
  transcript.messages.flatMap((message) =>
    message.role === "user"
      ? [/Synthetic text ([\w-]+)/.exec(JSON.stringify(message.content))![1]!]
      : [],
  );

// T3's own v2 intake and accounting ledger, in a separate process as the destination runs them.
const LEDGER_SCRIPT = `
const [intakeUrl, ledgerUrl, path, clock, op, input] = process.argv.slice(1);
const { open } = await import(intakeUrl);
const { bind } = await import(ledgerUrl);
const Effect = await import("effect/Effect");
const { DatabaseSync } = await import("node:sqlite");
const db = new DatabaseSync(path, { timeout: 5000 });
const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  yield* open(path);
  const ledger = yield* bind(db, () => Number(clock));
  const args = JSON.parse(input);
  if (op !== "identifyAndAssign") return yield* ledger[op](...args);
  const [identify, assignment] = args;
  const identified = yield* ledger.identify(identify);
  if (identified.outcome !== "identified") return identified;
  const assigned = yield* ledger.assign({ ...assignment, attemptId: identified.attemptId });
  return { ...assigned, attemptId: identified.attemptId };
})).pipe(Effect.catch((error) => Effect.succeed({ outcome: "failed", message: String(error?.message ?? error) }))));
db.close();
process.stdout.write(JSON.stringify(result ?? null));
`;

const BINDING = {
  driver: "piDurable",
  model: "model-1",
  capabilities: ["text"],
  mode: "unattended",
  target: { kind: "directApi", providerInstanceId: "provider-1" },
} as const;
const PAYER = { kind: "directApi", ref: "payer-1" } as const;
const POLICY = "policy-1";
const GRANT = "grant-1";

/**
 * Real Pi Durable storage opened only through session capsules, under a real v2 T3 intake and accounting ledger in
 * separate processes, with a faux model behind real dispatch gates. T3 identifies, assigns and reserves each model
 * attempt as its run reaches it, only for the receipt the test expects next, after Accounts' real fixed-instance
 * decision; every gate asks that decision again at dispatch. Accounts' grants are live and in memory.
 */
async function makeWorld(
  script: Script,
  { tool, maxTurns }: { readonly tool?: () => Promise<void>; readonly maxTurns?: number } = {},
) {
  const temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "f-joined-"));
  const runtime = await offlineRuntime(script, { enabled: false, baseDelayMs: 1000 });
  const { context } = runtime;
  const transport = await fauxTransport(runtime);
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
  const adopt = async (ordinal: number, { ready = true, generation = 0 } = {}) => {
    const scope = { path: catalogPath, instanceId, intakeIncarnation: storeIncarnation };
    const stored = readFactoryCatalogMark({ ...scope, holdsLease: () => true });
    const pre = observe(intake, storeIncarnation, stored);
    recordFactoryObservation({
      ...scope,
      holdsLease: () => true,
      create: stored === null,
      observation: pre,
    });
    const adopted = await t3(intake, "adopt", `epoch-${ordinal}`, instanceId);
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

  let time = 1_000;
  const ledger = (op: string, ...args: unknown[]) =>
    JSON.parse(
      NodeChildProcess.execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          LEDGER_SCRIPT,
          INTAKE_STORE.href,
          ACCOUNTING.href,
          intake,
          String(time),
          op,
          JSON.stringify(args),
        ],
        { cwd: SERVER_DIR, encoding: "utf8" },
      ),
    ) as { outcome: string } & Record<string, unknown>;
  const row = (sql: string, ...params: Array<string | number>) => {
    using db = new NodeSqlite.DatabaseSync(intake, { readOnly: true });
    return db.prepare(sql).get(...params);
  };
  if (
    ledger("setPolicy", {
      policyId: POLICY,
      payer: PAYER,
      maxAttempts: 20,
      maxConcurrent: 10,
      tokens: { kind: "unlimited" },
      cash: { kind: "unlimited" },
    }).outcome !== "set"
  )
    throw new Error("T3 refused the fixture policy");

  // Accounts' live authority: a verified direct API instance whose grant a test can revoke at any time.
  const grants = new Map([[GRANT, { revoked: false, expiresAt: 100_000 }]]);
  // Accounts' facts a test changes: the instance's sign-in and payer, and each factory's quota reading.
  const accounts = {
    credential: "verified",
    payerRef: PAYER.ref as string,
    quota: new Map<string, { status: "exhausted"; resetAt: number | null; validUntil: number }>(),
  };
  // What the destination materialized when it assigned each attempt, bound to the seal T3 proves at dispatch.
  const materialized = new Map<
    string,
    { readonly seal: string; readonly record: unknown; readonly factoryId: string }
  >();
  const authority = (seal: string): Authority => {
    const of = (attemptId: string) => {
      const found = materialized.get(attemptId);
      return found?.seal === seal ? found : undefined;
    };
    const factoryId = [...materialized.values()].find((found) => found.seal === seal)?.factoryId;
    return {
      context: (attemptId: string) =>
        of(attemptId) && {
          destination: ENVIRONMENT,
          owner: "owner-1",
          mode: "unattended",
          grantRef: GRANT,
        },
      // Independent plain copies, as Accounts requires of the original and the current read.
      original: (attemptId: string) => structuredClone(of(attemptId)?.record),
      current: (attemptId: string) => structuredClone(of(attemptId)?.record),
      instance: (providerInstanceId: string) =>
        providerInstanceId === "provider-1"
          ? {
              providerInstanceId,
              driver: "piDurable",
              route: {
                kind: "direct-api",
                routeId: "route-1",
                payerRef: accounts.payerRef,
                qualifiedModes: ["unattended"],
              },
              credential: accounts.credential,
              models: [{ model: "model-1", capabilities: ["text"], media: [] }],
            }
          : undefined,
      grant: (ref: string) => {
        const live = grants.get(ref);
        return (
          live && {
            ref,
            owner: "owner-1",
            destination: ENVIRONMENT,
            providerInstanceId: "provider-1",
            routeId: "route-1",
            driver: "piDurable",
            payer: PAYER,
            models: ["model-1"],
            capabilities: ["text"],
            media: [],
            modes: ["unattended"],
            expiresAt: live.expiresAt,
            revoked: live.revoked,
            requiresQuota: false,
          }
        );
      },
      quota: () =>
        accounts.quota.get(factoryId ?? "") ?? {
          status: "available",
          resetAt: null,
          validUntil: 100_000,
        },
    };
  };
  const decide = (
    proof: { readonly attemptId: string; readonly binding: unknown; readonly seal: string },
    at: number,
  ) =>
    decideFixedInstance(
      { attemptId: proof.attemptId, binding: proof.binding },
      authority(proof.seal),
      at,
    );
  const decisions: Array<{ attemptId: string; at: number; kind: string; reason?: unknown }> = [];

  // The receipts whose model attempt the test expects next, in order; anything else is never assigned.
  const expected: Array<{
    receipt: FactorySavedInput;
    label: string;
    beforeDispatch?: () => void;
  }> = [];
  const attempts: Array<{
    label: string;
    attemptId: string;
    receiptId: string;
    slot: NativeSlot;
    reserved: string;
  }> = [];
  const unexpected: NativeSlot[] = [];
  const workers = new Map<string, { attemptId: string; workerId: string }>();
  /** T3 identifies, assigns and, on Accounts' real eligible decision, reserves the attempt at `slot` for `receipt`. */
  const workOf = (receipt: FactorySavedInput, slot: NativeSlot) => {
    const nativeKey = { ...slot, storeId: STORE };
    const saved = row(
      "SELECT * FROM factory_intake_receipt WHERE receipt_id = ?",
      receipt.receiptId,
    )!;
    const epoch = control().ownerEpoch;
    return {
      nativeKey,
      epoch,
      saved,
      assignment: {
        receiptId: receipt.receiptId,
        fingerprint: String(saved.fingerprint),
        destination: String(saved.environment_id),
        sourceNamespace: String(saved.source_namespace),
        requestId: String(saved.request_id),
        instanceId,
        nativeKey,
        binding: BINDING,
        mode: "unattended",
        owner: "owner-1",
        providerInstanceId: "provider-1",
        routeId: "route-1",
        payer: PAYER,
        grantRef: GRANT,
      },
    };
  };
  const reserve = (receipt: FactorySavedInput, slot: NativeSlot) => {
    const { nativeKey, epoch, saved, assignment } = workOf(receipt, slot);
    // A later round of the same receipt follows its completed predecessor, as the destination links it.
    const prior = attempts.findLast(({ receiptId }) => receiptId === receipt.receiptId);
    if (prior !== undefined) {
      const settlement = { attemptId: prior.attemptId, storeId: STORE, outcome: "completed" };
      ledger("settle", { ...settlement, usage: { kind: "unreported" }, cost: { kind: "none" } });
    }
    const after = prior && {
      kind: "next-round",
      attemptId: prior.attemptId,
      predecessor: { ...prior.slot, storeId: STORE },
    };
    const identify = {
      receiptId: receipt.receiptId,
      nativeKey,
      binding: BINDING,
      ...(after && { after }),
    };
    const assigned = ledger("identifyAndAssign", identify, assignment);
    if (assigned.outcome !== "assigned")
      throw new Error(`T3 refused the assignment: ${JSON.stringify(assigned)}`);
    const attemptId = String(assigned.attemptId);
    const record = {
      assignment: { ...assignment, attemptId },
      payload: { body: String(saved.body), attachments: [] },
      generation: control().generation,
      storeId: STORE,
      epoch,
    };
    const sealed = () =>
      String(
        row(
          "SELECT assignment_digest FROM factory_accounting_attempt WHERE attempt_id = ?",
          attemptId,
        )!.assignment_digest,
      );
    const { factoryId } = receipt;
    materialized.set(attemptId, { seal: sealed(), record, factoryId });
    const eligibility = decide({ attemptId, binding: BINDING, seal: sealed() }, time);
    if (eligibility.kind !== "eligible")
      throw new Error(`Accounts refused the fixture: ${JSON.stringify(eligibility)}`);
    const reserved = ledger("reserve", {
      attemptId,
      policyId: POLICY,
      session: { epoch, storeId: STORE },
      validUntil: 50_000,
      bound: { tokens: 1000, cash: null },
      eligibility,
    });
    // Reserving reseals the attempt; Accounts' saved work follows the seal T3 proves at dispatch.
    materialized.set(attemptId, { seal: sealed(), record, factoryId });
    workers.set(attemptId, { attemptId, workerId: "worker-1" });
    return { attemptId, outcome: reserved.outcome };
  };

  /** Accounts' real decision for the work a receipt would become, asked before T3 claims it. */
  const preclaim = (receipt: FactorySavedInput, at: number) => {
    const attemptId = `preview-${receipt.receiptId}`;
    const slot = {
      storageId: STORAGE,
      entry: "streamSimple",
      conversationId: 1,
      taskId: 1,
      attempt: 1,
    };
    const { epoch, saved, assignment } = workOf(receipt, slot as NativeSlot);
    const record = {
      assignment: { ...assignment, attemptId },
      payload: { body: String(saved.body), attachments: [] },
      generation: control().generation,
      storeId: STORE,
      epoch,
    };
    materialized.set(attemptId, { seal: attemptId, record, factoryId: receipt.factoryId });
    return decide({ attemptId, binding: BINDING, seal: attemptId }, at);
  };
  const claimGate = (change: Record<string, unknown> = {}) => ({
    conversationIdle: true,
    now: () => time,
    eligibility: preclaim,
    expected: { payer: PAYER, routeId: "route-1", providerInstanceId: "provider-1" },
    ...change,
  });

  // A gated `probe` tool: each call is its own tool attempt under an in-memory grant, finishing when `tool` does.
  const toolGrants = new Map<string, DispatchGrant>();
  const probe: FactorySessionTool = {
    tool: {
      name: "probe",
      description: "Offline fixture only",
      parameters: { type: "object", properties: {} },
    },
    identify: ({ taskId, callId }) => {
      const sent = {
        attemptId: `tool:${taskId}:${callId}`,
        receiptId: "receipt-tool",
        kind: "tool",
        target: `tool/${taskId}/${callId}`,
      } as const;
      toolGrants.set(sent.attemptId, {
        ...sent,
        workerId: "worker-1",
        epoch: control().ownerEpoch,
        storeId: STORE,
        instanceId,
        generation: control().generation,
        expiresAt: 100_000,
        revoked: false,
      });
      workers.set(sent.attemptId, { attemptId: sent.attemptId, workerId: "worker-1" });
      return sent;
    },
    transport: async () => {
      await tool?.();
      return { output: [{ type: "text" as const, text: "probe result" }] };
    },
  };

  const daemon = daemonStore();
  const openGate = () =>
    openDispatchGate({
      control: control(),
      store: daemon.store,
      owner: { workerId: "worker-1", epoch: control().ownerEpoch, storeId: STORE },
      grant: (attemptId) => toolGrants.get(attemptId),
      worker: (attemptId) => workers.get(attemptId),
      now: () => time,
      eligibility: (proof, at) => {
        const verdict = decide(proof, at);
        decisions.push({
          attemptId: proof.attemptId,
          at,
          kind: verdict.kind,
          reason: verdict.reason,
        });
        return verdict;
      },
    });
  const base = (gate: ReturnType<typeof openGate>) =>
    ({
      path: NodePath.join(temp.path, "native.sqlite"),
      control: control(),
      storageId: STORAGE,
      storeIncarnation,
      instanceId,
      gate,
      getModel: (provider, id) => runtime.options.models.getModel(provider, id),
      transport,
      assigned: (slot) => {
        const next = expected.shift();
        if (next === undefined) {
          unexpected.push(slot);
          return undefined;
        }
        const { attemptId, outcome } = reserve(next.receipt, slot);
        const { receiptId } = next.receipt;
        attempts.push({ label: next.label, attemptId, receiptId, slot, reserved: outcome });
        next.beforeDispatch?.();
        return {
          attemptId,
          receiptId: next.receipt.receiptId,
          kind: "model",
          target: factoryTargetOf({ ...slot, storeId: STORE }),
        };
      },
      agent: { model: runtime.model, ...(maxTurns !== undefined && { maxTurns }) },
      ...(tool !== undefined && { tools: [probe] }),
      scan: { pageSize: 1, maxPages: 256 },
      context,
      settings: { ...runtime.options.settings, retry: { enabled: false }, followUpMode: "all" },
      now: () => 0,
      setTimer: () => () => {},
    }) satisfies FactorySessionOptions;
  const openSession = async () => {
    const gate = openGate();
    const session = await openFactoryNativeSession(base(gate));
    sessions.push(session);
    return { session, gate };
  };

  const catalog = (writer: FactoryNativeSession, epoch = owner) => {
    const adopted = owners.get(epoch)!;
    const self: FactoryCatalogOwner = {
      epoch,
      leaseEpoch: `epoch-${epoch}`,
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
    return handle;
  };
  return {
    runtime,
    intake,
    storeIncarnation,
    adopt,
    owner: () => owner,
    control,
    ledger,
    row,
    /** Accounts revokes the grant, or restores it; T3's own ledger does not learn of it. */
    revoke: (revoked = true) => {
      grants.get(GRANT)!.revoked = revoked;
    },
    accounts,
    preclaim,
    claimGate,
    tick: (to: number) => (time = to),
    expected,
    attempts,
    unexpected,
    decisions,
    daemon,
    openSession,
    catalog,
    [Symbol.asyncDispose]: async () => {
      for (const handle of catalogs) handle.close();
      for (const session of sessions) await session.close();
      for (const owned of controls) owned.close();
      temp.remove();
    },
  };
}
type World = Awaited<ReturnType<typeof makeWorld>>;
type Catalog = ReturnType<World["catalog"]>;

/** The exact envelope T3 saves for `name` in `factoryId`; its body is the text the model later sees. */
const envelope = (name: string, factoryId: string) => ({
  environmentId: ENVIRONMENT,
  sourceNamespace: "source-1",
  requestId: name,
  instanceId,
  factoryId,
  revisionId: `rev-${factoryId}`,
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
  epoch: `epoch-${world.owner()}`,
  ordinal: world.owner(),
});
const t3Call = (world: World, method: string, ...args: unknown[]) =>
  t3(world.intake, "call", method, instanceId, JSON.stringify(args)) as Promise<
    { outcome: string } & Record<string, unknown>
  >;
const deliveryGate = (
  factoryId: string,
  claim: FactoryDeliveryGate["claim"],
  generation = 0,
): FactoryDeliveryGate => ({
  grant: { instanceId, factoryId, operation: "deliver" },
  control: { instanceId, generation, releasedGeneration: generation, holdGeneration: null },
  workspace: "ready",
  recheck: () => null,
  claim,
});

/**
 * T3 saves and the current owner claims `name`, the catalog delivers it and, unless told otherwise, T3 acknowledges.
 * With `runs`, the model attempt its run reaches is the one T3 expects next, for this receipt.
 */
async function admit(
  world: World,
  catalog: Catalog,
  name: string,
  factoryId: string,
  { acknowledge = true, runs = false } = {},
) {
  const extra = JSON.stringify({
    envelope: envelope(name, factoryId),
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
  if (runs) world.expected.push({ receipt, label: name });
  const result = await catalog.deliver(receipt, deliveryGate(factoryId, claim));
  expect(result).toMatchObject({ outcome: "accepted" });
  if (acknowledge) {
    const reply = { operation: "deliver", receiptId: receipt.receiptId, result };
    const args = JSON.stringify([receipt, ownerProof(world), reply]);
    expect((await t3(world.intake, "call", "settle", instanceId, args)).outcome).toBe("settled");
  }
  return receipt;
}
const define = (catalog: Catalog, factoryId: string) =>
  catalog.define({
    commandId: `define-${factoryId}`,
    factoryId,
    revisionId: `rev-${factoryId}`,
    previousRevisionId: null,
    projectId: "project-1",
    workspaceRef: `workspace:${factoryId}`,
    definitionDigest: sha(factoryId),
  });
/** "ok", or the refusal a call failed with. */
const attempt = async (run: () => unknown) => {
  try {
    await run();
    return "ok";
  } catch (error) {
    const failed = error as { reason?: string; cause?: { reason?: string }; message?: string };
    return failed.reason ?? failed.cause?.reason ?? failed.message ?? "failed";
  }
};

/** One call on T3's intake opened in this process, as the owner's daemon holds it. */
const inProcess = (world: World, use: (store: Intake) => Effect.Effect<Outcome, Error>) =>
  // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- A plain async joined test: the claim gate's Accounts readers cannot cross to a T3 subprocess.
  Effect.runPromise(Effect.scoped(Effect.flatMap(openIntake(world.intake), use)));
const gatedClaim = (
  world: World,
  receipt: FactorySavedInput,
  gate: object,
  owner: ReturnType<typeof ownerProof> = ownerProof(world),
) => inProcess(world, (store) => store.claim(receipt, owner, LIMITS, gate));
/** T3's delivery head of `receipt`'s target, read by the current owner. */
const headOf = async (world: World, receipt: FactorySavedInput) => {
  const read = await inProcess(world, (store) =>
    store.deliveryHeads(instanceId, ownerProof(world), LIMITS),
  );
  const heads = read.heads as ReadonlyArray<{ readonly receiptId: string }> | undefined;
  return heads?.find((head) => head.receiptId === receipt.receiptId) ?? read;
};
const saveReceipt = async (world: World, name: string, factoryId: string) =>
  (await t3Call(world, "accept", envelope(name, factoryId))).receipt as FactorySavedInput;
const idleOf = (session: FactoryNativeSession, factoryId: string) =>
  session.conversationIdle({ storageId: STORAGE, factoryId, targetReservation: "main" });
const deliveryRows = (world: World) =>
  Number(world.row("SELECT count(*) AS n FROM factory_intake_delivery")!.n);
/** The catalog delivers a claimed receipt whose run T3 expects next, and T3 acknowledges it. */
async function handOver(
  world: World,
  catalog: Catalog,
  receipt: FactorySavedInput,
  claim: Outcome,
  generation = 0,
) {
  world.expected.push({ receipt, label: receipt.requestId });
  const gate = deliveryGate(receipt.factoryId, claim as unknown as FactoryReceiptClaim, generation);
  const result = await catalog.deliver(receipt, gate);
  const reply = { operation: "deliver", receiptId: receipt.receiptId, result };
  return [
    result.outcome,
    (await t3Call(world, "settle", receipt, ownerProof(world), reply)).outcome,
  ];
}
const waiting = (reason: string, detail: string, recheckAt: number | null = null) => ({
  outcome: "waiting",
  reason,
  detail,
  recheckAt,
});

it("joins queue, run, Stop, restart, Resume, Repeat or Leave and Accounts' check at dispatch offline", async () => {
  const rejections: unknown[] = [];
  const rejected = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", rejected);
  using _rejections = { [Symbol.dispose]: () => process.off("unhandledRejection", rejected) };
  const cut = Promise.withResolvers<void>();
  const entered = { A1: Promise.withResolvers<void>(), B1: Promise.withResolvers<void>() };
  const starts: string[] = [];
  const step: Step = async (transcript) => {
    const last = sentUsers(transcript).at(-1)!;
    starts.push(last);
    if (last === "A1" || last === "B1") {
      entered[last].resolve();
      await cut.promise;
    }
    return `answer ${last}`;
  };
  await using world = await makeWorld(Array.from({ length: 6 }, () => step));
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

  // 1. Queue and run: A1 runs on factory-a with A2 queued behind it, B1 runs on factory-b. T3 reserves each model
  // attempt on Accounts' eligible decision, and the gate asks Accounts again before the provider starts.
  let { session } = await world.openSession();
  const first = world.catalog(session);
  define(first, "factory-a");
  define(first, "factory-b");
  const pendingA1 = admit(world, first, "A1", "factory-a", { runs: true });
  await entered.A1.promise;
  const a1 = await pendingA1;
  const a2 = await admit(world, first, "A2", "factory-a", { acknowledge: false });
  const pendingB1 = admit(world, first, "B1", "factory-b", { runs: true });
  await entered.B1.promise;
  const b1 = await pendingB1;
  const running = { starts: starts.slice(), consumed: world.daemon.consumed().length };

  // 2. Stop while both are in flight; owner 2 reopens paused, settles, recovers both runs and resolves the Stop.
  const stopped = (await t3(world.intake, "stop", "stop-1", instanceId)).stop?.generation;
  cut.resolve();
  const held = await attempt(() => session.waitForIdle());
  first.close();
  await session.close();
  await world.adopt(2, { ready: false, generation: 1 });
  ({ session } = await world.openSession());
  // Reopened paused with unsettled work: no conversation is idle, and asking wakes nothing.
  const pausedIdle = await idleOf(session, "factory-a");
  const stillPaused = (await session.inspect()).scheduling;
  const settled = (await session.settleHeld()).length;
  await session.close();
  ({ session } = await world.openSession());
  const recovered = await session.recoverInterrupted();
  const [runA, runB] = recovered.interrupted;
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
  const reports: unknown[] = [];
  for (const run of [runA!, runB!])
    reports.push(
      JSON.parse(JSON.stringify(await session.attributeRun({ storageId: STORAGE, run }))),
    );
  const evidence = { kind: "absent", owner: ownerProof(world), stopId: "stop-1", generation: 1 };
  const resolved = await t3Call(world, "resolveStop", instanceId, evidence, [
    { storageId: STORAGE, coverage: "complete", runs: reports },
  ]);

  // 3. A person leaves B1 and repeats A1; under the Stop the repeat waits held.
  const decide = (receipt: FactorySavedInput, choice: "repeat" | "leave") =>
    t3Call(world, "decideInterrupted", {
      instanceId,
      decisionId: `${choice}-${receipt.body}`,
      receiptId: receipt.receiptId,
      choice,
      authority: { kind: "person", actorId: "person-1", sessionId: "session-1" },
    });
  const left = await decide(b1, "leave");
  const repeated = await decide(a1, "repeat");
  const a1r = repeated.receipt as FactorySavedInput;
  const heldClaim = (await claimOf(a1r)).outcome;

  // The person's Resume: the survey seeds the kept queue, A2's inherited claim settles, and the repeat claims but
  // waits while A1's interrupted run still holds its queue.
  session.seedFromSurvey(await session.survey({ storageId: STORAGE }));
  const resumed = (await t3(world.intake, "resume", "stop-1", instanceId)).outcome;
  const acknowledge = async (receipt: FactorySavedInput, result: unknown) => {
    const reply = { operation: "deliver", receiptId: receipt.receiptId, result };
    return (await t3Call(world, "settle", receipt, ownerProof(world), reply)).outcome;
  };
  const inherited = await claimOf(a2);
  const a2Settled = await acknowledge(
    a2,
    await second.deliver(a2, deliveryGate("factory-a", inherited, 1)),
  );
  const repeatClaim = await claimOf(a1r);
  const waiting = await second.deliver(a1r, deliveryGate("factory-a", repeatClaim, 1));

  // Releasing A1's queue runs A2 only, reserved under generation 1 and epoch-2; nothing repeats by itself.
  starts.length = 0;
  world.expected.push({ receipt: a2, label: "A2" });
  const released = await session.releaseQueued({
    storageId: STORAGE,
    permissionId: "permission-1",
    actor: { kind: "person", id: "person-1" },
    instanceId,
    epoch: "epoch-2",
    authority: { kind: "released", stopId: "stop-1", generation: 1 },
    interrupted: runA!,
  });
  session.resume();
  await session.waitForIdle();
  const a2Attempt = world.attempts.at(-1)!;
  const a2Reservation = JSON.parse(
    String(
      world.row(
        "SELECT reservation_json FROM factory_accounting_attempt WHERE attempt_id = ?",
        a2Attempt.attemptId,
      )!.reservation_json,
    ),
  ) as { eligibility: { generation: number }; session: { epoch: string } };

  // 4. The repeat is delivered and T3 reserves its attempt while Accounts is eligible; Accounts then revokes the grant
  // before the provider starts. The gate asks Accounts at dispatch and refuses: nothing is consumed or started, and no
  // other payer or route is tried.
  const receiptRow = (receipt: FactorySavedInput) =>
    JSON.stringify(
      world.row("SELECT * FROM factory_intake_receipt WHERE receipt_id = ?", receipt.receiptId),
    );
  const before = receiptRow(a1r);
  world.expected.push({
    receipt: a1r,
    label: "A1r-1",
    beforeDispatch: () => world.revoke(),
  });
  const delivered = (await second.deliver(a1r, deliveryGate("factory-a", repeatClaim, 1))).outcome;
  const idle = await attempt(() => session.waitForIdle());
  const refused = world.attempts.at(-1)!;
  const task = await session.getTask(refused.slot.taskId as TaskId);

  // T3 closes the revoked reservation and records its absence from the daemon's store, which never staged it.
  await session.close();
  const reopened = await world.openSession();
  session = reopened.session;
  const classified = reopened.gate.outcome(refused.attemptId);
  world.tick(2_000);
  const closed = world.ledger("close", refused.attemptId, "revoked");
  world.tick(2_001);
  const lookup = world.ledger("recordLookup", {
    attemptId: refused.attemptId,
    storeId: STORE,
    closeId: closed.closeId,
    observedAt: 2_001,
    result: world.daemon.store.find(refused.attemptId) === undefined ? "absent" : "consumed",
  });
  // The failed run keeps waiting and says why: no automatic repeat, no start elsewhere.
  const parked = (await session.recoverInterrupted()).parked.map(({ conversationId, reason }) => ({
    conversationId,
    reason,
  }));
  const decisions = (
    (await t3Call(world, "interruptedDecisions", instanceId)) as unknown as Array<{
      readonly choice: string;
      readonly receiptId: string;
    }>
  ).map(({ choice, receiptId }) => [
    choice,
    receiptId === a1.receiptId ? "A1" : receiptId === b1.receiptId ? "B1" : receiptId,
  ]);

  expect({
    running,
    stopped,
    held,
    paused: [pausedIdle, stillPaused],
    settled: settled > 0,
    recovered: recovered.interrupted.map(({ reason, inputs, queued }) => [
      reason,
      inputs.length,
      queued.length,
    ]),
    readiness,
    resolved: resolved.outcome,
    left: [left.outcome, left.receipt],
    repeated: [repeated.outcome, a1r.heldByGeneration, a1r.body],
    heldClaim,
    resumed,
    custody: [inherited.outcome, a2Settled, repeatClaim.outcome, waiting],
    released: released.outcome,
    a2: [a2Attempt.label, a2Reservation.eligibility.generation, a2Reservation.session.epoch],
    delivered,
    idle,
    // Accounts' real decision at each gate check: before staging and again under T3's lock.
    asked: world.attempts.map(({ label, attemptId }) => [
      label,
      world.decisions
        .filter((decision) => decision.attemptId === attemptId)
        .map(({ kind, reason }) => (kind === "wait" ? `wait: ${String(reason)}` : kind)),
    ]),
    refusal: {
      task: task?.state,
      staged: world.daemon.staged.includes(refused.attemptId),
      consumed: world.daemon.consumed().includes(refused.attemptId),
      receipt: receiptRow(a1r) === before,
      classified,
    },
    ledger: [closed.outcome, lookup.outcome],
    parked,
    starts,
    attempts: world.attempts.map(({ label, reserved }) => [label, reserved]),
    unexpected: world.unexpected,
    consumed: world.daemon.consumed().length,
    decisions,
    rejections,
  }).toEqual({
    running: { starts: ["A1", "B1"], consumed: 2 },
    stopped: 1,
    held: "held",
    paused: [false, "paused"],
    settled: true,
    recovered: [
      ["aborted", 1, 1],
      ["aborted", 1, 0],
    ],
    readiness: "ready",
    resolved: "resolved",
    left: ["decided", null],
    repeated: ["decided", 1, "Synthetic text A1"],
    heldClaim: "held",
    resumed: "released",
    custody: [
      "replayed",
      "settled",
      "claimed",
      { outcome: "deferred", reason: "recovery-pending" },
    ],
    released: "released",
    a2: ["A2", 1, "epoch-2"],
    delivered: "accepted",
    idle: "ok",
    // The revoked repeat is refused at the check before staging, though T3's ledger alone still proved it.
    asked: [
      ["A1", ["eligible", "eligible"]],
      ["B1", ["eligible", "eligible"]],
      ["A2", ["eligible", "eligible"]],
      ["A1r-1", ["wait: grant-revoked"]],
    ],
    refusal: {
      task: {
        status: "terminal",
        outcome: { status: "faulted", error: { message: "Factory dispatch refused: ineligible" } },
      },
      staged: false,
      consumed: false,
      receipt: true,
      // The native slot was reached, so the gate alone cannot call it unused.
      classified: "uncertain",
    },
    ledger: ["closed", "not-sent"],
    parked: [{ conversationId: refused.slot.conversationId, reason: "ineligible-failure" }],
    // After Resume: A2 once; neither A1 nor the left B1 started again, and the revoked repeat never started.
    starts: ["A2"],
    attempts: [
      ["A1", "reserved"],
      ["B1", "reserved"],
      ["A2", "reserved"],
      ["A1r-1", "reserved"],
    ],
    unexpected: [],
    consumed: 3,
    decisions: [
      ["repeat", "A1"],
      ["leave", "B1"],
    ],
    rejections: [],
  });
});

it.each(["model_error", "turn_limit"] as const)(
  "waits for a person's Repeat or Leave of every receipt a complete failure left, while its store continues: %s",
  async (reason) => {
    const rejections: unknown[] = [];
    const rejected = (cause: unknown) => rejections.push(cause);
    process.on("unhandledRejection", rejected);
    using _rejections = { [Symbol.dispose]: () => process.off("unhandledRejection", rejected) };
    const p0Cut = Promise.withResolvers<void>();
    const p0Entered = Promise.withResolvers<void>();
    const toolCut = Promise.withResolvers<void>();
    const toolEntered = Promise.withResolvers<void>();
    const modelCut = Promise.withResolvers<void>();
    const modelEntered = Promise.withResolvers<void>();
    const starts: string[] = [];
    let probed = false;
    const step: Step = async (transcript, helpers) => {
      const last = sentUsers(transcript).at(-1)!;
      const afterTool = transcript.messages.some((message) => message.role === "toolResult");
      starts.push(afterTool ? `${last}+tool` : last);
      if (last === "P0") {
        p0Entered.resolve();
        await p0Cut.promise;
        return "answer P0";
      }
      if (!probed) {
        probed = true;
        return helpers.reply(helpers.call("probe", {}));
      }
      if (!afterTool) return `answer ${last}`;
      modelEntered.resolve();
      await modelCut.promise;
      return { ...helpers.reply("failed"), stopReason: "error", errorMessage: "synthetic failure" };
    };
    const tool = async () => {
      toolEntered.resolve();
      await toolCut.promise;
    };
    await using world = await makeWorld(
      Array.from({ length: 12 }, () => step),
      { tool, ...(reason === "turn_limit" && { maxTurns: 1 }) },
    );
    let { session } = await world.openSession();
    let catalog = world.catalog(session);
    define(catalog, "factory-a");
    define(catalog, "factory-b");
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
    const settle = async (receipt: FactorySavedInput, result: unknown) =>
      (
        await t3Call(world, "settle", receipt, ownerProof(world), {
          operation: "deliver",
          receiptId: receipt.receiptId,
          result,
        })
      ).outcome;

    // What waited behind P0 starts one run, which calls the tool. For a model error A1 and A2 are its inputs and B
    // waits behind it; the turn limit ends A1's run at its tool round with nothing kept.
    const p0 = await admit(world, catalog, "P0", "factory-a", { runs: true });
    await p0Entered.promise;
    const a1 = await admit(world, catalog, "A1", "factory-a");
    world.expected.push({ receipt: a1, label: "A1" });
    const a2 =
      reason === "model_error" ? await admit(world, catalog, "A2", "factory-a") : undefined;
    if (a2 !== undefined) world.expected.push({ receipt: a2, label: "A2+tool" });
    p0Cut.resolve();
    await toolEntered.promise;
    toolCut.resolve();
    if (reason === "model_error") await modelEntered.promise;
    const b = reason === "model_error" ? await admit(world, catalog, "B", "factory-a") : undefined;
    modelCut.resolve();
    await session.waitForIdle();

    // After a restart the failure accounts for its conversation: the store takes fresh work elsewhere, but not there.
    catalog.close();
    await session.close();
    ({ session } = await world.openSession());
    const recovered = await session.recoverInterrupted();
    const run = recovered.parked[0]?.run;
    if (run === undefined) throw new Error(`Unparked fixture: ${JSON.stringify(recovered)}`);
    catalog = world.catalog(session);
    session.seedFromSurvey(await session.survey({ storageId: STORAGE }));
    session.resume();
    const z1 = await admit(world, catalog, "Z1", "factory-b", { runs: true });
    await session.waitForIdle();
    const fresh = (await t3(
      world.intake,
      "claim",
      "F1",
      instanceId,
      JSON.stringify({
        envelope: envelope("F1", "factory-a"),
        owner: ownerProof(world),
        limits: LIMITS,
      }),
    )) as unknown as { readonly receipt: FactorySavedInput; readonly claim: FactoryReceiptClaim };
    const deferred = await catalog.deliver(fresh.receipt, deliveryGate("factory-a", fresh.claim));

    // T3 records the run as the writer attributed it; a person then decides each receipt.
    const report = JSON.parse(
      JSON.stringify(await session.attributeRun({ storageId: STORAGE, run })),
    ) as { readonly run: { readonly reason: string; readonly toolCalls: ReadonlyArray<unknown> } };
    const recorded = await t3Call(
      world,
      "recordInterrupted",
      instanceId,
      ownerProof(world),
      "boot-1",
      [{ storageId: STORAGE, coverage: "complete", runs: [report] }],
    );
    const release = () =>
      session.releaseQueued({
        storageId: STORAGE,
        permissionId: "permission-1",
        actor: { kind: "person", id: "person-1" },
        instanceId,
        epoch: "epoch-1",
        authority: { kind: "open", generation: 0 },
        interrupted: run,
      });
    const decide = (receipt: FactorySavedInput, choice: "repeat" | "leave") =>
      t3Call(world, "decideInterrupted", {
        instanceId,
        decisionId: `${choice}-${receipt.body}`,
        receiptId: receipt.receiptId,
        choice,
        authority: { kind: "person", actorId: "person-1", sessionId: "session-1" },
      });
    const refusal = async () => {
      const result = await release();
      return result.outcome === "refused" ? result.reason : result.outcome;
    };
    const pending = [await refusal()];
    const left = await decide(a1, "leave");
    if (a2 !== undefined) pending.push(await refusal());
    const repeated = a2 === undefined ? undefined : await decide(a2, "repeat");
    const waiting = starts.length;

    // Releasing runs only what was kept; the repeat passes the ordinary claim and delivery once.
    if (b !== undefined) world.expected.push({ receipt: b, label: "B" });
    const released = await release();
    await session.waitForIdle();
    // The conversation takes fresh input again, in claim order before the repeat.
    world.expected.push({ receipt: fresh.receipt, label: "F1" });
    const freshClaim = await claimOf(fresh.receipt);
    const freshResult = await catalog.deliver(fresh.receipt, deliveryGate("factory-a", freshClaim));
    const admitted = [freshResult.outcome, await settle(fresh.receipt, freshResult)];
    await session.waitForIdle();
    let again: unknown;
    const repeat = repeated?.receipt as FactorySavedInput | undefined;
    if (repeat !== undefined) {
      const claim = await claimOf(repeat);
      world.expected.push({ receipt: repeat, label: "A2r" });
      const result = await catalog.deliver(repeat, deliveryGate("factory-a", claim));
      again = [claim.outcome, result.outcome, await settle(repeat, result)];
      await session.waitForIdle();
    }
    // After a reopen nothing is parked and the conversation still takes fresh input.
    catalog.close();
    await session.close();
    ({ session } = await world.openSession());
    const reopened = (await session.recoverInterrupted()).parked;
    catalog = world.catalog(session);
    session.resume();
    const g1 = await admit(world, catalog, "G1", "factory-a", { runs: true });
    await session.waitForIdle();

    expect({
      parked: recovered.parked.map((queue) => [
        queue.reason,
        queue.run?.reason,
        queue.queued.length,
      ]),
      attributed: [report.run.reason, report.run.toolCalls.length],
      answered: [p0.body, z1.body],
      deferred,
      recorded: recorded.outcome,
      pending,
      decided: [left.outcome, repeated?.outcome],
      waiting: starts.slice(0, waiting),
      released: released.outcome,
      again,
      admitted,
      reopened,
      reopenedFresh: g1.body,
      starts: starts.slice(waiting),
      unexpected: world.unexpected,
      rejections,
    }).toEqual({
      parked: [["ineligible-failure", reason, b === undefined ? 0 : 1]],
      attributed: [reason, 1],
      answered: ["Synthetic text P0", "Synthetic text Z1"],
      deferred: { outcome: "deferred", reason: "recovery-pending" },
      recorded: "recorded",
      // Every receipt of the run needs its person's decision; one of two is not enough.
      pending: a2 === undefined ? ["decision-pending"] : ["decision-pending", "decision-pending"],
      decided: ["decided", a2 === undefined ? undefined : "decided"],
      waiting: reason === "model_error" ? ["P0", "A2", "A2+tool", "Z1"] : ["P0", "A1", "Z1"],
      released: "released",
      again: repeat === undefined ? undefined : ["claimed", "accepted", "settled"],
      admitted: ["accepted", "settled"],
      reopened: [],
      reopenedFresh: "Synthetic text G1",
      // Neither failed input starts again by itself; a repeat runs once as new work.
      starts: reason === "model_error" ? ["B", "F1", "A2", "G1"] : ["F1", "G1"],
      unexpected: [],
      rejections: [],
    });
  },
);

it("waits before a claim while the account is ineligible, across a restart and under Stop, with no other payer", async () => {
  const rejections: unknown[] = [];
  const rejected = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", rejected);
  using _rejections = { [Symbol.dispose]: () => process.off("unhandledRejection", rejected) };
  const starts: string[] = [];
  const step: Step = async (transcript) => {
    const last = sentUsers(transcript).at(-1)!;
    starts.push(last);
    return `answer ${last}`;
  };
  await using world = await makeWorld(Array.from({ length: 4 }, () => step));
  let { session } = await world.openSession();
  let catalog = world.catalog(session);
  define(catalog, "factory-a");
  const s = await saveReceipt(world, "S", "factory-a");
  const claimS = async () =>
    gatedClaim(world, s, world.claimGate({ conversationIdle: await idleOf(session, "factory-a") }));

  // Each ineligible answer of Accounts' real decision leaves S unclaimed, in order.
  const waits: unknown[] = [];
  world.accounts.credential = "unverified";
  waits.push(await claimS());
  world.accounts.credential = "verified";
  world.accounts.payerRef = "payer-2";
  waits.push(await claimS());
  world.accounts.payerRef = PAYER.ref;
  world.revoke();
  waits.push(await claimS());
  world.revoke(false);
  world.accounts.quota.set("factory-a", {
    status: "exhausted",
    resetAt: 5_000,
    validUntil: 100_000,
  });
  waits.push(await claimS());
  // An eligible decision for any other payer, route or instance is refused, never used.
  const others: unknown[] = [];
  world.accounts.quota.delete("factory-a");
  for (const change of [
    { payer: { kind: "directApi", ref: "payer-2" } },
    { payer: { kind: "account", ref: PAYER.ref } },
    { routeId: "route-2" },
    { providerInstanceId: "provider-2" },
  ]) {
    const eligibility = (receipt: FactorySavedInput, at: number) => ({
      ...world.preclaim(receipt, at),
      ...change,
    });
    others.push(await gatedClaim(world, s, world.claimGate({ eligibility })));
  }
  world.accounts.quota.set("factory-a", {
    status: "exhausted",
    resetAt: 5_000,
    validUntil: 100_000,
  });
  const unclaimed = {
    deliveries: deliveryRows(world),
    heads: await headOf(world, s),
    survey: await session.survey({ storageId: STORAGE }),
    starts: starts.length,
  };

  // A full restart: T3 still holds S in order, and the next owner's same claim still waits.
  const owner1 = ownerProof(world);
  const idleBefore = await idleOf(session, "factory-a");
  catalog.close();
  await session.close();
  await world.adopt(2);
  ({ session } = await world.openSession());
  const recovered = await session.recoverInterrupted();
  catalog = world.catalog(session);
  session.seedFromSurvey(await session.survey({ storageId: STORAGE }));
  session.resume();
  const reopened = { heads: await headOf(world, s), claim: await claimS() };

  // At the reset with fresh quota, the same claim claims once and S runs once.
  world.tick(5_000);
  world.accounts.quota.delete("factory-a");
  const claimed = await claimS();
  const ran = await handOver(world, catalog, s, claimed);
  await session.waitForIdle();
  // The retired owner's claim, on its idle reading from before the takeover, is stale.
  const retired = await gatedClaim(
    world,
    s,
    world.claimGate({ conversationIdle: idleBefore }),
    owner1,
  );

  // An active Stop holds a waiting receipt even once Accounts finds it eligible again.
  const w = await saveReceipt(world, "W", "factory-a");
  const claimW = async () =>
    gatedClaim(world, w, world.claimGate({ conversationIdle: await idleOf(session, "factory-a") }));
  world.accounts.quota.set("factory-a", {
    status: "exhausted",
    resetAt: 9_000,
    validUntil: 100_000,
  });
  const waitingW = await claimW();
  const stopped = (await t3(world.intake, "stop", "stop-1", instanceId)).stop?.generation;
  world.accounts.quota.delete("factory-a");
  const heldW = await claimW();

  const head = (receipt: FactorySavedInput) => ({
    receiptId: receipt.receiptId,
    sequence: receipt.sequence,
    state: "candidate",
    refusal: null,
  });
  expect({
    waits,
    others,
    unclaimed,
    recovered: [recovered.interrupted, recovered.parked],
    reopened,
    claimed: claimed.outcome,
    ran,
    retired,
    waitingW,
    stopped,
    heldW,
    deliveries: deliveryRows(world),
    starts,
    attempts: world.attempts.map(({ label, reserved }) => [label, reserved]),
    unexpected: world.unexpected,
    rejections,
  }).toEqual({
    waits: [
      waiting("sign-in", "sign-in-required"),
      waiting("sign-in", "account-changed"),
      waiting("grant", "grant-revoked"),
      waiting("quota", "quota-exhausted", 5_000),
    ],
    others: Array.from({ length: 4 }, () => ({ outcome: "refused", reason: "wrong-payer" })),
    unclaimed: {
      deliveries: 0,
      heads: head(s),
      // No native binding, input, wait or resume entry exists for a receipt T3 never claimed.
      survey: expect.objectContaining({ bindings: [], admissions: [] }),
      starts: 0,
    },
    recovered: [[], []],
    reopened: {
      heads: head(s),
      claim: waiting("quota", "quota-exhausted", 5_000),
    },
    claimed: "claimed",
    ran: ["accepted", "settled"],
    retired: { outcome: "stale", reason: "owner" },
    waitingW: waiting("quota", "quota-exhausted", 9_000),
    stopped: 1,
    heldW: { outcome: "held", holdGeneration: 1 },
    deliveries: 1,
    starts: ["S"],
    attempts: [["S", "reserved"]],
    unexpected: [],
    rejections: [],
  });
});

it("hands a conversation its next receipt only once nothing of it runs, while other conversations continue", async () => {
  const rejections: unknown[] = [];
  const rejected = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", rejected);
  using _rejections = { [Symbol.dispose]: () => process.off("unhandledRejection", rejected) };
  const cut = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const starts: string[] = [];
  const step: Step = async (transcript) => {
    const last = sentUsers(transcript).at(-1)!;
    starts.push(last);
    if (last === "A1") {
      entered.resolve();
      await cut.promise;
    }
    return `answer ${last}`;
  };
  await using world = await makeWorld(Array.from({ length: 4 }, () => step));
  const { session } = await world.openSession();
  const catalog = world.catalog(session);
  define(catalog, "factory-a");
  define(catalog, "factory-b");
  const a1 = await saveReceipt(world, "A1", "factory-a");
  const a2 = await saveReceipt(world, "A2", "factory-a");
  const admitted = async (receipt: FactorySavedInput) =>
    (await session.survey({ storageId: STORAGE })).admissions.filter(
      (admission) => admission.claim.receiptId === receipt.receiptId,
    ).length;
  const beforeBinding = await idleOf(session, "factory-a");

  // Two claims of the same head, the second cut inside the first's check, claim it once; two deliveries of that
  // claim place one native input.
  const racing: Outcome[] = [];
  const first = await inProcess(world, (store) =>
    Effect.gen(function* () {
      const rival = yield* openIntake(world.intake);
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The rival claim must commit inside this claim's synchronous check.
      const run = Effect.runSyncWith(yield* Effect.context<never>());
      const eligibility = (receipt: FactorySavedInput, at: number) => {
        racing.push(run(rival.claim(a1, ownerProof(world), LIMITS, world.claimGate())));
        return world.preclaim(receipt, at);
      };
      return yield* store.claim(a1, ownerProof(world), LIMITS, world.claimGate({ eligibility }));
    }).pipe(Effect.scoped),
  );
  world.expected.push({ receipt: a1, label: "A1" });
  const claim = racing[0] as unknown as FactoryReceiptClaim;
  const twice = await Promise.all([
    catalog.deliver(a1, deliveryGate("factory-a", claim)),
    catalog.deliver(a1, deliveryGate("factory-a", claim)),
  ]);
  await entered.promise;
  const placed = await admitted(a1);

  // A1 runs unsettled: a stale idle reading cannot pass T3's order, so A2 stays behind it.
  const blocked = await gatedClaim(world, a2, world.claimGate({ conversationIdle: true }));
  const reply = { operation: "deliver", receiptId: a1.receiptId, result: twice[0] };
  const a1Settled = (await t3Call(world, "settle", a1, ownerProof(world), reply)).outcome;
  // Acknowledged but still running: T3's order lets A2 pass, the native conversation does not.
  const running = await idleOf(session, "factory-a");
  const busy = await gatedClaim(world, a2, world.claimGate({ conversationIdle: running }));
  const a2WhileRunning = [await admitted(a2), deliveryRows(world)];

  // The account runs out while A1 runs; once A1 ends, A2 waits for the reset without entering Pi Durable.
  world.accounts.quota.set("factory-a", {
    status: "exhausted",
    resetAt: 7_000,
    validUntil: 100_000,
  });
  cut.resolve();
  await session.waitForIdle();
  const ended = await idleOf(session, "factory-a");
  const a2Waits = await gatedClaim(world, a2, world.claimGate({ conversationIdle: ended }));

  // Another conversation with an eligible account claims, runs and completes while A2 waits unclaimed.
  const b1 = await saveReceipt(world, "B1", "factory-b");
  const idleB = await idleOf(session, "factory-b");
  const b1Ran = await handOver(
    world,
    catalog,
    b1,
    await gatedClaim(world, b1, world.claimGate({ conversationIdle: idleB })),
  );
  await session.waitForIdle();
  const a2Unclaimed = [await admitted(a2), await headOf(world, a2)];

  // At the reset A2 claims and runs once.
  world.tick(7_000);
  world.accounts.quota.delete("factory-a");
  const idleA = await idleOf(session, "factory-a");
  const a2Ran = await handOver(
    world,
    catalog,
    a2,
    await gatedClaim(world, a2, world.claimGate({ conversationIdle: idleA })),
  );
  await session.waitForIdle();

  expect({
    beforeBinding,
    race: [racing.map(({ outcome }) => outcome), first.outcome],
    twice: twice.map(({ outcome }) => outcome),
    placed,
    blocked,
    a1Settled,
    running,
    busy,
    a2WhileRunning,
    ended,
    a2Waits,
    idleB,
    b1Ran,
    a2Unclaimed,
    a2Ran,
    admitted: [await admitted(a1), await admitted(a2), await admitted(b1)],
    starts,
    attempts: world.attempts.map(({ label, reserved }) => [label, reserved]),
    unexpected: world.unexpected,
    rejections,
  }).toEqual({
    beforeBinding: true,
    race: [["claimed"], "replayed"],
    twice: ["accepted", "replayed"],
    placed: 1,
    blocked: { outcome: "blocked" },
    a1Settled: "settled",
    running: false,
    busy: { outcome: "busy" },
    a2WhileRunning: [0, 1],
    ended: true,
    a2Waits: waiting("quota", "quota-exhausted", 7_000),
    idleB: true,
    b1Ran: ["accepted", "settled"],
    a2Unclaimed: [
      0,
      { receiptId: a2.receiptId, sequence: a2.sequence, state: "candidate", refusal: null },
    ],
    a2Ran: ["accepted", "settled"],
    admitted: [1, 1, 1],
    starts: ["A1", "B1", "A2"],
    attempts: [
      ["A1", "reserved"],
      ["B1", "reserved"],
      ["A2", "reserved"],
    ],
    unexpected: [],
    rejections: [],
  });
});

it("holds every conversation of a store while an interrupted run there is unrecorded, and its own while it keeps a queue", async () => {
  const cut = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const step: Step = async (transcript) => {
    const last = sentUsers(transcript).at(-1)!;
    if (last === "A1") {
      entered.resolve();
      await cut.promise;
    }
    return `answer ${last}`;
  };
  await using world = await makeWorld(Array.from({ length: 2 }, () => step));
  let { session } = await world.openSession();
  const first = world.catalog(session);
  define(first, "factory-a");
  define(first, "factory-b");
  const pendingA1 = admit(world, first, "A1", "factory-a", { runs: true });
  await entered.promise;
  await pendingA1;
  await admit(world, first, "A2", "factory-a", { acknowledge: false });
  await t3(world.intake, "stop", "stop-1", instanceId);
  cut.resolve();
  await attempt(() => session.waitForIdle());
  first.close();
  await session.close();
  await world.adopt(2, { ready: false, generation: 1 });
  ({ session } = await world.openSession());
  await session.settleHeld();
  await session.close();
  ({ session } = await world.openSession());
  const [runA] = (await session.recoverInterrupted()).interrupted;
  // Scheduling again, with A2 kept behind A1's interrupted run that T3 has not recorded yet.
  session.resume();
  const unrecorded = [await idleOf(session, "factory-a"), await idleOf(session, "factory-b")];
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
  await t3Call(world, "recordDeliveryReadiness", custody);
  const report = JSON.parse(
    JSON.stringify(await session.attributeRun({ storageId: STORAGE, run: runA! })),
  );
  const evidence = { kind: "absent", owner: ownerProof(world), stopId: "stop-1", generation: 1 };
  const resolved = await t3Call(world, "resolveStop", instanceId, evidence, [
    { storageId: STORAGE, coverage: "complete", runs: [report] },
  ]);
  const recorded = [await idleOf(session, "factory-a"), await idleOf(session, "factory-b")];
  expect({
    queued: runA?.queued.length,
    scheduling: (await session.inspect()).scheduling,
    unrecorded,
    resolved: resolved.outcome,
    recorded,
    unexpected: world.unexpected,
  }).toEqual({
    queued: 1,
    scheduling: "running",
    // M-3: an interrupted run T3 has not recorded holds every conversation of its store.
    unrecorded: [false, false],
    resolved: "resolved",
    // Recorded, it holds only its own conversation, whose native queue still keeps A2.
    recorded: [false, true],
    unexpected: [],
  });
});

it("keeps a refusal at dispatch after hand-over cautious and waiting for a person, with or without a tool call", async () => {
  const rejections: unknown[] = [];
  const rejected = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", rejected);
  using _rejections = { [Symbol.dispose]: () => process.off("unhandledRejection", rejected) };
  const starts: string[] = [];
  const step: Step = async (transcript, helpers) => {
    const last = sentUsers(transcript).at(-1)!;
    starts.push(last);
    // U calls the tool; the model call after its result is the one Accounts refuses.
    return last === "U" ? helpers.reply(helpers.call("probe", {})) : `answer ${last}`;
  };
  await using world = await makeWorld(
    Array.from({ length: 6 }, () => step),
    { tool: async () => {} },
  );
  let { session } = await world.openSession();
  let catalog = world.catalog(session);
  for (const factoryId of ["factory-a", "factory-b", "factory-c"]) define(catalog, factoryId);
  const handOverRefused = async (receipt: FactorySavedInput, afterTool: boolean) => {
    const claim = await gatedClaim(world, receipt, world.claimGate());
    const gate = deliveryGate(receipt.factoryId, claim as unknown as FactoryReceiptClaim);
    if (afterTool) world.expected.push({ receipt, label: receipt.requestId });
    world.expected.push({
      receipt,
      label: afterTool ? `${receipt.requestId}+tool` : receipt.requestId,
      beforeDispatch: () => world.revoke(),
    });
    const result = await catalog.deliver(receipt, gate);
    const reply = { operation: "deliver", receiptId: receipt.receiptId, result };
    await t3Call(world, "settle", receipt, ownerProof(world), reply);
    const idle = await attempt(() => session.waitForIdle());
    world.revoke(false);
    return [claim.outcome, result.outcome, idle];
  };

  // Accounts refuses the first model call of T after T3 reserved it: a short race, tool-free.
  const t = await saveReceipt(world, "T", "factory-a");
  const tHanded = await handOverRefused(t, false);
  // Its sibling continues at once, with no release.
  const z = await saveReceipt(world, "Z", "factory-b");
  const zIdle = await idleOf(session, "factory-b");
  const zRan = await handOver(
    world,
    catalog,
    z,
    await gatedClaim(world, z, world.claimGate({ conversationIdle: zIdle })),
  );
  await session.waitForIdle();
  // Accounts refuses U later in its run, after a tool call.
  const u = await saveReceipt(world, "U", "factory-c");
  const uHanded = await handOverRefused(u, true);
  const z2 = await saveReceipt(world, "Z2", "factory-b");
  const z2Idle = await idleOf(session, "factory-b");
  const z2Claim = await gatedClaim(world, z2, world.claimGate({ conversationIdle: z2Idle }));
  const z2Ran = await handOver(world, catalog, z2, z2Claim);
  await session.waitForIdle();

  // Reopened, each refused attempt stays `uncertain`: the native slot was reached.
  catalog.close();
  await session.close();
  const reopened = await world.openSession();
  session = reopened.session;
  const refusedAttempts = world.attempts.filter(({ label }) => label === "T" || label === "U+tool");
  const classified = refusedAttempts.map(({ attemptId }) => reopened.gate.outcome(attemptId));
  const recovered = await session.recoverInterrupted();
  const parked = recovered.parked.map(({ reason, run, ...rest }) => ({
    reason,
    run: [run?.reason, run?.toolCalls.length],
    keys: Object.keys(rest).toSorted(),
  }));
  const reports = [];
  for (const { run } of recovered.parked)
    reports.push(
      JSON.parse(JSON.stringify(await session.attributeRun({ storageId: STORAGE, run: run! }))),
    );
  catalog = world.catalog(session);
  session.seedFromSurvey(await session.survey({ storageId: STORAGE }));
  session.resume();

  // 4a: a person's Repeat or Leave of each receipt comes first; releasing runs nothing by itself.
  const recorded = await t3Call(
    world,
    "recordInterrupted",
    instanceId,
    ownerProof(world),
    "boot-1",
    [{ storageId: STORAGE, coverage: "complete", runs: reports }],
  );
  const release = async (run: (typeof recovered.parked)[number]["run"]) => {
    const result = await session.releaseQueued({
      storageId: STORAGE,
      permissionId: `permission-${run!.conversationId}`,
      actor: { kind: "person", id: "person-1" },
      instanceId,
      epoch: "epoch-1",
      authority: { kind: "open", generation: 0 },
      interrupted: run!,
    });
    return result.outcome === "refused" ? result.reason : result.outcome;
  };
  const runs = recovered.parked.map(({ run }) => run);
  const pending = [await release(runs[0]), await release(runs[1])];
  const decide = (receipt: FactorySavedInput, choice: "repeat" | "leave") =>
    t3Call(world, "decideInterrupted", {
      instanceId,
      decisionId: `${choice}-${receipt.requestId}`,
      receiptId: receipt.receiptId,
      choice,
      authority: { kind: "person", actorId: "person-1", sessionId: "session-1" },
    });
  const decided = [(await decide(t, "leave")).outcome, (await decide(u, "repeat")).outcome];
  const released = [await release(runs[0]), await release(runs[1])];
  await session.waitForIdle();

  expect({
    tHanded,
    zIdle,
    zRan,
    uHanded,
    z2Ran: [z2Idle, ...z2Ran],
    classified,
    parked,
    effects: reports.map((report: { effects: string }) => report.effects),
    recorded: recorded.outcome,
    pending,
    decided,
    released,
    starts,
    unexpected: world.unexpected,
    rejections,
  }).toEqual({
    tHanded: ["claimed", "accepted", "ok"],
    zIdle: true,
    zRan: ["accepted", "settled"],
    uHanded: ["claimed", "accepted", "ok"],
    z2Ran: [true, "accepted", "settled"],
    classified: ["uncertain", "uncertain"],
    parked: [
      { reason: "ineligible-failure", run: ["faulted", 0], keys: ["conversationId", "queued"] },
      { reason: "ineligible-failure", run: ["faulted", 1], keys: ["conversationId", "queued"] },
    ],
    effects: ["none-recorded", "possible"],
    recorded: "recorded",
    pending: ["decision-pending", "decision-pending"],
    decided: ["decided", "decided"],
    released: ["released", "released"],
    // Neither refused call started; after the person's decisions nothing ran again by itself.
    starts: ["Z", "U", "Z2"],
    unexpected: [],
    rejections: [],
  });
});

it("cancels a waiting receipt for a person so it never runs, and hands the next one over, across a restart", async () => {
  const rejections: unknown[] = [];
  const rejected = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", rejected);
  using _rejections = { [Symbol.dispose]: () => process.off("unhandledRejection", rejected) };
  const starts: string[] = [];
  const step: Step = async (transcript) => {
    const last = sentUsers(transcript).at(-1)!;
    starts.push(last);
    return `answer ${last}`;
  };
  await using world = await makeWorld(Array.from({ length: 4 }, () => step));
  let { session } = await world.openSession();
  let catalog = world.catalog(session);
  define(catalog, "factory-a");
  const person = { kind: "person", actorId: "person-1", sessionId: "session-1" } as const;
  const request = (receipt: FactorySavedInput, authority: object = person) => ({
    instanceId,
    cancelId: `cancel-${receipt.requestId}`,
    receiptId: receipt.receiptId,
    authority,
  });
  const cancel = (receipt: FactorySavedInput, authority?: object) =>
    t3Call(world, "cancelReceipt", request(receipt, authority));
  const claimOf = async (receipt: FactorySavedInput, change: Record<string, unknown> = {}) =>
    gatedClaim(
      world,
      receipt,
      world.claimGate({ conversationIdle: await idleOf(session, "factory-a"), ...change }),
    );

  // A1 waits on quota with A2 behind it. An agent cannot cancel it; a person can, and at the reset it never runs.
  const a1 = await saveReceipt(world, "A1", "factory-a");
  const a2 = await saveReceipt(world, "A2", "factory-a");
  world.accounts.quota.set("factory-a", {
    status: "exhausted",
    resetAt: 5_000,
    validUntil: 100_000,
  });
  const waited = await claimOf(a1);
  const byAgent = await cancel(a1, { ...person, kind: "agent" });
  const cancelledA1 = (await cancel(a1)).outcome;
  world.tick(5_000);
  world.accounts.quota.delete("factory-a");
  const atReset = await claimOf(a1);
  const movedUp = await headOf(world, a2);
  const ranA2 = await handOver(world, catalog, a2, await claimOf(a2));
  await session.waitForIdle();

  // A claim that already handed A3 over wins: the person learns so, and A3 finishes.
  const a3 = await saveReceipt(world, "A3", "factory-a");
  const claimedA3 = await claimOf(a3);
  const lateA3 = await cancel(a3);
  const ranA3 = await handOver(world, catalog, a3, claimedA3);
  await session.waitForIdle();

  // A cancel committed while the claim asks Accounts wins: A4 is never claimed, and A5 moves up.
  const a4 = await saveReceipt(world, "A4", "factory-a");
  const a5 = await saveReceipt(world, "A5", "factory-a");
  const inside: unknown[] = [];
  const eligibility = (receipt: FactorySavedInput, at: number) => {
    inside.push(
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The cancel must commit inside the gate's synchronous eligibility read.
      Effect.runSync(
        Effect.scoped(
          Effect.flatMap(openIntake(world.intake), (store) => store.cancelReceipt(request(a4))),
        ),
      ).outcome,
    );
    return world.preclaim(receipt, at);
  };
  const raced = await claimOf(a4, { eligibility });
  const handedOver = deliveryRows(world);
  const pastA4 = await headOf(world, a5);
  const ranA5 = await handOver(world, catalog, a5, await claimOf(a5));
  await session.waitForIdle();

  // A full restart: the next owner's comparison counts both cancellations, which stay in history as the person's.
  catalog.close();
  await session.close();
  await world.adopt(2, { ready: false });
  ({ session } = await world.openSession());
  const recovered = await session.recoverInterrupted();
  catalog = world.catalog(session, 2);
  const compared = await catalog.compareForCustody({ limit: LIMITS.maxReceipts });
  if (compared.outcome !== "compared") throw new Error(`Uncompared fixture: ${compared.outcome}`);
  const readiness = await t3Call(world, "recordDeliveryReadiness", {
    instanceId,
    storageId: STORAGE,
    owner: ownerProof(world),
    limits: LIMITS,
    facts: compared.facts,
  });
  const history = await t3Call(world, "cancellations", instanceId);
  const lookedUp = await t3Call(world, "lookup", envelope("A1", "factory-a"));

  const head = (receipt: FactorySavedInput) => ({
    receiptId: receipt.receiptId,
    sequence: receipt.sequence,
    state: "candidate",
    refusal: null,
  });
  const cancellation = (receipt: FactorySavedInput) => ({
    instanceId,
    cancelId: `cancel-${receipt.requestId}`,
    receiptId: receipt.receiptId,
    sequence: receipt.sequence,
    authority: person,
  });
  expect({
    waited,
    byAgent,
    cancelledA1,
    atReset,
    movedUp,
    ranA2,
    lateA3,
    ranA3,
    inside,
    raced,
    handedOver,
    pastA4,
    ranA5,
    recovered: [recovered.interrupted, recovered.parked],
    readiness,
    history,
    lookedUp,
    deliveries: deliveryRows(world),
    starts,
    attempts: world.attempts.map(({ label, reserved }) => [label, reserved]),
    unexpected: world.unexpected,
    rejections,
  }).toEqual({
    waited: waiting("quota", "quota-exhausted", 5_000),
    byAgent: { outcome: "failed" },
    cancelledA1: "cancelled",
    atReset: { outcome: "cancelled" },
    movedUp: head(a2),
    ranA2: ["accepted", "settled"],
    lateA3: {
      outcome: "already-handed-over",
      disposition: { ...head(a3), state: "claimed" },
    },
    ranA3: ["accepted", "settled"],
    inside: ["cancelled"],
    raced: { outcome: "cancelled" },
    handedOver: 2,
    pastA4: head(a5),
    ranA5: ["accepted", "settled"],
    recovered: [[], []],
    readiness: {
      outcome: "ready",
      counts: {
        fresh: 1,
        unreserved: 0,
        uncertain: 0,
        recoverable: 0,
        "pending-acknowledgement": 0,
        acknowledged: 3,
        refused: 0,
        "refused-unsupported": 0,
        "refused-uncertain": 0,
        "refused-admitted": 0,
        cancelled: 2,
      },
      items: [],
    },
    history: [cancellation(a1), cancellation(a4)],
    lookedUp: { outcome: "found", disposition: { ...head(a1), state: "cancelled" } },
    deliveries: 3,
    starts: ["A2", "A3", "A5"],
    attempts: [
      ["A2", "reserved"],
      ["A3", "reserved"],
      ["A5", "reserved"],
    ],
    unexpected: [],
    rejections: [],
  });
});
