import * as SkillOps from "@t3tools/contracts/skillOperations";
import * as NodeSqlite from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as SqlError from "effect/sql/SqlError";

import { resolvePathBounded } from "../workspace/SkillCheckoutTarget.ts";
import { isSupportedWorkerHost } from "./skillMutationWorkerMain.ts";
import type * as Target from "./SkillMutationTarget.ts";
import type * as Worker from "./SkillMutationWorker.ts";
import type * as Journal from "./SkillOperationJournal.ts";

/** @public Consumed by S2-C action planners (Setup, Copies, Links) and routes. */
export class SkillOperationExecutorError extends Schema.TaggedError<
  SkillOperationExecutorError,
  { readonly brand: unique symbol }
>()("SkillOperationExecutorError", {
  reason: Schema.Literals([
    ...SkillOps.SkillOperationRefusalReason.literals,
    "team-host",
    "route-forbidden",
    "scope-required",
    "busy",
    "placement-unavailable",
    "revision-unavailable",
    "preimage-too-large",
    "limit",
    "not-reproducible",
    "review-invalid",
    "review-expired",
    "review-used",
    "generation-ended",
    "stale-grant",
    "changed",
    "repair-manual-clear",
    "checkout-gone",
    "checkout-unregistered",
    "repair-required",
    "storage-error",
  ]),
  opId: Schema.optionalKey(SkillOps.SkillOperationId),
  guidance: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message() {
    return this.guidance ?? `Skill operation executor refused: ${this.reason}.`;
  }
}

/** @public Settlement-specific refusals for commitApplied hooks (cannot carry admission reasons). */
export class SkillOperationSettlementError extends Schema.TaggedError<
  SkillOperationSettlementError,
  { readonly brand: unique symbol }
>()("SkillOperationSettlementError", {
  reason: Schema.Literals(["placement-conflict", "invalid-settlement"]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message() {
    return `Skill operation settlement refused: ${this.reason}.`;
  }
}

export type SkillOperationDirection = "forward" | "undo" | "repair";
export type SkillOperationWorkerProof = Target.ProvedTarget | Target.ProvedSetupParents;
export type SkillOperationJournalFailure = Effect.Error<
  ReturnType<Journal.SkillOperationJournal["Service"]["reserve"]>
>;
export type SkillJournalOperation = Effect.Success<
  ReturnType<Journal.SkillOperationJournal["Service"]["reserve"]>
>["operation"];

export type SkillOperationLiveSlotKind = "stage" | "quarantine" | "swap";

type SelfSettlement = {
  readonly receipt?: Journal.SkillStepReceipt;
  readonly finishDetails?: Journal.SkillFinishDetails;
  readonly commit: Effect.Effect<void, SqlError.SqlError | SkillOperationExecutorError>;
};
type SettleEffect = Effect.Effect<SelfSettlement, SkillOperationExecutorError>;
export type SkillOperationSelfSettle = {
  readonly settle: (op: SkillJournalOperation) => SettleEffect;
};
type MaybeSettle = SkillOperationSelfSettle | undefined;
export type SkillOperationObserver = {
  readonly selfSettle?: (op: SkillJournalOperation, plan: Schema.Json) => MaybeSettle;
  readonly proveTargets: (
    operation: SkillJournalOperation,
    plan: Schema.Json,
  ) => Effect.Effect<
    readonly SkillOperationWorkerProof[] | null,
    Target.SkillMutationTargetError | Worker.SkillMutationWorkerError | SkillOperationExecutorError
  >;
  readonly expectedLiveSlots?: (
    operation: SkillJournalOperation,
    plan: Schema.Json,
  ) => readonly SkillOperationLiveSlotKind[];
  readonly allowZeroTargets?: (operation: SkillJournalOperation, plan: Schema.Json) => boolean;
  readonly observeSteps: (
    operation: SkillJournalOperation,
    targets: readonly SkillOperationWorkerProof[],
    plan: Schema.Json,
  ) => Effect.Effect<
    readonly (string | null)[] | null,
    Target.SkillMutationTargetError | Worker.SkillMutationWorkerError | SkillOperationExecutorError
  >;
  readonly isSafePartialPrefix?: (
    operation: SkillJournalOperation,
    completedSteps: number,
    plan: Schema.Json,
  ) => boolean;
  readonly buildFinishDetails?: (
    operation: SkillJournalOperation,
    status: SkillOps.SkillOperationFinishedStatus,
    completedSteps: number,
    reason?: string,
  ) => Journal.SkillFinishDetails | undefined;
};

export const decodeOperationEnvelope = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      executorVersion: Schema.Literal(1),
      reviewIdDigest: Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/u)),
      direction: Schema.Literals(["forward", "undo", "repair"]),
      operationClass: SkillOps.SkillOperationClass,
      action: Schema.String,
      plan: Schema.Json,
    }),
  ),
);

