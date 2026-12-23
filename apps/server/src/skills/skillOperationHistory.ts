// @effect-diagnostics-next-line nodeBuiltinImport:off - History cursor and legacy identity digests use Node crypto.
import * as NodeCrypto from "node:crypto";
import { NonNegativeInt, SkillCursor, type EnvironmentId } from "@t3tools/contracts";
import {
  SKILL_OPERATION_RESULT_MAX_BYTES,
  SkillOperationId,
  SkillPlacementActionKind,
  SkillOperationReason,
  SkillOperationTargetIdentity,
  SkillOperationWireTargetIdentity,
  skillOperationClass,
  type SkillListOperationsResult,
  type SkillOperationTargetOutcome,
} from "@t3tools/contracts/skillOperations";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  decodeOperationEnvelope,
  type SkillJournalOperation,
} from "./SkillOperationObservation.ts";
import type { SkillFinishDetails, SkillHistoryMarker } from "./SkillOperationJournal.ts";

export type SkillOperationHistoryEntry = SkillListOperationsResult["operations"][number];
export type SkillHistoryCursor = { readonly time: number; readonly opId: SkillOperationId };

const cursorVersion = "skill-history:v1";
const decodeCursor = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Tuple([
      Schema.Literal(cursorVersion),
      Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
      NonNegativeInt,
      SkillOperationId,
    ]),
  ),
);
const isCursor = Schema.is(SkillCursor);
const digest = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

function encodeSkillHistoryCursor(
  environmentId: EnvironmentId,
  { time, opId }: SkillHistoryCursor,
): string {
  return Buffer.from(JSON.stringify([cursorVersion, digest(environmentId), time, opId])).toString(
    "base64url",
  );
}

/** @public Resolves the history page boundary for this environment. */
export function decodeSkillHistoryCursor(
  environmentId: EnvironmentId,
  cursor: string,
): SkillHistoryCursor | null {
  if (!isCursor(cursor)) return null;
  const bytes = Buffer.from(cursor, "base64url");
  if (bytes.toString("base64url") !== cursor) return null;
  const decoded = Option.getOrUndefined(decodeCursor(bytes.toString("utf8")));
  if (decoded === undefined || decoded[1] !== digest(environmentId)) return null;
  const [, , time, opId] = decoded;
  const before = { time, opId };
  return encodeSkillHistoryCursor(environmentId, before) === cursor ? before : null;
}

const isTargetIdentity = Schema.is(SkillOperationTargetIdentity);
const isReason = Schema.is(SkillOperationReason);
const isWireIdentity = Schema.is(SkillOperationWireTargetIdentity);
const decodeHistoryPlanMetadata = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      direction: Schema.Literals(["forward", "undo", "repair"]),
      mode: Schema.NullOr(Schema.String),
      originalTargetIdentity: Schema.NullOr(Schema.String),
    }),
  ),
);

/** @public Shares the wire identity projection with Preview and Apply. */
export function toSkillWireTargetIdentity(
  identity: SkillOperationTargetIdentity,
): SkillOperationTargetIdentity {
  if (isWireIdentity(identity)) return identity;
  return SkillOperationTargetIdentity.make(
    `skill:v1:${digest(`legacy-history-target\0${identity}`)}`,
  );
}

type HistoryRow = Pick<
  SkillOperationHistoryEntry,
  "opId" | "targetIdentity" | "status" | "createdAt" | "finishedAt"
> & {
  readonly kind: SkillPlacementActionKind;
  readonly undoOfOpId: SkillOperationId | null;
  readonly repairsOpId: SkillOperationId | null;
  readonly planMetadata: string | null;
};

function donePrefix(steps: ReadonlyArray<SkillHistoryMarker>): number | null {
  if (steps.length === 0) return null;
  let done = 0;
  for (const [ordinal, step] of steps.entries()) {
    if (step.ordinal !== ordinal || (step.state === "pending" && step.receipt !== null))
      return null;
    if (step.state === "done") {
      if (done !== ordinal) return null;
      done++;
    }
  }
  return done;
}

