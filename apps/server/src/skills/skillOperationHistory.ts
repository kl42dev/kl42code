// @effect-diagnostics-next-line nodeBuiltinImport:off - History cursor and legacy identity digests use Node crypto.
import * as NodeCrypto from "node:crypto";
import { NonNegativeInt, SkillCursor, type EnvironmentId } from "@t3tools/contracts";
import {
  SKILL_OPERATION_RESULT_MAX_BYTES,
  SkillOperationId,
  SkillOperationReason,
  SkillOperationTargetIdentity,
  SkillOperationWireTargetIdentity,
  skillOperationClass,
  type SkillListOperationsResult,
  type SkillOperationTargetOutcome,
  type SkillPlacementActionKind,
} from "@t3tools/contracts/skillOperations";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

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
  readonly mode: unknown;
  readonly direction: unknown;
  readonly originalTargetIdentity: unknown;
};

function donePrefix(steps: ReadonlyArray<SkillHistoryMarker>): number | null {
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
  const { opId, status, createdAt, finishedAt, targetIdentity: identity, direction } = row;
  const targets: SkillOperationTargetOutcome[] = [];
  if (identity !== null && evidence !== undefined) {
    const targetIdentity = toSkillWireTargetIdentity(
      isTargetIdentity(row.originalTargetIdentity) ? row.originalTargetIdentity : identity,
    );
    const done = evidence === null ? null : donePrefix(evidence.steps);
    const complete =
      evidence !== null && evidence.steps.length > 0 && done === evidence.steps.length;
    if (status !== "pending" || complete || done === null) {
      const expected = complete ? "applied" : done === 0 ? "conflict" : "partial";
      const outcome = evidence?.finish?.targets.find(({ ordinal }) => ordinal === 0);
      const proved =
        done !== null &&
        evidence !== null &&
        evidence.steps.length > 0 &&
        (outcome === undefined
          ? status === expected || status === "pending"
          : outcome.status === expected);
      const receipt = complete ? evidence.steps.at(-1)?.receipt : undefined;
      const reason =
        done === null
          ? undefined
          : (outcome?.reason ??
            (receipt?.kind === "repair-ack" ? receipt.disposition : evidence?.finish?.reason));
      targets.push({
        targetIdentity,
        status: proved ? expected : "repair-required",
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
        ? { kind: "update", mode: row.mode === "link" ? "link" : "copy" }
        : { kind: row.kind },
    direction:
      direction === "forward" || direction === "undo" || direction === "repair"
        ? direction
        : row.repairsOpId !== null
          ? "repair"
          : row.undoOfOpId !== null
            ? "undo"
            : "forward",
    targetIdentity: identity === null ? null : toSkillWireTargetIdentity(identity),
    targets,
  };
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