export function isSqlError(error: unknown): error is SqlError.SqlError {
  return (
    typeof error === "object" && error !== null && "_tag" in error && error._tag === "SqlError"
  );
}

export type SkillOperationObservationResult =
  | {
      readonly kind: "proved";
      readonly images: readonly (string | null)[];
      readonly innerPlan: Schema.Json;
    }
  | { readonly kind: "inconclusive" };

type SelfSettleInput = {
  readonly sql: Parameters<typeof NodeSqlite.withDurableTransaction>[0];
  readonly journal: Journal.SkillOperationJournal["Service"];
  readonly operation: SkillJournalOperation;
  readonly selfSettle: SkillOperationSelfSettle;
  readonly notify?: Effect.Effect<void> | undefined;
};
export const runSelfSettle = Effect.fn("SkillOperation.runSelfSettle")(
  function* ({ sql, journal, operation, selfSettle, notify }: SelfSettleInput) {
    const { opId, undoOfOpId } = operation;
    const { receipt, finishDetails, commit } = yield* selfSettle.settle(operation);
    const step = receipt && (yield* journal.prepareStepReceipt(receipt));
    const details = finishDetails && (yield* journal.prepareFinishDetails(finishDetails));
    const writes = Effect.gen(function* () {
      yield* journal.markStepDone(opId, 0, step);
      yield* commit;
      yield* journal.finish(opId, "applied", details);
      if (undoOfOpId !== null) yield* journal.recordUndo(undoOfOpId, opId);
      if (notify !== undefined) yield* sql.afterCommit(notify);
      return "applied" as const;
    });
    return yield* NodeSqlite.withDurableTransaction(sql)(writes);
  },
  (effect, { journal, operation }) =>
    Effect.catchIf(
      effect,
      (err) => !isSqlError(err),
      () => Effect.as(journal.finish(operation.opId, "conflict"), "conflict" as const),
    ),
);

export function prepareFinishDetails(
  journal: Journal.SkillOperationJournal["Service"],
  observer: SkillOperationObserver | undefined,
  operation: SkillJournalOperation,
  status: SkillOps.SkillOperationFinishedStatus,
  completedSteps: number,
  reason?: string,
): Effect.Effect<Journal.PreparedFinishDetails | undefined, never> {
  if (observer === undefined) {
    return Effect.undefined;
  }
  return Effect.exit(
    Effect.suspend(() => {
      const raw = observer.buildFinishDetails?.(operation, status, completedSteps, reason);
      return raw === undefined ? Effect.undefined : journal.prepareFinishDetails(raw);
    }),
  ).pipe(Effect.map((exit) => (Exit.isSuccess(exit) ? exit.value : undefined)));
}

export function logSettlementWarning(
  message: string,
  error: SkillOperationJournalFailure | SkillOperationExecutorError,
  opId?: SkillOps.SkillOperationId,
): Effect.Effect<void, never> {
  return Effect.exit(
    Effect.suspend(() => {
      const reason = isSqlError(error) ? "storage-error" : error.reason;
      return Effect.logWarning(message, { opId, reason });
    }),
  ).pipe(Effect.asVoid);
}

function verifyObservedSteps(
  operation: SkillJournalOperation,
  observedImages: readonly (string | null)[] | null,
): readonly (string | null)[] | null {
  if (!observedImages || observedImages.length !== operation.steps.length) {
    return null;
  }
  const verified: Array<string | null> = [];
  let inDonePrefix = true;
  for (const step of operation.steps) {
    const observedImage = observedImages[step.ordinal];
    if (observedImage === undefined) {
      return null;
    }
    if (step.state === "done") {
      if (!inDonePrefix || observedImage !== step.postimage) {
        return null;
      }
    } else {
      inDonePrefix = false;
      // Pending ordinals must strictly match their own preimage, never an unmarked postimage.
      if (observedImage !== step.preimage) {
        return null;
      }
    }
    verified.push(observedImage);
  }
  return verified;
}

