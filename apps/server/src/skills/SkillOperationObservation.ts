import * as SkillOps from "@t3tools/contracts/skillOperations";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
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

export type SkillOperationObserver = {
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

      const targets = yield* Effect.suspend(() => observer.proveTargets(operation, innerPlan));
      if (targets === null) {
        return { kind: "inconclusive" as const };
      }
      if (targets.length === 0) {
        const allowZero =
          observer.allowZeroTargets !== undefined &&
          observer.allowZeroTargets(operation, innerPlan) === true;
        if (!allowZero) {
          return { kind: "inconclusive" as const };
        }
      }
      const allowedLiveSlots: ReadonlySet<SkillOperationLiveSlotKind> =
        options?.allowExpectedLiveSlots === true && observer.expectedLiveSlots !== undefined
          ? new Set(observer.expectedLiveSlots(operation, innerPlan))
          : new Set();
      for (const proof of targets) {
        const listed = yield* Effect.suspend(() => worker.dispatch({ op: "listLeftovers", proof }));
        if (
          !Array.isArray(listed) ||
          listed.some(
            (slot) => slot.operationId === operation.opId && !allowedLiveSlots.has(slot.kind),
          )
        ) {
          return { kind: "inconclusive" as const };
        }
      }

      const observedImages = yield* Effect.suspend(() =>
        observer.observeSteps(operation, targets, innerPlan),
      );
      const verified = verifyObservedSteps(operation, observedImages);
      if (verified === null) {
        return { kind: "inconclusive" as const };
      }
      return { kind: "proved" as const, images: verified, innerPlan };
    }),
  );
  return Exit.isSuccess(exit) ? exit.value : { kind: "inconclusive" };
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

const isWithinObservedBoundary = (
  path: Path.Path,
  boundaryPath: string,
  targetPath: string,
  windows: boolean,
) => {
  const rootKey = windows ? boundaryPath.toLowerCase() : boundaryPath;
  const targetKey = windows ? targetPath.toLowerCase() : targetPath;
  if (rootKey === targetKey) return true;
  const relative = path.relative(rootKey, targetKey);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
};

const isNotFoundCause = (cause: Cause.Cause<unknown>) => {
  const failure = Cause.findErrorOption(cause);
  return (
    Option.isSome(failure) &&
    typeof failure.value === "object" &&
    failure.value !== null &&
    (failure.value as { readonly reason?: { readonly _tag?: unknown } }).reason?._tag === "NotFound"
  );
};

const rethrowIfInterrupt = (cause: Cause.Cause<unknown>) =>
  Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause as Cause.Cause<never>) : Effect.void;

const listDirectorySlotsNoFollow = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  dir: ObservedBoundaryDirectory,
  mode: "root" | "swap" | "both",
): Effect.fn.Return<BoundarySlotObservation, never> {
  const statExit = yield* Effect.exit(fs.lstat(dir.path));
  if (Exit.isFailure(statExit)) {
    yield* rethrowIfInterrupt(statExit.cause);
    return mode === "swap" && isNotFoundCause(statExit.cause)
      ? { kind: "ok", slots: [] }
      : { kind: "unobservable" };
  }
  const info = statExit.value;
  if (
    info.type !== "Directory" ||
    info.dev !== dir.identity.dev ||
    Option.isNone(info.ino) ||
    info.ino.value !== dir.identity.ino
  ) {
    return { kind: "unobservable" };
  }
  const listExit = yield* Effect.exit(fs.readDirectory(dir.path));
  if (Exit.isFailure(listExit)) {
    yield* rethrowIfInterrupt(listExit.cause);
    return mode === "swap" && isNotFoundCause(listExit.cause)
      ? { kind: "ok", slots: [] }
      : { kind: "unobservable" };
  }
  const slots: ObservedBoundarySlot[] = [];
  for (const name of listExit.value) {
    const match = SKILLS_SLOT_NAME_PATTERN.exec(name);
    if (match === null) continue;
    const kind = match[1] as SkillOperationLiveSlotKind;
    if (mode === "both" || (mode === "swap" ? kind === "swap" : kind !== "swap")) {
      slots.push({
        kind,
        operationId: match[2] as SkillOps.SkillOperationId,
        path: path.join(dir.path, name),
      });
    }
  }
  return { kind: "ok", slots };
});

