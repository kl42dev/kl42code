import {
  SkillOperationError,
  type SkillListOperationsResult,
  type SkillOperationApplyResult,
  type SkillOperationId,
  type SkillOperationPreviewResult,
  type SkillOperationRequestId,
  type SkillPlacementAction,
  type SkillPreviewUndoInput,
} from "@t3tools/contracts/skillOperations";
import * as Schema from "effect/Schema";
import { skillPlacementReady, type SkillsAuthority } from "./skillsAuthority.ts";
import type { SkillsView } from "./skillsManager.ts";
import {
  failure,
  skillOperationCapability as cap,
  skillCapability,
  type SkillsManagerOperationAdapter,
  type SkillsOperationConfirmToken,
  type SkillsOperationHistoryView,
  type SkillsOperationTitle,
  type SkillsOperationView,
  type SkillsRepairDisposition,
  type SkillsOperationResult,
} from "./skillsManagerTypes.ts";
import {
  cleanDisplayText,
  correctiveCommand,
  operationReasonGroup,
} from "./skillsOperationText.ts";
import type { createSkillsOperationOffers } from "./skillsOperationOffers.ts";
import type { SkillsSources } from "./skillsSources.ts";

type HistoryItem = SkillListOperationsResult["operations"][number];
type Ready = Extract<SkillsOperationView, { state: "ready" }>;
type Review = Extract<SkillOperationPreviewResult, { kind: "ready" }>;
type Choice = Parameters<SkillsManagerOperationAdapter["setOperationChoice"]>[0];
type ApplyCommand = "applySkillOperation" | "applySkillUndo";
type Offers = ReturnType<typeof createSkillsOperationOffers>;
type Offer = NonNullable<ReturnType<Offers["resolve"]>>;
const done = { ok: true, value: undefined } as const;
const fail = (error: Extract<SkillsOperationResult, { ok: false }>["error"]) =>
  ({ ok: false, error }) as const;
const title = (
  { action, direction }: Pick<SkillOperationPreviewResult, "action" | "direction">,
  disposition?: SkillsRepairDisposition,
): SkillsOperationTitle => ({
  intent:
    action.kind === "install-copy" || action.kind === "install-link" ? "install" : action.kind,
  direction,
  mode:
    action.kind === "update"
      ? action.mode
      : action.kind === "setup"
        ? null
        : action.kind === "install-copy" || action.kind === "remove-copy"
          ? "copy"
          : "link",
  disposition: disposition ?? null,
});
const outcome = ({ status, reason }: SkillOperationApplyResult["targets"][number]) => ({
  status,
  reason: reason ? operationReasonGroup(reason) : null,
});
const recovery = (t: SkillsOperationTitle, status: HistoryItem["status"]) => ({
  undo: t.direction === "forward" && status === "applied" ? cap() : null,
  repair: t.mode === "copy" && status === "repair-required" ? cap() : null,
});
const secureBytes = globalThis.crypto?.getRandomValues
  ? (length: number) => globalThis.crypto.getRandomValues(new Uint8Array(length))
  : undefined;

const isSkillOperationError = Schema.is(SkillOperationError);
let sequence = 0;

function choiceReason({ view }: Offer, choice: Choice) {
  if (!view.capability.enabled) return view.capability.reason;
  if (choice.claudeAlias !== undefined && !view.claudeAliasOption) return "not-applicable";
  const mode = view.modes.find(({ mode }) => mode === (choice.mode ?? "copy"));
  return mode?.capability.reason ?? (choice.mode && !mode ? "not-applicable" : null);
}

function selectedAction(
  action: SkillPlacementAction | null,
  choice: Choice,
): SkillPlacementAction | null {
  if (
    action?.kind === "install-copy" &&
    choice.mode === "link" &&
    action.destination.kind !== "checkout"
  )
    return { ...action, kind: "install-link", destination: action.destination };
  if (action?.kind === "setup" && action.destination.kind === "registered")
    return { ...action, destination: action.destination, claudeAlias: choice.claudeAlias ?? false };
  if (action?.kind === "remove-copy" || (action?.kind === "update" && action.mode === "copy"))
    return { ...action, overwriteEdited: choice.overwriteEdited ?? false };
  return action;
}