export function evaluateSafePartialPrefix(
  observer: SkillOperationObserver | undefined,
  operation: SkillJournalOperation,
  completedSteps: number,
  innerPlan: Schema.Json | undefined,
): "safe" | "unsafe" | "inconclusive" {
  if (innerPlan === undefined || observer === undefined) {
    return "unsafe";
  }
  try {
    const isSafePartialPrefix = observer.isSafePartialPrefix;
    if (isSafePartialPrefix === undefined) {
      return "unsafe";
    }
    return isSafePartialPrefix.call(observer, operation, completedSteps, innerPlan)
      ? "safe"
      : "unsafe";
  } catch {
    return "inconclusive";
  }
}

// Untraced helpers below share the enclosing classifyOnStart, execute, or COMMIT-cut span.
// The whole proof (decoding, observer calls, and result interpretation) runs inside one exit
// capture so any misbehavior maps to explicit "inconclusive" -> repair-required (R-79).
export const observeOperationOutcome = Effect.fnUntraced(function* (
  worker: Worker.SkillMutationWorker["Service"],
  operation: SkillJournalOperation,
  observer?: SkillOperationObserver,
  decodedPlans?: Map<SkillOps.SkillOperationId, Schema.Json>,
  options?: { readonly allowExpectedLiveSlots?: boolean },
): Effect.fn.Return<SkillOperationObservationResult, never> {
  let fallback: SkillOperationObservationResult = { kind: "inconclusive" };
  const exit = yield* Effect.exit(
    Effect.gen(function* () {
      if (!observer) {
        return { kind: "inconclusive" as const };
      }
      const envelope = decodeOperationEnvelope(operation.planJson);
      if (Option.isNone(envelope)) {
        return { kind: "inconclusive" as const };
      }
      const innerPlan = envelope.value.plan;
      decodedPlans?.set(operation.opId, innerPlan);

      const step = operation.steps.length === 1 ? operation.steps[0] : undefined;
      const settling = step?.state === "pending" && observer.selfSettle?.(operation, innerPlan);
      if (settling) fallback = { kind: "proved", images: [step.preimage], innerPlan };
      const targets = yield* Effect.suspend(() => observer.proveTargets(operation, innerPlan));
      if (targets === null) {
        return fallback;
      }
      if (targets.length === 0) {
        const allowZero =
          observer.allowZeroTargets !== undefined &&
          observer.allowZeroTargets(operation, innerPlan) === true;
        if (!allowZero) {
          return fallback;
        }
      }
      const allowedLiveSlots =
        options?.allowExpectedLiveSlots === true && observer.expectedLiveSlots !== undefined
          ? new Set(observer.expectedLiveSlots(operation, innerPlan))
          : new Set<SkillOperationLiveSlotKind>();
      if (settling) allowedLiveSlots.add("swap");
      for (const proof of targets) {
        const listed = yield* Effect.suspend(() => worker.dispatch({ op: "listLeftovers", proof }));
        if (
          !Array.isArray(listed) ||
          listed.some(
            (slot) => slot.operationId === operation.opId && !allowedLiveSlots.has(slot.kind),
          )
        ) {
          return fallback;
        }
      }

      const observedImages = yield* Effect.suspend(() =>
        observer.observeSteps(operation, targets, innerPlan),
      );
      if (settling && observedImages?.[0] !== step.postimage) return fallback;
      const verified = settling ? [step.postimage] : verifyObservedSteps(operation, observedImages);
      if (verified === null) {
        return { kind: "inconclusive" as const };
      }
      return { kind: "proved" as const, images: verified, innerPlan };
    }),
  );
  return Exit.isSuccess(exit) ? exit.value : fallback;
});

export function proveOperationUnchanged(
  worker: Worker.SkillMutationWorker["Service"],
  operation: SkillJournalOperation,
  observer?: SkillOperationObserver,
): Effect.Effect<boolean, never> {
  return Effect.map(
    observeOperationOutcome(worker, operation, observer),
    (observation) =>
      observation.kind === "proved" && operation.steps.every((step) => step.state === "pending"),
  );
}

export function verifyTreeArchiveOffLoop(
  worker: Worker.SkillMutationWorker["Service"],
): Journal.SkillOperationTreeArchiveVerifier {
  return (locator) =>
    Effect.exit(Effect.suspend(() => worker.verifyArchive(locator))).pipe(
      Effect.map((exit) => Exit.isSuccess(exit) && exit.value.ok),
    );
}