/** Read-only scoped boundary slot observer shared by maintenance cleanup and repair finish (R-94b/R-96a). */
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
  const windows = hostPlatform === "win32";
  const dirKey = (dir: ObservedBoundaryDirectory) => `${dir.identity.dev}:${dir.identity.ino}`;

  const resolveParentEntry = Effect.fnUntraced(function* (entryPath: string) {
    const exit = yield* Effect.exit(fs.lstat(entryPath));
    if (Exit.isFailure(exit)) {
      yield* rethrowIfInterrupt(exit.cause);
      return isNotFoundCause(exit.cause)
        ? ({ kind: "skip" } as const)
        : ({ kind: "unobservable" } as const);
    }
    const info = exit.value;
    if (info.type === "File") return { kind: "skip" } as const;
    if (info.type === "Directory") {
      return info.dev === boundary.identity.dev && Option.isSome(info.ino)
        ? ({
            kind: "directory",
            proof: { path: entryPath, identity: { dev: info.dev, ino: info.ino.value } },
            traversedSymlink: false,
          } as const)
        : ({ kind: "unobservable" } as const);
    }
    if (info.type !== "SymbolicLink") return { kind: "unobservable" } as const;
    const resolvedExit = yield* Effect.exit(
      resolvePathBounded(entryPath).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      ),
    );
    if (Exit.isFailure(resolvedExit)) {
      yield* rethrowIfInterrupt(resolvedExit.cause);
      return { kind: "unobservable" } as const;
    }
    const resolved = resolvedExit.value;
    if (resolved.status !== "found") return { kind: "unobservable" } as const;
    if (!isWithinObservedBoundary(path, boundary.path, resolved.canonicalPath, windows)) {
      return { kind: "skip" } as const;
    }
    if (resolved.info.type === "File") return { kind: "skip" } as const;
    if (
      resolved.info.type !== "Directory" ||
      resolved.info.dev !== boundary.identity.dev ||
      Option.isNone(resolved.info.ino)
    ) {
      return { kind: "unobservable" } as const;
    }
    return {
      kind: "directory",
      proof: {
        path: resolved.canonicalPath,
        identity: { dev: resolved.info.dev, ino: resolved.info.ino.value },
      },
      traversedSymlink: true,
    } as const;
  });

  const resolveChain = Effect.fnUntraced(function* (parentName: ".agents" | ".claude") {
    const parent = yield* resolveParentEntry(path.join(boundary.path, parentName));
    if (parent.kind === "unobservable") return { kind: "unobservable" as const };
    if (parent.kind === "skip") {
      return { kind: "ok" as const, parent: null, skills: null, traversedSymlink: false };
    }
    const skills = yield* resolveParentEntry(path.join(parent.proof.path, "skills"));
    if (skills.kind === "unobservable") return { kind: "unobservable" as const };
    return {
      kind: "ok" as const,
      parent: parent.proof,
      skills: skills.kind === "directory" ? skills.proof : null,
      traversedSymlink:
        parent.traversedSymlink || (skills.kind === "directory" && skills.traversedSymlink),
    };
  });

  const agentsChain = yield* resolveChain(".agents");
  if (agentsChain.kind === "unobservable") return { kind: "unobservable" };
  const claudeChain = yield* resolveChain(".claude");
  if (claudeChain.kind === "unobservable") return { kind: "unobservable" };

  const observedSwapIds = new Set<string>();
  const extraSwapDirs: ObservedBoundaryDirectory[] = [];
  const registerSwapDir = (dir: ObservedBoundaryDirectory | null) => {
    if (dir === null) return;
    const key = dirKey(dir);
    if (observedSwapIds.has(key)) return;
    observedSwapIds.add(key);
    extraSwapDirs.push(dir);
  };

  const slots: ObservedBoundarySlot[] = [];
  if (!isSupportedWorkerHost(hostPlatform, hostArchitecture)) {
    const rootObs = yield* listDirectorySlotsNoFollow(fs, path, boundary, "root");
    if (rootObs.kind === "unobservable") return { kind: "unobservable" };
    slots.push(...rootObs.slots);
    registerSwapDir(agentsChain.skills);
    registerSwapDir(claudeChain.skills);
  } else {
    const nativeParents: readonly [
      ObservedBoundaryDirectory | null,
      ObservedBoundaryDirectory | null,
    ] = agentsChain.traversedSymlink ? [null, null] : [agentsChain.parent, agentsChain.skills];
    if (agentsChain.traversedSymlink) {
      registerSwapDir(agentsChain.skills);
    } else if (agentsChain.skills !== null) {
      observedSwapIds.add(dirKey(agentsChain.skills));
    }
    registerSwapDir(claudeChain.skills);

    const exit = yield* Effect.exit(
      worker.dispatch({ op: "listLeftovers", proof: { boundary, parents: nativeParents } }),
    );
    if (Exit.isFailure(exit)) {
      yield* rethrowIfInterrupt(exit.cause);
      return { kind: "unobservable" };
    }
    if (!Array.isArray(exit.value)) return { kind: "unobservable" };
    for (const slot of exit.value) {
      const parentDir = slot.kind === "swap" ? nativeParents[1] : boundary;
      if (parentDir === null) return { kind: "unobservable" };
      slots.push({
        kind: slot.kind,
        operationId: slot.operationId,
        path: path.join(parentDir.path, `.t3-skill-${slot.kind}-${slot.operationId}`),
      });
    }
  }

  for (const dir of extraSwapDirs) {
    const swapObs = yield* listDirectorySlotsNoFollow(fs, path, dir, "swap");
    if (swapObs.kind === "unobservable") return { kind: "unobservable" };
    slots.push(...swapObs.slots);
  }
  return { kind: "ok", slots };
});
