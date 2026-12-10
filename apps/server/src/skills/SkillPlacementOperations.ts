import { AuthFilesystemWriteScope } from "@t3tools/contracts";
import * as Ops from "@t3tools/contracts/skillOperations";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { isMcpClientPrincipal, type AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as Sessions from "../auth/SessionStore.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import { requireSkillMutationAuthority } from "./SkillMutationTarget.ts";
import * as Executor from "./SkillOperationExecutor.ts";
import * as Journal from "./SkillOperationJournal.ts";
import { decodeOperationEnvelope } from "./SkillOperationObservation.ts";
import {
  decodeSkillHistoryCursor,
  toSkillApplyTargets,
  toSkillHistoryResult,
} from "./skillOperationHistory.ts";
import { isValidPlacementPreview } from "./skillPlacementPreview.ts";
import * as Placements from "./SkillPlacements.ts";
import { SkillWorktreeLinks } from "./SkillWorktreeLinks.ts";
import * as Setup from "./skillSetup.ts";

type Preview = Ops.SkillOperationPreviewResult;
type Action = Preview["action"];
type Direction = Preview["direction"];
const inverseKinds: Partial<Record<Action["kind"], Exclude<Action["kind"], "update">>> = {
  "install-copy": "remove-copy",
  "remove-copy": "install-copy",
  "install-link": "unlink",
  unlink: "relink",
  relink: "unlink",
};
const isPlacementKind = Schema.is(Ops.SkillPlacementActionKind);
const isReason = Schema.is(Ops.SkillOperationReason);
const isGuidance = Schema.is(
  Schema.Struct({ correctiveAction: Ops.SkillOperationError.fields.correctiveAction }),
);

function guidance(correctiveAction?: string) {
  return correctiveAction !== undefined && isGuidance({ correctiveAction })
    ? { correctiveAction }
    : {};
}

const isWireError = Schema.is(Ops.SkillOperationError);
const isExecutorError = Schema.is(Executor.SkillOperationExecutorError);
function normalize(error: unknown) {
  if (isWireError(error)) return error;
  if (isExecutorError(error))
    return new Ops.SkillOperationError({
      reason: error.reason,
      ...(error.opId ? { opId: error.opId } : {}),
      ...guidance(error.guidance),
    });
  return new Ops.SkillOperationError({ reason: "storage-error" });
}

function projectPreview(
  action: Action,
  direction: Direction,
  result:
    | { status: "ready"; wirePreview: Preview }
    | {
        status: "already-satisfied" | "unchanged" | "refused";
        reason?: string;
        guidance?: string;
        correctiveAction?: string | undefined;
        wirePreview?: Extract<Preview, { kind: "unchanged" | "refused" }>;
        offeredDispositions?: readonly ("restore" | "restore-saved" | "acknowledge")[];
      },
): Preview {
  if (result.status === "ready") return result.wirePreview;
  const reason =
    result.status === "already-satisfied"
      ? "already-configured"
      : isReason(result.reason)
        ? result.reason
        : "storage-error";
  const basic = {
    kind: result.status === "refused" ? "refused" : "unchanged",
    action,
    direction,
    targets: [],
    reason,
  } as const;
  const candidate = {
    ...(result.wirePreview ?? basic),
    ...(result.wirePreview?.correctiveAction === undefined
      ? guidance(result.guidance ?? result.correctiveAction)
      : {}),
    ...(result.offeredDispositions ? { offeredDispositions: result.offeredDispositions } : {}),
  };
  return isValidPlacementPreview(candidate) ? candidate : (result.wirePreview ?? basic);
}

const make = Effect.gen(function* () {
  const sessions = yield* Sessions.SessionStore;
  const environmentId = yield* (yield* Environment.ServerEnvironmentIdentity).getEnvironmentId;
  const sql = yield* SqlClient.SqlClient;
  const executor = yield* Executor.SkillOperationExecutor;
  const journal = yield* Journal.SkillOperationJournal;
  const setup = yield* Setup.SkillSetup;
  const copy = yield* Placements.SkillPlacements;
  const worktreeLinks = yield* Effect.serviceOption(SkillWorktreeLinks);
  if (Option.isSome(worktreeLinks))
    yield* worktreeLinks.value.register((input) =>
      copy.realizeNewCheckout({ environmentId, ...input }),
    );
  const canIssue = executor.isAdmissionOpen;

  const run = Effect.fn("SkillPlacementOperations.run")(function* <A, E>(
    binding: AuthenticatedSession,
    write: boolean,
    operation: (
      context: {
        session: Effect.Success<ReturnType<typeof sessions.proveLiveRpcSession>>;
        environmentId: typeof environmentId;
        canIssue: typeof canIssue;
      },
      prove: Effect.Effect<
        Effect.Success<ReturnType<typeof sessions.proveLiveRpcSession>>,
        Ops.SkillOperationError
      >,
    ) => Effect.Effect<A, E>,
  ): Effect.fn.Return<A, Ops.SkillOperationError> {
    const prove = Effect.exit(
      Effect.interruptible(Effect.suspend(() => sessions.proveLiveRpcSession(binding))),
    ).pipe(
      Effect.flatMap((exit) =>
        Exit.isSuccess(exit)
          ? Effect.succeed(exit.value)
          : Effect.fail(new Ops.SkillOperationError({ reason: "stale-grant" })),
      ),
    );
    const session = yield* prove;
    if (isMcpClientPrincipal(session))
      return yield* new Ops.SkillOperationError({ reason: "route-forbidden" });
    yield* Effect.mapError(
      requireSkillMutationAuthority(session),
      ({ reason }) => new Ops.SkillOperationError({ reason }),
    );
    if (write && !session.scopes.includes(AuthFilesystemWriteScope))
      return yield* new Ops.SkillOperationError({ reason: "scope-required" });
    const exit = yield* Effect.exit(
      Effect.interruptible(
        Effect.suspend(() => operation({ session, environmentId, canIssue }, prove)),
      ),
    );
    const result = Exit.isSuccess(exit)
      ? Effect.succeed(exit.value)
      : Effect.fail(
          normalize(
            exit.cause.reasons.length === 1 && Cause.isFailReason(exit.cause.reasons[0]!)
              ? exit.cause.reasons[0]!.error
              : undefined,
          ),
        );
    yield* prove;
    return yield* result;
  });

  const previewOperation = Effect.fn("SkillPlacementOperations.previewOperation")(
    (binding: AuthenticatedSession, { action }: Ops.SkillPreviewOperationInput) =>
      run(
        binding,
        false,
        Effect.fnUntraced(function* (context) {
          const summary: Action =
            action.kind === "update"
              ? { kind: "update", mode: action.mode }
              : { kind: action.kind };
          if (action.kind === "relink" && action.checkout)
            return projectPreview(summary, "forward", {
              status: "refused",
              reason: "link-unavailable",
            });
          if (!canIssue())
            return yield* new Ops.SkillOperationError({ reason: "placement-unavailable" });
          const result = yield* action.kind === "setup"
            ? setup.previewSetup({
                ...context,
                destination: action.destination,
                includeClaudeAlias: action.claudeAlias ?? false,
              })
            : action.kind === "install-copy"
              ? copy.previewCopyInstall({ ...context, ...action, ref: action.source })
              : action.kind === "update" && action.mode === "copy"
                ? copy.previewCopyUpdate({ ...context, ...action, ref: action.source })
                : action.kind === "remove-copy"
                  ? copy.previewCopyRemove({ ...context, ...action })
                  : copy.previewLink({ ...context, action });
          return projectPreview(summary, "forward", result);
        }),
      ),
  );

  const previewUndo = Effect.fn("SkillPlacementOperations.previewUndo")(
    (binding: AuthenticatedSession, input: Ops.SkillPreviewUndoInput) =>
      run(
        binding,
        false,
        Effect.fnUntraced(function* (context) {
          if (!canIssue())
            return yield* new Ops.SkillOperationError({ reason: "placement-unavailable" });
          if (input.operationClass !== "filesystem")
            return yield* new Ops.SkillOperationError({ reason: "review-invalid" });
          const row = yield* journal.findById(input.opId, { includePaths: true });
          if (row && row.operationClass !== input.operationClass)
            return yield* new Ops.SkillOperationError({ reason: "review-invalid" });
          const envelope =
            row?.details && Option.getOrUndefined(decodeOperationEnvelope(row.details.planJson));
          if (envelope && envelope.operationClass !== input.operationClass)
            return yield* new Ops.SkillOperationError({ reason: "review-invalid" });
          if (
            !row ||
            !envelope ||
            !Executor.matchesPlacement(envelope.direction, envelope.action, row.kind) ||
            !isPlacementKind(row.kind)
          )
            return yield* new Ops.SkillOperationError({ reason: "undo-unavailable" });
          const { kind } = row;
          if (kind === "setup" && input.purpose === "repair")
            return yield* new Ops.SkillOperationError({
              reason: row.status === "repair-required" ? "repair-required" : "undo-unavailable",
            });
          const isLink =
            kind === "update"
              ? envelope.action.endsWith("-link")
              : kind !== "setup" && kind !== "install-copy" && kind !== "remove-copy";
          if (isLink && input.purpose === "repair")
            return yield* new Ops.SkillOperationError({ reason: "undo-unavailable" });
          const action: Action =
            kind === "update"
              ? { kind, mode: isLink ? "link" : "copy" }
              : { kind: input.purpose === "undo" ? (inverseKinds[kind] ?? kind) : kind };
          const args = { ...context, opId: input.opId };
          const result = yield* input.purpose === "repair"
            ? copy.previewCopyRepair({ ...args, disposition: input.disposition })
            : kind === "setup"
              ? setup.previewUndoSetup(args)
              : isLink
                ? copy.previewLinkUndo(args)
                : copy.previewCopyUndo(args);
          return projectPreview(action, input.purpose, result);
        }),
      ),
  );

  const owners: Partial<Record<string, typeof copy.applyLink>> = {
    setup: setup.applySetup,
    "install-copy": copy.applyCopyInstall,
    "update-copy": copy.applyCopyUpdate,
    "remove-copy": copy.applyCopyRemove,
    "undo-setup": setup.applyUndoSetup,
    "undo-install-copy": copy.applyCopyUndo,
    "undo-update-copy": copy.applyCopyUndo,
    "undo-remove-copy": copy.applyCopyUndo,
    "repair-copy": copy.applyCopyRepair,
    "install-link": copy.applyLink,
    "update-link": copy.applyLink,
    unlink: copy.applyLink,
    relink: copy.applyLink,
    forget: copy.applyLink,
    "undo-install-link": copy.applyLinkUndo,
    "undo-update-link": copy.applyLinkUndo,
    "undo-unlink": copy.applyLinkUndo,
    "undo-relink": copy.applyLinkUndo,
    "undo-forget": copy.applyLinkUndo,
  };
  const apply = Effect.fn("SkillPlacementOperations.apply")(
    (
      binding: AuthenticatedSession,
      input: Ops.SkillApplyOperationInput,
      direction: "forward" | "inverse",
    ) =>
      run(
        binding,
        true,
        Effect.fnUntraced(function* (context, prove): Effect.fn.Return<
          Ops.SkillOperationApplyResult,
          Ops.SkillOperationError | Executor.SkillOperationExecutorError
        > {
          const args = { ...input, ...context };
          const selected = yield* executor.probeApply({ ...args, direction });
          let receipt: Executor.SkillOperationExecuteResult;
          if ("action" in selected) {
            const owner = Object.hasOwn(owners, selected.action)
              ? owners[selected.action]
              : undefined;
            if (!owner) return yield* new Ops.SkillOperationError({ reason: "review-invalid" });
            const proveLive = prove.pipe(
              Effect.map((proof) => Sessions.checkExactRpcSession(sql, proof)),
              Effect.mapError(
                () => new Executor.SkillOperationExecutorError({ reason: "stale-grant" }),
              ),
            );
            receipt = yield* owner({ ...args, proveLive });
          } else receipt = selected;
          const { operation } = receipt;
          const { opId, status } = operation;
          const targets = toSkillApplyTargets(operation);
          if (receipt.receipt === "existing") return { opId, targets, status, receipt: "existing" };
          if (status === "pending")
            return yield* new Ops.SkillOperationError({ reason: "storage-error", opId });
          return { opId, targets, status, receipt: "reserved" };
        }),
      ),
  );

  const listOperations = Effect.fn("SkillPlacementOperations.listOperations")(
    (binding: AuthenticatedSession, input: Ops.SkillListOperationsInput) =>
      run(
        binding,
        false,
        Effect.fnUntraced(function* () {
          const limit = "opId" in input ? 1 : input.limit;
          const cursor =
            "cursor" in input && input.cursor !== undefined
              ? decodeSkillHistoryCursor(environmentId, input.cursor)
              : undefined;
          if (cursor === null)
            return yield* new Ops.SkillOperationError({ reason: "cursor-invalid" });
          const entries = yield* journal.listHistoryPage({
            limit,
            includePaths: true,
            ...("opId" in input ? { onlyOpId: input.opId } : cursor ? { before: cursor } : {}),
          });
          return toSkillHistoryResult(environmentId, entries, limit);
        }),
      ),
  );

  return {
    previewOperation,
    previewUndo,
    listOperations,
    applyOperation: (binding: AuthenticatedSession, input: Ops.SkillApplyOperationInput) =>
      apply(binding, input, "forward"),
    applyUndo: (binding: AuthenticatedSession, input: Ops.SkillApplyUndoInput) =>
      apply(binding, input, "inverse"),
  };
});

/** @public Destination service for the placement RPC handlers. */
export class SkillPlacementOperations extends Context.Service<
  SkillPlacementOperations,
  Effect.Success<typeof make>
>()("t3/skills/SkillPlacementOperations") {}
export const layer = Layer.effect(SkillPlacementOperations, make);