export const classifyObservedLivePrefix = Effect.fnUntraced(function* (
  worker: Worker.SkillMutationWorker["Service"],
  journal: Journal.SkillOperationJournal["Service"],
  operation: SkillJournalOperation,
  observer?: SkillOperationObserver,
): Effect.fn.Return<SkillOps.SkillOperationFinishedStatus, never> {
  const observation = yield* observeOperationOutcome(worker, operation, observer);
  if (observation.kind === "inconclusive") {
    return "repair-required";
  }
  const completedSteps = operation.steps.filter((step) => step.state === "done").length;
  if (completedSteps === 0) {
    return "conflict";
  }
  if (
    evaluateSafePartialPrefix(observer, operation, completedSteps, observation.innerPlan) !== "safe"
  ) {
    return "repair-required";
  }
  const undoExit = yield* Effect.exit(
    Effect.suspend(() => journal.verifyOperationUndo(operation, verifyTreeArchiveOffLoop(worker))),
  );
  return Exit.isSuccess(undoExit) ? "partial" : "repair-required";
});

const SKILLS_SLOT_NAME_PATTERN = /^\.t3-skill-(stage|quarantine|swap)-([a-f0-9]{32})$/u;

export type ObservedBoundaryDirectory = {
  readonly path: string;
  readonly identity: { readonly dev: bigint; readonly ino: bigint };
};

export type ObservedBoundarySlot = {
  readonly kind: SkillOperationLiveSlotKind;
  readonly operationId: SkillOps.SkillOperationId;
  readonly path: string;
};

export type BoundarySlotObservation =
  | { readonly kind: "ok"; readonly slots: ReadonlyArray<ObservedBoundarySlot> }
  | { readonly kind: "unobservable" };