export function toSkillOperationHistoryEntry(
  row: HistoryRow,
  evidence?: {
    readonly steps: ReadonlyArray<SkillHistoryMarker>;
    readonly finish: SkillFinishDetails | null;
  } | null,
): SkillOperationHistoryEntry {
  const { opId, status, createdAt, finishedAt, targetIdentity: identity, planMetadata } = row;
  const plan =
    planMetadata === null ? null : Option.getOrNull(decodeHistoryPlanMetadata(planMetadata));
  const targets: SkillOperationTargetOutcome[] = [];
  if (identity !== null && evidence !== undefined) {
    const originalIdentity = plan?.originalTargetIdentity;
    const targetIdentity = toSkillWireTargetIdentity(
      isTargetIdentity(originalIdentity) ? originalIdentity : identity,
    );
    const done = evidence === null ? null : donePrefix(evidence.steps);
    const complete = done !== null && done === evidence?.steps.length;
    if (status !== "pending" || complete || done === null) {
      const progress = complete ? "applied" : done === 0 ? "conflict" : "partial";
      const finish = evidence?.finish;
      const dispositions = finish?.targets ?? [];
      const [outcome] = dispositions;
      const attributed =
        outcome === undefined || (dispositions.length === 1 && outcome.ordinal === 0);
      const disposition = outcome?.status ?? status;
      const targetStatus =
        disposition === "repair-required" && (status === "repair-required" || status === "retired")
          ? "repair-required"
          : progress;
      const proved =
        done !== null &&
        attributed &&
        (disposition === targetStatus || (outcome === undefined && status === "pending"));
      const receipt = complete ? evidence?.steps.at(-1)?.receipt : undefined;
      const reason = proved
        ? (outcome?.reason ??
          (receipt?.kind === "repair-ack" ? receipt.disposition : finish?.reason))
        : undefined;
      targets.push({
        targetIdentity,
        status: proved ? targetStatus : "repair-required",
        ...(isReason(reason) ? { reason } : {}),
      });
    }
  }
  return {
    opId,
    status,
    createdAt,
    finishedAt,
    operationClass: skillOperationClass(row.kind),
    action:
      row.kind === "update"
        ? { kind: "update", mode: plan?.mode === "link" ? "link" : "copy" }
        : { kind: row.kind },
    direction:
      plan?.direction ??
      (row.repairsOpId !== null ? "repair" : row.undoOfOpId !== null ? "undo" : "forward"),
    targetIdentity: identity === null ? null : toSkillWireTargetIdentity(identity),
    targets,
  };
}

const isPlacementKind = Schema.is(SkillPlacementActionKind);
export function toSkillApplyTargets(operation: SkillJournalOperation) {
  if (!isPlacementKind(operation.kind)) return [];
  const envelope = Option.getOrUndefined(decodeOperationEnvelope(operation.planJson));
  const plan = envelope?.plan;
  const original =
    plan && typeof plan === "object" && "originalTargetIdentity" in plan
      ? plan.originalTargetIdentity
      : null;
  return toSkillOperationHistoryEntry(
    {
      ...operation,
      kind: operation.kind,
      planMetadata: JSON.stringify({
        direction: envelope?.direction,
        mode: null,
        originalTargetIdentity: original,
      }),
    },
    { steps: operation.steps, finish: operation.finishDetails },
  ).targets;
}

const emptyPageBytes = Buffer.byteLength(JSON.stringify({ operations: [], nextCursor: null }));

/** @public Builds the bounded wire page from a journal page with a possible sentinel. */
export function toSkillHistoryResult(
  environmentId: EnvironmentId,
  entries: ReadonlyArray<SkillOperationHistoryEntry>,
  limit: number,
): SkillListOperationsResult {
  const operations: SkillOperationHistoryEntry[] = [];
  let bytes = emptyPageBytes;
  let nextCursor: string | null = null;
  for (const entry of entries.slice(0, limit)) {
    const nextBytes =
      bytes + Buffer.byteLength(JSON.stringify(entry)) + Number(operations.length > 0);
    const cursor =
      operations.length + 1 < entries.length
        ? encodeSkillHistoryCursor(environmentId, {
            time: entry.finishedAt ?? entry.createdAt,
            opId: entry.opId,
          })
        : null;
    if (
      nextBytes + (cursor === null ? 0 : cursor.length + 2 - "null".length) >
      SKILL_OPERATION_RESULT_MAX_BYTES
    )
      break;
    operations.push(entry);
    bytes = nextBytes;
    nextCursor = cursor;
  }
  return { operations, nextCursor };
}