export function createSkillsOperations(
  read: () => SkillsView,
  auth: SkillsAuthority,
  offers: Offers,
  sources: SkillsSources,
  changed: () => void,
  rereadDetail: () => void,
  s1Busy: () => boolean,
  target: () => string,
  randomBytes: ((length: number) => Uint8Array) | undefined = secureBytes,
) {
  let operation: SkillsOperationView | null = null;
  let job: AbortController | null = null;
  let binding: ReturnType<typeof session> | null = null;
  let current: { offer: Offer; choice: Choice } | { undo: SkillPreviewUndoInput } | null = null;
  let review: { value: Review; ready: Ready } | null = null;
  let attempt: SkillOperationRequestId | null = null;
  let history: SkillsOperationHistoryView | null = null;
  let historyJob: AbortController | null = null;
  let cursor: SkillListOperationsResult["nextCursor"] = null;
  let items: readonly HistoryItem[] = [];
  const session = () => ({
    authorization: auth.value().authorization,
    context: read().context,
    target: target(),
  });
  const sameSession = (before: ReturnType<typeof session>) => {
    const after = session();
    return (
      read().visible &&
      before.context === after.context &&
      before.target === after.target &&
      before.authorization?.socket === after.authorization?.socket &&
      before.authorization?.route === after.authorization?.route
    );
  };
  const enabled = () =>
    read().visible && skillPlacementReady(auth.value(), read().context.environmentId);
  const busy = () => operation?.state === "preparing" || operation?.state === "submitting";
  const show = (value: SkillsOperationView | null) => {
    operation = value;
    changed();
  };
  const applyCommand = () =>
    current && "undo" in current ? "applySkillUndo" : "applySkillOperation";
  const canWrite = (command: ApplyCommand) =>
    cap(!randomBytes ? "unsupported" : s1Busy() ? "busy" : auth.allows(command) ? null : "denied");

  const repairChoices = () =>
    operation?.state === "ready"
      ? operation.choices.dispositions
      : operation && "dispositions" in operation
        ? operation.dispositions
        : [];
  const sameCap = (a: Ready["confirm"], b: Ready["confirm"]) =>
    a.enabled === b.enabled && a.reason === b.reason;
  function close() {
    job?.abort();
    operation = current = review = attempt = binding = job = null;
  }
  function dismiss(force = false, keepUnknown = false) {
    const unknown = operation?.state === "interrupted" && operation.kind === "unknown";
    const pending = operation?.state === "submitting" || (keepUnknown && unknown);
    const title = !force && pending && operation ? operation.title : null;
    close();
    if (title) interrupted(title, "unknown", null);
  }

  async function preview(): Promise<SkillsOperationResult> {
    if (!current) return fail("no-review");
    if (s1Busy() || operation?.state === "submitting") return fail("busy");
    const flow = current;
    const undo = "undo" in flow ? flow.undo : null;
    const command = undo ? "previewSkillUndo" : "previewSkillOperation";
    if (!enabled() || !auth.allows(command)) return fail("denied");
    const action = "offer" in flow ? selectedAction(flow.offer.action, flow.choice) : null;
    if (!undo && !action) return fail("not-applicable");
    const source = undo && items.find((item) => item.opId === undo.opId);
    const initial = action
      ? title({ action, direction: "forward" })
      : ({
          ...(source ? title(source) : (operation?.title ?? { intent: "install", mode: null })),
          direction: undo!.purpose,
          disposition: undo!.purpose === "repair" ? undo!.disposition : null,
        } as SkillsOperationTitle);
    job?.abort();
    const request = (job = new AbortController());
    const signal = request.signal;
    const bound = (binding = session());
    const live = () => job === request && sameSession(bound);
    review = attempt = null;
    let dispositions: readonly SkillsRepairDisposition[] =
      undo?.purpose === "repair" ? repairChoices().map(({ value }) => value) : [];
    show({ state: "preparing", title: initial });
    let disposition = initial.disposition;
    const projectChoices = () => dispositions.map((value) => ({ value, capability: cap() }));
    try {
      let result = undo
        ? await auth.call("previewSkillUndo", undo, signal)
        : await auth.call("previewSkillOperation", { action: action! }, signal);
      if (!live()) return fail("target-changed");
      dispositions = result.offeredDispositions ?? dispositions;
      if (
        undo?.purpose === "repair" &&
        undo.disposition === "restore" &&
        result.kind === "refused" &&
        result.offeredDispositions?.[0] &&
        result.offeredDispositions[0] !== "restore"
      ) {
        disposition = result.offeredDispositions[0];
        current = { undo: { ...undo, disposition } };
        result = await auth.call("previewSkillUndo", { ...undo, disposition }, signal);
        if (!live()) return fail("target-changed");
        dispositions = result.offeredDispositions ?? dispositions;
      }
      const resultTitle = title(result, disposition ?? undefined);
      const modes = "offer" in flow ? flow.offer.view.modes : [];
      const switchToCopy =
        resultTitle.mode === "link" &&
        modes.some((mode) => mode.mode === "copy" && mode.capability.enabled)
          ? cap()
          : null;
      if (result.kind !== "ready") {
        const reason = operationReasonGroup(result.reason);
        show({
          state: result.kind,
          title: resultTitle,
          reason,
          correctiveCommand: correctiveCommand(result.reason, result.correctiveAction),
          switchToCopy: [
            "link-unavailable",
            "needs-owned-git",
            "unsupported-platform",
            "git-ignore",
            "git-tracked",
          ].includes(reason)
            ? switchToCopy
            : null,
          overwriteEdited:
            result.reason === "changed-copy" &&
            (action?.kind === "remove-copy" ||
              (action?.kind === "update" && action.mode === "copy"))
              ? cap()
              : null,
          dispositions: projectChoices(),
          previewAgain: cap(),
        });
        return done;
      }
      const repair = result.disclosures;
      const ready: Ready = {
        state: "ready",
        title: resultTitle,
        confirmToken: String(++sequence) as SkillsOperationConfirmToken,
        targets: result.targets.map((t) => ({
          leaf: cleanDisplayText(t.label, 80),
          path: cleanDisplayText(t.path, 4096),
          before: t.before.entryKind,
          after: t.after.entryKind,
          revisionChange: t.before.revisionId !== t.after.revisionId,
          gitEffect: t.gitEffect,
          undoAvailable: t.inverse.available,
          notice: t.reason ? operationReasonGroup(t.reason) : null,
        })),
        undoAvailable: result.undo.available,
        choices: {
          modes,
          selectedMode: modes.length ? resultTitle.mode : null,
          dispositions: projectChoices(),
          selectedDisposition: disposition,
          claudeAlias:
            action?.kind === "setup" && action.destination.kind === "registered"
              ? { value: action.claudeAlias ?? false, capability: cap() }
              : null,
        },
        overwritesLocalEdits: !!(action && "overwriteEdited" in action && action.overwriteEdited),
        linkNotice:
          resultTitle.mode === "link"
            ? {
                claudeAliasMissing:
                  result.readiness.some((row) => row.status === "alias-missing") ||
                  result.targets.some((t) => t.reason === "claude-alias-missing"),
              }
            : null,
        switchToCopy,
        setupKeepsDirectories: !!result.setupAcknowledgement,
        repair: repair
          ? {
              releasesOwnership: repair.releasesOwnership,
              dropsSavedUndo: repair.dropsSavedUndo,
              checkoutGone: repair.checkoutGone,
              checkoutUnregistered: repair.checkoutUnregistered,
              manualClear: !!result.manualClearNotice,
            }
          : null,
        retryNotice: null,
        confirm: canWrite(undo ? "applySkillUndo" : "applySkillOperation"),
      };
      review = { value: result, ready };
      show(ready);
      return done;
    } catch (error) {
      if (!live()) return fail("target-changed");
      show({
        state: "refused",
        title: initial,
        reason: isSkillOperationError(error) ? operationReasonGroup(error.reason) : "other",
        correctiveCommand: isSkillOperationError(error)
          ? correctiveCommand(error.reason, error.correctiveAction)
          : null,
        switchToCopy: null,
        overwriteEdited: null,
        dispositions: projectChoices(),
        previewAgain: cap(),
      });
      return fail(failure(error));
    }
  }

  function interrupted(
    t: SkillsOperationTitle,
    kind: "unknown" | "expired" | "nothing-changed",
    reason: Extract<SkillsOperationView, { state: "interrupted" }>["reason"],
    retry = false,
  ) {
    if (!retry) attempt = null;
    show({
      state: "interrupted",
      title: t,
      kind,
      reason,
      tryAgain: retry ? cap() : null,
      previewAgain: cap(current ? null : "no-review"),
      openHistory: cap(),
    });
  }

  function settle(
    result: Pick<SkillOperationApplyResult, "opId" | "status" | "targets">,
    t: SkillsOperationTitle,
    undoAvailable = true,
  ) {
    attempt = review = null;
    show({
      state: "settled",
      title: t,
      opId: result.opId,
      status: result.status,
      targets: result.targets.map(outcome),
      ...recovery(t, result.status),
      ...(undoAvailable ? {} : { undo: null }),
      openHistory: cap(),
      refresh: result.status === "pending" ? cap() : null,
    });
    sources.start("inventory");
  }

  async function apply(retry: boolean): Promise<SkillsOperationResult> {
    if (!review || !binding || !sameSession(binding) || !current) return fail("target-changed");
    const { ready, value } = review;
    const command = applyCommand();
    const capability = canWrite(command);
    if (!capability.enabled) return fail(capability.reason);
    if (!retry) {
      const bytes = randomBytes?.(16);
      if (bytes?.length !== 16) return fail("unsupported");
      attempt = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
        "",
      ) as SkillOperationRequestId;
    }
    const requestId = attempt;
    if (!requestId) return fail("target-changed");
    const request = (job = new AbortController());
    const bound = binding;
    const live = () => job === request && sameSession(bound);
    const t = ready.title;
    show({ state: "submitting", title: t });
    try {
      const result = await auth.call(
        command,
        { requestId, reviewId: value.reviewId, operationClass: value.operationClass },
        request.signal,
      );
      if (!live()) return fail("target-changed");
      settle(result, t, ready.undoAvailable);
      return done;
    } catch (error) {
      if (!live()) return fail("target-changed");
      if (isSkillOperationError(error)) {
        if (error.opId) {
          const found = await lookup(error.opId, request.signal).catch(() => undefined);
          if (!live()) return fail("target-changed");
          if (found) {
            settle(found, title(found, t.disposition ?? undefined), ready.undoAvailable);
            return done;
          }
          interrupted(t, "unknown", null);
        } else if (error.reason === "busy" && !retry) {
          attempt = null;
          show({ ...ready, retryNotice: "busy" });
        } else {
          const reason = operationReasonGroup(error.reason);
          interrupted(
            t,
            error.reason === "review-expired"
              ? "expired"
              : error.reason === "review-used" || error.reason === "busy"
                ? "unknown"
                : "nothing-changed",
            reason,
            error.reason === "busy",
          );
        }
      } else interrupted(t, "unknown", null, true);
      return fail(failure(error));
    }
  }

  const lookup = (opId: SkillOperationId, signal: AbortSignal) =>
    auth
      .call("listSkillOperations", { opId }, signal)
      .then((page) => page.operations.find((item) => item.opId === opId));
  const historyCapability = () => (busy() ? skillCapability("busy") : offers.historyCapability());
  const historyItem = (item: HistoryItem) => {
    const t = title(item);
    const reason = item.targets.find((target) => target.reason)?.reason;
    return {
      opId: item.opId,
      title: t,
      status: item.status,
      createdAt: item.createdAt,
      finishedAt: item.finishedAt,
      targetReason: reason ? operationReasonGroup(reason) : null,
      ...recovery(t, item.status),
      refresh: cap(),
    };
  };
  async function loadHistory(more: boolean): Promise<SkillsOperationResult> {
    const c = historyCapability();
    if (!c.enabled) return fail(c.reason);
    historyJob?.abort();
    const request = (historyJob = new AbortController());
    const bound = session();
    const live = () => historyJob === request && sameSession(bound);
    if (!more) items = [];
    history = { status: "loading", error: null, items: items.map(historyItem), more: null };
    changed();
    try {
      const page = await auth.call(
        "listSkillOperations",
        { limit: 50, ...(more && cursor ? { cursor } : {}) },
        request.signal,
      );
      if (!live()) return fail("target-changed");
      items = more ? [...items, ...page.operations] : page.operations;
      cursor = page.nextCursor;
      history = {
        status: "ready",
        error: null,
        items: items.map(historyItem),
        more: cursor ? cap() : null,
      };
    } catch (error) {
      if (!live()) return fail("target-changed");
      if (more && failure(error) === "cursor-invalid") return loadHistory(false);
      history = { ...history, status: "error", error: failure(error), more: more ? cap() : null };
      changed();
      return fail(failure(error));
    }
    changed();
    return done;
  }

  const closeHistory = () => {
    historyJob?.abort();
    historyJob = history = cursor = null;
    items = [];
  };
  const methods: SkillsManagerOperationAdapter = {
    async openOperation(id, choice = {}) {
      if (busy() || s1Busy()) return fail("busy");
      const entry = offers.resolve(id);
      if (!entry || !enabled()) return fail("target-changed");
      const reason = choiceReason(entry, choice);
      if (reason) return fail(reason);
      if (!entry.action) return fail("not-applicable");
      current = {
        offer: entry,
        choice: {
          ...(choice.mode && { mode: choice.mode }),
          ...(entry.view.claudeAliasOption && { claudeAlias: choice.claudeAlias ?? false }),
        },
      };
      return preview();
    },
    async setOperationChoice(choice) {
      if (!current || !operation) return fail("no-review");
      if (operation.state === "submitting" || s1Busy()) return fail("busy");
      if ("offer" in current) {
        const reason = choiceReason(current.offer, choice);
        if (reason) return fail(reason);
        if (
          choice.disposition ||
          (choice.overwriteEdited &&
            !(
              (operation.state === "refused" && operation.overwriteEdited?.enabled) ||
              current.choice.overwriteEdited
            ))
        )
          return fail("not-applicable");
        current = { ...current, choice: { ...current.choice, ...choice } };
      } else if (
        current.undo.purpose === "repair" &&
        choice.disposition &&
        repairChoices().some(
          (option) => option.value === choice.disposition && option.capability.enabled,
        )
      )
        current = { undo: { ...current.undo, disposition: choice.disposition } };
      else return fail("not-applicable");
      return preview();
    },
    switchOperationToCopy: () => methods.setOperationChoice({ mode: "copy" }),
    confirmOperation: (token) =>
      operation?.state === "ready" && operation.confirmToken === token
        ? apply(false)
        : Promise.resolve(fail("target-changed")),
    retryOperation: () =>
      operation?.state === "interrupted" && operation.tryAgain?.enabled
        ? apply(true)
        : Promise.resolve(fail("target-changed")),
    previewOperationAgain: preview,
    async refreshOperation(opId) {
      if (busy() || s1Busy()) return fail("busy");
      const before = session();
      const prior = operation;
      const priorHistory = history;
      try {
        const item = await lookup(opId, new AbortController().signal);
        if (!item || !sameSession(before)) return fail("target-changed");
        if (operation === prior && prior?.state === "settled" && prior.opId === opId)
          settle(item, title(item));
        if (history && history === priorHistory) {
          items = items.map((old) => (old.opId === opId ? item : old));
          history = { ...history, items: items.map(historyItem) };
          changed();
        }
        return done;
      } catch (error) {
        return fail(failure(error));
      }
    },
    async previewOperationUndo(opId, purpose) {
      if (busy() || s1Busy()) return fail("busy");
      const row = items.find((item) => item.opId === opId);
      const settled = operation?.state === "settled" && operation.opId === opId ? operation : null;
      if (!row && !settled) return fail("no-placement");
      if (!(settled ?? (row && recovery(title(row), row.status)))?.[purpose])
        return fail("not-applicable");
      const input = { opId, operationClass: row?.operationClass ?? "filesystem" } as const;
      current = {
        undo:
          purpose === "repair"
            ? { ...input, purpose, disposition: "restore" }
            : { ...input, purpose },
      };
      return preview();
    },
    closeOperation() {
      if (!operation) return;
      dismiss();
      if (!operation) {
        changed();
        if (!history) rereadDetail();
      }
    },
    async openOperationHistory() {
      const c = historyCapability();
      if (!c.enabled) return fail(c.reason);
      close();
      closeHistory();
      return loadHistory(false);
    },
    loadMoreOperationHistory: () =>
      history?.more?.enabled ? loadHistory(true) : Promise.resolve(fail("no-more")),
    closeOperationHistory() {
      if (!history) return;
      closeHistory();
      changed();
      if (!operation) rereadDetail();
    },
  };
  return {
    methods,
    busy,
    historyCapability,
    snapshot() {
      if (operation?.state === "ready") {
        const confirm = canWrite(applyCommand());
        if (!sameCap(confirm, operation.confirm)) operation = { ...operation, confirm };
      } else if (operation?.state === "interrupted" && operation.tryAgain) {
        const tryAgain = canWrite(applyCommand());
        if (!sameCap(tryAgain, operation.tryAgain)) operation = { ...operation, tryAgain };
      }
      return { operation, operationHistory: history };
    },
    closeIfBoundTo(key: object) {
      if (current && "offer" in current && current.offer.bound === key) dismiss();
    },
    reset(force = false) {
      dismiss(force);
      closeHistory();
    },
    suspend() {
      job?.abort();
      historyJob?.abort();
      job = historyJob = null;
      if (operation?.state === "submitting") interrupted(operation.title, "unknown", null, true);
      else if (operation?.state === "preparing") close();
      if (history?.status === "loading") history = null;
    },
    connectionChanged() {
      dismiss(false, true);
      closeHistory();
    },
  };
}