/** Read-only scoped boundary slot observer shared by maintenance cleanup and repair finish (R-94b/R-96a/R-96c). */
export const observeBoundarySlots = Effect.fnUntraced(function* ({
  boundary,
  fs,
  path,
  hostPlatform,
  hostArchitecture,
  worker,
}: {
  readonly boundary: ObservedBoundaryDirectory;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly hostPlatform: NodeJS.Platform;
  readonly hostArchitecture: NodeJS.Architecture;
  readonly worker: Worker.SkillMutationWorker["Service"];
}): Effect.fn.Return<BoundarySlotObservation, never> {
  const unobservable: BoundarySlotObservation = { kind: "unobservable" };
  const windows = hostPlatform === "win32";
  const dirKey = (dir: ObservedBoundaryDirectory) => `${dir.identity.dev}:${dir.identity.ino}`;
  const isInside = (targetPath: string) => {
    const rootKey = windows ? boundary.path.toLowerCase() : boundary.path;
    const targetKey = windows ? targetPath.toLowerCase() : targetPath;
    if (rootKey === targetKey) return true;
    const rel = path.relative(rootKey, targetKey);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  const optionalFs = <A>(ef: Effect.Effect<A, PlatformError.PlatformError>) =>
    Effect.result(
      ef.pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null))),
    );

  const listDirSlots = Effect.fnUntraced(function* (
    dir: ObservedBoundaryDirectory,
    mode: "root" | "swap" | "both",
  ): Effect.fn.Return<ReadonlyArray<ObservedBoundarySlot> | null, never> {
    const statRes = yield* optionalFs(fs.lstat(dir.path));
    if (Result.isFailure(statRes)) return null;
    const info = statRes.success;
    if (info === null) return mode === "swap" ? [] : null;
    if (
      info.type !== "Directory" ||
      info.dev !== dir.identity.dev ||
      Option.isNone(info.ino) ||
      info.ino.value !== dir.identity.ino
    ) {
      return null;
    }
    const listRes = yield* optionalFs(fs.readDirectory(dir.path));
    if (Result.isFailure(listRes)) return null;
    if (listRes.success === null) return mode === "swap" ? [] : null;
    const found: ObservedBoundarySlot[] = [];
    for (const name of listRes.success) {
      const match = SKILLS_SLOT_NAME_PATTERN.exec(name);
      if (match === null) continue;
      const kind = match[1] as SkillOperationLiveSlotKind;
      if (mode === "both" || (mode === "swap" ? kind === "swap" : kind !== "swap")) {
        found.push({
          kind,
          operationId: match[2] as SkillOps.SkillOperationId,
          path: path.join(dir.path, name),
        });
      }
    }
    return found;
  });

  const resolveDirStep = Effect.fnUntraced(function* (entryPath: string, allowOutside: boolean) {
    const lstatRes = yield* optionalFs(fs.lstat(entryPath));
    if (Result.isFailure(lstatRes)) return "unobservable" as const;
    const raw = lstatRes.success;
    if (raw === null || raw.type === "File") return null;
    const direct = raw.type === "Directory";
    let targetPath = entryPath;
    let info = raw;
    if (raw.type === "SymbolicLink") {
      const resolved = yield* resolvePathBounded(entryPath).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      if (resolved.status !== "found") return "unobservable" as const;
      targetPath = resolved.canonicalPath;
      info = resolved.info;
    } else if (!direct) {
      return "unobservable" as const;
    }
    if (info.type === "File") return null;
    if (info.type !== "Directory") return "unobservable" as const;
    if (!allowOutside && !isInside(targetPath)) return null;
    if (
      (!allowOutside || direct) &&
      (info.dev !== boundary.identity.dev || Option.isNone(info.ino))
    ) {
      return "unobservable" as const;
    }
    return {
      path: targetPath,
      identity: { dev: info.dev, ino: Option.getOrElse(info.ino, () => 0n) },
      direct,
    };
  });

  const resolveChain = Effect.fnUntraced(function* (parentName: ".agents" | ".claude") {
    const parent = yield* resolveDirStep(path.join(boundary.path, parentName), true);
    if (parent === "unobservable") return "unobservable" as const;
    if (parent === null) return { parent: null, skills: null, direct: true };
    const skills = yield* resolveDirStep(path.join(parent.path, "skills"), false);
    if (skills === "unobservable") return "unobservable" as const;
    return {
      parent: parent.direct ? { path: parent.path, identity: parent.identity } : null,
      skills: skills === null ? null : { path: skills.path, identity: skills.identity },
      direct: parent.direct && (skills === null || skills.direct),
    };
  });

  const agents = yield* resolveChain(".agents");
  if (agents === "unobservable") return unobservable;
  const claude = yield* resolveChain(".claude");
  if (claude === "unobservable") return unobservable;

  const boundaryKey = dirKey(boundary);
  const extraSwapDirs = new Map<string, ObservedBoundaryDirectory>();
  if (agents.skills !== null) extraSwapDirs.set(dirKey(agents.skills), agents.skills);
  if (claude.skills !== null) extraSwapDirs.set(dirKey(claude.skills), claude.skills);
  const rootAlsoSwap = extraSwapDirs.has(boundaryKey);

  const slots: ObservedBoundarySlot[] = [];
  if (rootAlsoSwap || !isSupportedWorkerHost(hostPlatform, hostArchitecture)) {
    const rootSlots = yield* listDirSlots(boundary, rootAlsoSwap ? "both" : "root");
    if (rootSlots === null) return unobservable;
    slots.push(...rootSlots);
    extraSwapDirs.delete(boundaryKey);
  } else {
    const nativeParents: readonly [
      ObservedBoundaryDirectory | null,
      ObservedBoundaryDirectory | null,
    ] = agents.direct ? [agents.parent, agents.skills] : [null, null];
    if (agents.direct && agents.skills !== null) extraSwapDirs.delete(dirKey(agents.skills));

    const exit = yield* Effect.exit(
      worker.dispatch({ op: "listLeftovers", proof: { boundary, parents: nativeParents } }),
    );
    if (Exit.isFailure(exit)) {
      if (Cause.hasInterruptsOnly(exit.cause))
        return yield* Effect.failCause(exit.cause as Cause.Cause<never>);
      return unobservable;
    }
    if (!Array.isArray(exit.value)) return unobservable;
    for (const slot of exit.value) {
      const parentDir = slot.kind === "swap" ? nativeParents[1] : boundary;
      if (parentDir === null) return unobservable;
      slots.push({
        kind: slot.kind,
        operationId: slot.operationId,
        path: path.join(parentDir.path, `.t3-skill-${slot.kind}-${slot.operationId}`),
      });
    }
  }

  for (const dir of extraSwapDirs.values()) {
    const swapSlots = yield* listDirSlots(dir, "swap");
    if (swapSlots === null) return unobservable;
    slots.push(...swapSlots);
  }
  return { kind: "ok", slots };
});
