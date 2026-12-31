import type { createSkillsOperations } from "./skillsOperations.ts";
import type { createSkillsOperationOffers } from "./skillsOperationOffers.ts";
import { activePromptSkillKey, type ProviderDriverKind } from "@t3tools/contracts";
import { createSkillsFileActions } from "./skillsFileActions.ts";
import { configuredPins, createSkillsPinEdits, pinTarget } from "./skillsPinEdits.ts";
import {
  skillCapability,
  failure,
  type LocalRef,
  type SkillsLocalToolsReopen,
  type SkillsPinsView,
  type SkillsTargetId,
  type SkillsPackageTarget,
  type SkillsFileReceipt,
  type SkillsDetailOperation,
} from "./skillsManagerTypes.ts";
import type { Authorization, SkillsAuthority } from "./skillsAuthority.ts";
import { invalidCursor, type SkillsSources } from "./skillsSources.ts";
import { createSkillsActionRuns, type ActionScope } from "./skillsActionRuns.ts";
import type {
  SkillsManagerAdapter,
  SkillsManagerParityAdapter,
  SkillsResult,
  SkillsRowView,
  SkillsOwner,
  SkillsView,
} from "./skillsManager.ts";
import type { ConnectSkillsResult } from "./connectRegistry.ts";
import { skillActionCapabilities } from "./skillsActionCapabilities.ts";
import { createSkillsCheckoutActions } from "./skillsCheckoutActions.ts";
import { createSkillsSelectionActions } from "./skillsSelectionActions.ts";

import {
  createSkillsPanel,
  sameSkillsTarget,
  transitionSkillsPanel,
  type Detail,
  type ActionPanel,
  type PanelDetail,
} from "./skillsActionPanel.ts";
import { createSkillsRelayReview } from "./skillsRelayReview.ts";
import { revalidateSkillsDetail } from "./skillsActionRevalidation.ts";
import { createSkillsToolsLaunch } from "./skillsToolsLaunch.ts";
import { createSkillsDetailProjection } from "./skillsDetailProjection.ts";
import type { SkillsDeliveryRow } from "./skillsSourceRows.ts";

const denied = { ok: false, error: "denied" } as const;
const stale = { ok: false, error: "stale" } as const;
const done = { ok: true, value: undefined } as const;
const unwrap = <A>(r: ConnectSkillsResult<A>) => {
  if (!r.ok) throw r;
  return r.value;
};
const revisionInput = ({
  packageId,
  revisionId,
}: {
  packageId: Detail<"local">["ref"]["packageId"];
  revisionId: Detail<"local">["ref"]["revisionId"];
}) => ({ packageId, revisionId });
const sameLocalRevision = (before: LocalRef, after: LocalRef) =>
  before.environmentId === after.environmentId &&
  before.packageId === after.packageId &&
  before.revisionId === after.revisionId;

type LocalToolsRecall = {
  readonly state: "open" | "closed" | "unavailable";
  readonly ref: LocalRef;
  readonly displayName: string;
  readonly context: SkillsView["context"];
  readonly launch: SkillsView["launch"];
  readonly socket: Authorization["socket"];
  readonly route: Authorization["route"];
};
export type SkillsPanelOpen = (
  owners: ActionPanel["owners"],
  row: SkillsRowView | undefined,
  operation: SkillsDetailOperation,
  load: (signal: AbortSignal, panel: ActionPanel) => Promise<PanelDetail>,
) => Promise<SkillsResult>;
export function createSkillsActions(
  read: () => SkillsView,
  auth: SkillsAuthority,
  sources: SkillsSources,
  changed: () => void,
  selectedDriver: () => ProviderDriverKind | undefined,
  targetId: () => SkillsTargetId,
  operationOffers: ReturnType<typeof createSkillsOperationOffers>["detailOffers"],
  operations: ReturnType<typeof createSkillsOperations>,
  publishReceipt: (receipt: SkillsFileReceipt) => void,
) {
  let panel: ActionPanel | null = null;
  const pins = createSkillsPinEdits(read, auth, selectedDriver, () => panel);
  let tools: ActionPanel | null = null;
  let localToolsRecall: LocalToolsRecall | null = null;
  const toolsTarget = () => (tools?.detail.kind === "package" ? tools.detail.target : null);
  const detail = () => panel?.detail ?? null;
  const canAct = () => read().visible && (!panel || panel.state.kind === "current");
  const runs = createSkillsActionRuns(
    () => panel,
    canAct,
    changed,
    () => {
      advance();
      changed();
    },
  );
  const run: typeof runs.run = (...args) =>
    operations.busy() ? Promise.resolve({ ok: false, error: "busy" }) : runs.run(...args);
  function close() {
    runs.cancelStandalone();
    const p = panel;
    if (!p) return;
    operations.closeIfBoundTo(p);
    panel = null;
    transitionSkillsPanel(p, { kind: "close" });
    const active = runs.detail();
    if (
      !(active?.mode === "relay" && active.owner === p) &&
      (p.detail.kind === "pull" || p.detail.kind === "publish")
    )
      sources.store?.cancelReview(p.detail.review.reviewId);
  }
  function begin(
    owners: ActionPanel["owners"],
    value: PanelDetail = { kind: "loading" },
    row?: SkillsRowView,
  ) {
    toolsLaunch.reset();
    close();
    return (panel = createSkillsPanel(owners, read().launch, value, row));
  }
  async function open(
    owners: ActionPanel["owners"],
    row: SkillsRowView | undefined,
    operation: SkillsDetailOperation,
    load: (signal: AbortSignal, panel: ActionPanel) => Promise<PanelDetail>,
  ): Promise<SkillsResult> {
    const p = begin(owners, undefined, row);
    const signal = p.controller.signal;
    const reply = load(signal, p).then(
      (value) => {
        if (signal.aborted) return stale;
        p.detail = value;
        changed();
        return done;
      },
      (error: unknown) => {
        if (signal.aborted) return stale;
        p.detail = { kind: "error", reason: failure(error), operation };
        changed();
        return { ok: false, error: failure(error) } as const;
      },
    );
    changed();
    return new Promise((resolve) => {
      const cancel = () => resolve(stale);
      if (signal.aborted) {
        cancel();
        return;
      }
      signal.addEventListener("abort", cancel, { once: true });
      void reply.then((value) => {
        signal.removeEventListener("abort", cancel);
        resolve(value);
      });
    });
  }
  const edited = pins.current;
  const surfaceReason = () => (read().suspended ? "suspended" : read().visible ? null : "hidden");
  const taskBlocked = () => surfaceReason() ?? (runs.detail() || operations.busy() ? "busy" : null);
  const blocked = () =>
    taskBlocked() ?? (panel?.state.kind === "checking" ? "checking" : !canAct() ? "stale" : null);
  const pinBlocked = () => blocked() ?? (runs.pendingPin() ? "busy" : null);
  const openingReason = () => {
    const pending = runs.detail();
    return (
      surfaceReason() ??
      (panel && pending?.owner === panel && pending.mode === "write" ? "busy" : null)
    );
  };
  const rowOpenReason = (ref: SkillsRowView["ref"]) =>
    openingReason() ?? sources.openRowReason(ref);
  const createBlocked = () =>
    surfaceReason() ?? (runs.creating() || operations.busy() ? "busy" : null);

  const setPins = (p: SkillsPinsView, names: readonly string[] | null, scope?: ActionScope) => {
    const target = pinTarget(read().launch);
    return run(
      "write",
      (s, receipt) => pins.write(p, names, s, target, receipt),
      scope ? () => read().visible : canAct,
      scope,
    );
  };
  const changePin = (p: SkillsPinsView, key: string, pin: boolean, scope?: ActionScope) => {
    const error = pins.inheritanceBlock(p);
    if (error) return Promise.resolve({ ok: false, error } as const);
    const names = configuredPins(p);
    const sameKey = (name: string) => activePromptSkillKey(name) === activePromptSkillKey(key);
    if (pin === names.some(sameKey)) return Promise.resolve(done);
    return setPins(p, pin ? [...names, key] : names.filter((name) => !sameKey(name)), scope);
  };
  const editPins = (edit: keyof ReturnType<typeof pins.edits> | "remove", key?: string) => {
    const p = detail()?.kind === "pins" && edited();
    const affordance = pins.affordance(p || null, pinBlocked());
    const cap = edit === "remove" ? affordance.remove(key ?? "") : affordance.edits[edit];
    if (!p || !cap.enabled)
      return Promise.resolve({ ok: false, error: cap.reason ?? "needs-detail" } as const);
    if (key !== undefined) return changePin(p, key, edit === "add");
    return setPins(p, edit === "reset" ? null : []);
  };
  const files = createSkillsFileActions({
    read,
    auth,
    sources,
    panel: () => panel,
    pins,
    open,
    close: leaveDetail,
    run,
    blocked,
    openingReason,
    canAct,
    targetId,
    publishReceipt,
  });
  const selection = createSkillsSelectionActions({
    panel: () => panel,
    read,
    run,
    blocked,
    auth,
    targetId,
    changed,
  });
  const actionRow = (ref: SkillsRowView["ref"]) => {
    const retained = panel?.row?.ref === ref && sources.rebound(panel.row);
    return sources.row(ref) ?? (retained && retained.view.ref === ref ? retained : undefined);
  };
  const pinAffordance = () =>
    pins.rows(
      detail()?.kind === "pins" ? blocked() : surfaceReason(),
      sources.rowReason,
      runs.pendingPin(),
    );
  async function history(first = false): Promise<SkillsResult> {
    const p = panel;
    const value = p?.detail;
    const store = sources.store;
    if (
      historyReason(first) ||
      !p ||
      !store ||
      value?.kind !== "package" ||
      value.target.kind !== "connect" ||
      !value.target.packageId ||
      !value.target.source
    )
      return denied;
    const { source, packageId } = value.target;
    return run("read", async (signal) => {
      const result = await store.openPackage(source, packageId, value.nextCursor ?? undefined);
      if (signal.aborted) throw stale;
      if (!result.ok) {
        p.detail = { ...value, error: result.error };
        throw result;
      }
      const { revisions, nextCursor } = result.value;
      p.detail = {
        ...value,
        nextCursor,
        error: null,
        revisions: [...value.revisions, ...revisions],
        actions: [
          ...value.actions,
          ...revisions.map(({ revisionId }) => ({ source, packageId, revisionId })),
        ],
      };
    });
  }
  const live = (ref: Parameters<SkillsManagerAdapter["removeRevision"]>[0]) => {
    const value = detail();
    const history = value?.kind === "package" ? value : tools?.detail;
    return (
      sources.live(ref) ||
      (sources.exact(ref.source) && history?.kind === "package" && history.actions.includes(ref))
    );
  };
  const relay = createSkillsRelayReview({
    read,
    auth,
    sources,
    panel: () => panel,
    canAct: () => !taskBlocked(),
    open,
    onRevoked: () => {
      leaveDetail();
      changed();
    },
  });
  function advance() {
    const p = panel;
    if (!read().visible || runs.detail() || p?.state.kind !== "checking" || p.verifying) return;
    const controller = p.controller;
    transitionSkillsPanel(p, { kind: "verify" });
    const settle = (result: Awaited<ReturnType<typeof revalidateSkillsDetail>>) => {
      if (panel !== p || p.controller !== controller || controller.signal.aborted) return;
      if (result.kind === "revoked") {
        leaveDetail();
        return;
      }
      transitionSkillsPanel(p, { kind: "result", state: result });
      if (result.kind === "current") {
        if (result.detail) p.detail = result.detail;
        if (result.row) p.row = result.row;
        relay.watch(p);
      }
    };
    const result = revalidateSkillsDetail(p, read, auth, sources, files, pins);
    if (result instanceof Promise)
      void result.then(
        (value) => {
          settle(value);
          changed();
        },
        () => {
          settle({ kind: "stale", cause: "source" });
          changed();
        },
      );
    else settle(result);
  }
  function sourceChanged() {
    currentLocalToolsRecall();
    toolsLaunch.advance();
    advance();
  }
  const {
    localToolsReason,
    connectToolsReason,
    packageToolsReason,
    pinsReason,
    instructionsReason,
    checkoutReason,
    fileEditReason,
    lockReason,
    historyReason,
    removeReason,
    publishReason,
    remoteAffordance,
    confirmReason,
  } = skillActionCapabilities({
    read,
    auth,
    sources,
    blocked,
    taskBlocked,
    surfaceReason,
    openingReason,
    toolsTarget,
    detail,
    live,
    actionRow,
  });
  const toolsLaunch = createSkillsToolsLaunch({
    read,
    auth,
    sources,
    localReason: localToolsReason,
    connectReason: connectToolsReason,
    open: (target) => openTools(target, undefined, false),
  });
  const checkout = createSkillsCheckoutActions({
    read,
    auth,
    panel: () => panel,
    open,
    run,
    checkoutReason,
    lockReason,
  });
  const rowToolsReason = (
    ref: SkillsRowView["ref"],
    source?: NonNullable<Extract<SkillsPackageTarget, { kind: "connect" }>["source"]>,
    local = localToolsReason(),
  ) =>
    sources.rowReason(ref) ??
    (ref.kind === "connect" ? (source ? connectToolsReason(source) : "needs-choice") : local);
  const projectDetail = createSkillsDetailProjection({
    pins,
    files,
    checkout,
    selection,
    blocked,
    pinBlocked,
    packageToolsReason,
    rowToolsReason,
    actionRow,
    spaceLabel: sources.spaceLabel,
    operationOffers: (detail) => (panel && canAct() ? operationOffers(detail, panel) : []),
  });
  function currentLocalToolsRecall() {
    const recall = localToolsRecall;
    const { visible, context, launch } = read();
    if (!recall || !visible) return null;
    const { authorization, restricted } = auth.value();
    if (
      restricted ||
      recall.context !== context ||
      !sameSkillsTarget(recall.launch, launch) ||
      authorization?.socket !== recall.socket ||
      authorization.route !== recall.route ||
      localToolsReason() ||
      !auth.allows("readRevision", revisionInput(recall.ref)) ||
      sources.localRevisionRemoved(recall.ref)
    ) {
      localToolsRecall = null;
      return null;
    }
    return recall;
  }
  function localToolsName(ref: LocalRef, fallback: string) {
    const current = detail();
    return (
      (current?.kind === "local" &&
        sameLocalRevision(current.ref, ref) &&
        current.revision.summary.name) ||
      sources.localRevisionName(ref) ||
      fallback
    );
  }
  function rememberClosedLocalTools() {
    const target = toolsTarget();
    const recall = currentLocalToolsRecall();
    if (
      recall?.state === "open" &&
      target?.kind === "local" &&
      target.ref &&
      sameLocalRevision(recall.ref, target.ref)
    )
      localToolsRecall = {
        ...recall,
        state: "closed",
        displayName: localToolsName(target.ref, recall.displayName),
      };
  }
  function openTools(
    target: SkillsPackageTarget,
    row?: SkillsRowView,
    notify = true,
    displayName?: string,
  ) {
    const prior = currentLocalToolsRecall();
    localToolsRecall = null;
    const ref = target.kind === "local" ? target.ref : null;
    const { context, launch } = read();
    const { authorization } = auth.value();
    if (ref && authorization && auth.allows("readRevision", revisionInput(ref))) {
      const { socket, route } = authorization;
      localToolsRecall = {
        state:
          prior?.state === "unavailable" && sameLocalRevision(prior.ref, ref)
            ? "unavailable"
            : "open",
        ref,
        displayName: localToolsName(ref, displayName ?? ref.packageId),
        context,
        launch,
        socket,
        route,
      };
    }
    const owners =
      target.kind === "local"
        ? ["local" as const]
        : target.scope
          ? [target.scope]
          : ["connect-account" as const];
    tools = begin(
      owners,
      { kind: "package", target, revisions: [], actions: [], nextCursor: null, error: null },
      row,
    );
    if (notify) changed();
    if (target.kind === "connect" && target.packageId) void history(true);
  }
  function leaveDetail() {
    const parent = panel === tools ? null : tools;
    if (!parent) {
      tools = null;
      if (localToolsRecall?.state === "open") localToolsRecall = null;
    }
    close();
    if (parent) {
      transitionSkillsPanel(parent, { kind: "restore" });
      panel = parent;
      advance();
    }
  }
  function recheckPanel(event: "invalidate" | "resume") {
    if (!panel) return;
    if (panel.detail.kind === "loading" && panel.row?.ref.kind !== "inventory") leaveDetail();
    else transitionSkillsPanel(panel, { kind: event });
  }
  function openRow(row: NonNullable<ReturnType<SkillsSources["row"]>>) {
    const { ref } = row.view;
    const operation = { kind: "row", ref } as const;
    if (ref.kind === "local")
      return open(["local"], row.view, operation, async (signal) => {
        const { launch } = read();
        const revision = await auth
          .call("readRevision", revisionInput(ref), signal)
          .catch((error: unknown) => {
            const reason = failure(error);
            const recall = localToolsRecall;
            if (
              !signal.aborted &&
              recall &&
              sameLocalRevision(recall.ref, ref) &&
              (reason === "revision-unavailable" || reason === "revision-gone")
            )
              localToolsRecall = { ...recall, state: "unavailable" };
            throw error;
          });
        if (
          signal.aborted ||
          revision.summary.revisionId !== ref.revisionId ||
          revision.summary.packageId !== ref.packageId
        )
          throw stale;
        const recall = localToolsRecall;
        if (recall?.state === "unavailable" && sameLocalRevision(recall.ref, ref))
          localToolsRecall = toolsTarget()?.kind === "local" ? { ...recall, state: "open" } : null;
        const projectId = launch.project?.projectId;
        const selection =
          projectId && auth.allows("getSelection")
            ? await auth.call("getSelection", { projectId }, signal)
            : null;
        const pin = await Promise.resolve(checkout.inspect(launch, false, signal)).catch(
          () => null,
        );
        return { kind: "local", ref, revision, selection, checkout: pin };
      });
    return open(["inventory"], row.view, operation, (signal) =>
      files.readInventory(row, signal).catch((error: unknown) => {
        if (!signal.aborted && invalidCursor(failure(error))) sources.retry("inventory");
        throw error;
      }),
    );
  }
  function retryReason(operation: SkillsDetailOperation | null) {
    const reason = blocked();
    if (reason) return reason;
    if (!operation) return "needs-detail" as const;
    switch (operation.kind) {
      case "row":
        return sources.openRowReason(operation.ref) ?? (actionRow(operation.ref) ? null : "stale");
      case "created-copy":
        return files.createdCopyReadReason(operation.ref);
      case "pins":
        return pinsReason("driver", operation.driver);
      case "instructions":
        return instructionsReason();
      case "checkout":
        return checkoutReason(operation.registered);
      case "pull":
        return (
          sources.scopeReason(operation.ref.source) ??
          (!live(operation.ref)
            ? "stale"
            : auth.allows("importRevision", undefined, operation.destination)
              ? null
              : "denied")
        );
      case "publish":
        return publishReason(operation.ref, operation.destination);
    }
  }
  const methods = {
    openDetail(ref, source) {
      if (rowOpenReason(ref)) return;
      const row = sources.openRow(ref);
      if (!row) return;
      if (ref.kind === "connect") {
        const picked = row.view.chips.find(
          (c) => c.ref.source === source || (!source && row.view.chips.length === 1),
        );
        const owners = row.package
          ? [row.package.source.scope]
          : row.view.chips.map((c) => c.ref.source.scope);
        begin(
          owners,
          {
            kind: "connect",
            row: row.view,
            action: picked?.ref ?? null,
            ...(row.package && { spaceLabel: row.package.spaceLabel }),
          },
          row.view,
        );
        changed();
      } else void openRow(row);
    },
    openPackageTools(ref, scope) {
      if (!read().visible) return;
      if (!ref && !scope && read().tab === "connect") {
        methods.openConnectTools(undefined);
        return;
      }
      const row = ref && sources.row(ref);
      if (ref && !row) return;
      const chip = row?.view.chips.find(
        (c) => c.ref.source === scope || (!scope && row.view.chips.length === 1),
      );
      const remote =
        chip?.ref ??
        row?.package ??
        (scope && !row ? { source: scope, packageId: null } : undefined);
      if (remote) {
        if (connectToolsReason(remote.source)) return;
        openTools(
          {
            kind: "connect",
            scope: remote.source.scope,
            source: remote.source,
            packageId: remote.packageId,
            revisionId: "revisionId" in remote ? remote.revisionId : null,
          },
          row?.view,
        );
      } else if (ref?.kind !== "connect" && !localToolsReason()) {
        openTools({ kind: "local", ref: ref?.kind === "local" ? ref : null }, row?.view);
      }
    },
    openLocalTools() {
      if (!localToolsReason()) openTools({ kind: "local", ref: null });
    },
    reopenLocalTools() {
      const reason = openingReason();
      if (reason) return { ok: false, error: reason } as const;
      const recall = currentLocalToolsRecall();
      if (recall?.state !== "closed") return { ok: false, error: "not-applicable" } as const;
      openTools({ kind: "local", ref: recall.ref }, undefined, true, recall.displayName);
      return done;
    },
    openConnectTools(scope) {
      toolsLaunch.openConnect(scope);
      changed();
    },
    closePackageTools() {
      toolsLaunch.reset();
      rememberClosedLocalTools();
      tools = null;
      close();
      changed();
    },
    closeDetail() {
      if (panel === tools) rememberClosedLocalTools();
      leaveDetail();
      changed();
    },
    retryDetail(): Promise<SkillsResult> {
      const current = detail();
      const operation = current?.kind === "error" ? current.operation : null;
      const reason = retryReason(operation);
      if (!operation || reason)
        return Promise.resolve({ ok: false, error: reason ?? "needs-detail" } as const);
      switch (operation.kind) {
        case "row": {
          const row = actionRow(operation.ref);
          return row ? openRow(row) : Promise.resolve(stale);
        }
        case "created-copy":
          return methods.openCreatedSkill(operation.ref);
        case "pins":
          return methods.openPins("driver", operation.driver);
        case "instructions":
          return methods.openInstructions();
        case "checkout":
          return methods.openCheckout(operation.registered);
        case "pull":
          return methods.previewPull(operation.ref, operation.destination);
        case "publish":
          return methods.previewPublish(operation.ref, operation.destination);
      }
    },
    loadPackageHistory: () => history(),
    openPins(scope, driver) {
      const { launch } = read();
      const projectId = launch.project?.projectId;
      const reason = pinsReason(scope, driver);
      if (reason) return Promise.resolve({ ok: false, error: reason } as const);
      if (scope !== "driver") {
        begin(["inventory"], pins.scopePins(scope));
        changed();
        return Promise.resolve(done);
      }
      if (!projectId || !driver) return Promise.resolve(denied);
      return open(["inventory"], undefined, { kind: "pins", driver }, (signal) =>
        pins.readDriver(projectId, driver, signal),
      );
    },
    openInstructions() {
      const thread = read().launch.thread;
      const reason = instructionsReason();
      if (!thread || reason)
        return Promise.resolve({ ok: false, error: reason ?? "needs-thread" } as const);
      return open(["inventory"], undefined, { kind: "instructions" }, async (s) => ({
        kind: "instructions",
        value: await auth.call("readThreadInstructions", { threadId: thread.threadId }, s),
      }));
    },
    setPins(names) {
      const p = detail()?.kind === "pins" && edited();
      return p ? setPins(p, names) : Promise.resolve(denied);
    },
    addPin: (key) => editPins("add", key),
    removePin: (key) => editPins("remove", key),
    turnOffPins: () => editPins("turnOff"),
    resetPins: () => editPins("reset"),
    clearPins: () => editPins("clear"),
    togglePin(ref, key) {
      const row = actionRow(ref);
      const p = edited();
      if (!p || !row) return Promise.resolve(denied);
      const options = pinAffordance()(row);
      const pin =
        key === undefined && options.length === 1
          ? options[0]
          : options.find((option) => option.key === key);
      if (!pin) return Promise.resolve({ ok: false, error: "needs-choice" } as const);
      return pin.toggle.enabled
        ? changePin(p, pin.key, !pin.pinned, { ref, key: pin.key })
        : Promise.resolve({ ok: false, error: pin.toggle.reason } as const);
    },
    ...files.methods,
    ...selection.methods,
    ...checkout.methods,
    previewPull(ref, destination) {
      const store = sources.store;
      if (!store || !live(ref) || taskBlocked()) return Promise.resolve(denied);
      const parent = tools?.detail;
      if (
        tools &&
        parent?.kind === "package" &&
        parent.target.kind === "connect" &&
        parent.target.packageId === ref.packageId &&
        parent.target.source === ref.source
      )
        tools.detail = { ...parent, target: { ...parent.target, revisionId: ref.revisionId } };
      return relay.open(
        destination,
        [ref.source.scope],
        "importRevision",
        sources.actionRow(ref)?.view,
        { kind: "pull", ref, destination },
        async () => ({
          kind: "pull",
          destination,
          destinationLabel: auth.environmentLabel(destination),
          review: unwrap(await store.previewPull(ref)),
        }),
      );
    },
    previewPublish(ref, destination) {
      const store = sources.store;
      const row = actionRow(ref);
      return store && row && !publishReason(ref, destination)
        ? relay.open(
            ref.environmentId,
            ["local", destination.scope],
            "previewExport",
            row.view,
            { kind: "publish", ref, destination },
            async () => ({
              kind: "publish",
              sourceEnvironmentLabel: auth.environmentLabel(ref.environmentId),
              review: unwrap(
                await store.previewPublish(
                  destination,
                  ref.environmentId,
                  ref.packageId,
                  ref.revisionId,
                ),
              ),
            }),
          )
        : Promise.resolve(denied);
    },
    confirmRelayReview() {
      const owner = panel;
      const p = detail();
      const store = sources.store;
      if (!store || (p?.kind !== "pull" && p?.kind !== "publish") || confirmReason(p))
        return Promise.resolve(denied);
      const context = read().context;
      return run("relay", async () => {
        unwrap(
          p.kind === "pull"
            ? await store.confirmPull(p.review, p.destination)
            : await store.confirmPublish(p.review),
        );
        if (owner && owner === panel) {
          if (canAct()) leaveDetail();
          else transitionSkillsPanel(owner, { kind: "consume" });
        }
        if (
          p.kind === "pull" &&
          read().visible &&
          context === read().context &&
          context.environmentId === p.destination
        )
          sources.retry("local");
      });
    },
    removeRevision(ref) {
      return !removeReason(ref)
        ? run(
            "relay",
            async () => unwrap(await sources.store!.removeRevision(ref)),
            () => read().visible,
          )
        : Promise.resolve(denied);
    },
    canUsePackageTools(name, input, destination) {
      return (
        canAct() &&
        toolsTarget()?.kind === "local" &&
        auth.canUsePackageTools(name, input, destination)
      );
    },
  } satisfies Pick<
    SkillsManagerParityAdapter,
    | "openDetail"
    | "openPackageTools"
    | "openConnectTools"
    | "openLocalTools"
    | "reopenLocalTools"
    | "closePackageTools"
    | "closeDetail"
    | "loadPackageHistory"
    | "retryDetail"
    | "openPins"
    | "openInstructions"
    | "openCheckout"
    | "setPins"
    | "addPin"
    | "removePin"
    | "togglePin"
    | "turnOffPins"
    | "resetPins"
    | "clearPins"
    | "createSkill"
    | "openCreatedSkill"
    | "openInventoryFile"
    | "saveFile"
    | "deleteFile"
    | "rereadFile"
    | "previewSelection"
    | "previewSelectionIntent"
    | "previewRemoveSelection"
    | "discardSelectionReview"
    | "commitSelection"
    | "writeLock"
    | "previewPull"
    | "previewPublish"
    | "confirmRelayReview"
    | "removeRevision"
    | "canUsePackageTools"
  >;
  return {
    methods,
    blocked,
    canAct,
    createBlocked,
    rowCapabilities() {
      const opener = openingReason();
      const localRead = !opener && auth.allows("readRevision");
      const localTools = localToolsReason();
      return {
        open: (ref: SkillsRowView["ref"]) => opener ?? sources.openRowReason(ref, localRead),
        tools: (ref: SkillsRowView["ref"], source?: Parameters<typeof rowToolsReason>[1]) =>
          ref.kind === "inventory" || (ref.kind === "connect" && ref.actions.length)
            ? "not-applicable"
            : rowToolsReason(ref, source, localTools),
      };
    },
    pinAffordance,
    remoteAffordance,
    currentDetail: detail,
    busy: runs.busy,
    spaceToolsReason: connectToolsReason,
    files,
    selection,
    edited,
    evict(id: SkillsOwner) {
      if (tools?.owners.includes(id)) {
        if (tools !== panel) transitionSkillsPanel(tools, { kind: "close" });
        tools = null;
      }
      if (panel?.owners.includes(id)) leaveDetail();
    },
    invalidate(id: SkillsOwner) {
      if (!read().visible) return;
      if (tools && tools !== panel && tools.owners.includes(id))
        transitionSkillsPanel(tools, { kind: "invalidate" });
      if (panel?.owners.includes(id)) recheckPanel("invalidate");
    },
    suspend() {
      runs.cancelStandalone();
      if (tools && tools !== panel) transitionSkillsPanel(tools, { kind: "suspend" });
      if (panel) transitionSkillsPanel(panel, { kind: "suspend" });
    },
    resume() {
      if (tools && tools !== panel) transitionSkillsPanel(tools, { kind: "resume" });
      recheckPanel("resume");
    },
    launchChanged(before: SkillsView["launch"]) {
      const { launch } = read();
      if (launch.inventoryTarget && !sameSkillsTarget(panel?.launch ?? before, launch)) {
        tools = null;
        close();
      }
    },
    sourceChanged,
    reset(
      seed: boolean,
      scope?: Parameters<typeof toolsLaunch.reset>[1],
      { keepClosedTools = false } = {},
    ) {
      close();
      tools = null;
      if (!keepClosedTools || localToolsRecall?.state === "open") localToolsRecall = null;
      toolsLaunch.reset(seed, scope);
    },
    portable(id: SkillsView["context"]["environmentId"]) {
      const active = runs.detail();
      const kind =
        (active?.mode === "relay" ? active.owner?.detail.kind : undefined) ?? detail()?.kind;
      return auth.allows(kind === "pull" ? "importRevision" : "exportRevision", undefined, id);
    },
    snapshot(deliveryRow: SkillsDeliveryRow) {
      const p = canAct() ? detail() : null;
      const current = detail();
      const editing = edited();
      const pinEdits = pins.affordance(current?.kind === "pins" ? editing : null, pinBlocked());
      const writeLock = skillCapability(lockReason(current));
      const remote = remoteAffordance(true);
      const fileRow = current?.kind === "inventory" ? actionRow(current.row.ref) : undefined;
      const filePins = fileRow ? pinAffordance()(fileRow) : [];
      const recall = currentLocalToolsRecall();
      const reopenLocalTools: SkillsLocalToolsReopen | null =
        recall?.state === "closed"
          ? {
              ...revisionInput(recall.ref),
              displayName: recall.displayName,
              capability: skillCapability(openingReason()),
            }
          : null;
      const projectedDetail = projectDetail(
        current,
        read().visible,
        editing,
        writeLock,
        remote,
        deliveryRow,
      );
      return {
        detail: projectedDetail,
        busy: runs.busy() || p?.kind === "loading",
        detailStatus: panel?.state.kind === "current" ? undefined : panel?.state.kind,
        packageTools: panel !== null && tools !== null,
        toolsTarget: panel ? toolsTarget() : null,
        reopenLocalTools,
        connectToolsLaunch: toolsLaunch.snapshot(),
        controls: {
          openLocalTools: skillCapability(localToolsReason()),
          openConnectTools: skillCapability(connectToolsReason()),
          closePackageTools: skillCapability(
            toolsLaunch.present() || tools ? null : "needs-detail",
          ),
          closeDetail: skillCapability(panel ? null : "needs-detail"),
          openInstructions: skillCapability(instructionsReason()),
          openCheckout: skillCapability(checkoutReason(false)),
          openRegisteredCheckout: skillCapability(checkoutReason(true)),
          writeLock,
          saveFile: skillCapability(fileEditReason(current, "save")),
          deleteFile: skillCapability(fileEditReason(current, "delete")),
          rereadFile:
            (projectedDetail?.kind === "inventory" && projectedDetail.reread) ||
            skillCapability("needs-detail"),
          loadPackageHistory: skillCapability(historyReason()),
          retryDetail: skillCapability(
            retryReason(current?.kind === "error" ? current.operation : null),
          ),
          confirmRelayReview: skillCapability(confirmReason(current)),
          previewSelection: skillCapability(
            selection.previewReason(current?.kind === "local" ? current : null),
          ),
          setPins: pinEdits.set,
        },
        pinEditors: [
          ...(["thread", "project", "environment"] as const).map((scope) => ({
            scope,
            open: skillCapability(pinsReason(scope)),
          })),
          ...auth.pinDrivers(read().context.requestedDriver).map((driver) => ({
            scope: "driver" as const,
            driver,
            open: skillCapability(pinsReason("driver", driver)),
          })),
        ],
        pinEdits: pinEdits.edits,
        removeConfiguredPin: pinEdits.remove,
        filePins,
        localSelectionEdits: selection.edits(current?.kind === "local" ? current : null),
        publishTo: (ref: Parameters<typeof publishReason>[1]) =>
          skillCapability(
            current?.kind === "local" ? publishReason(current.ref, ref) : "needs-detail",
          ),
        actionPermissions: {
          saveFile: !fileEditReason(current, "save"),
          deleteFile: !fileEditReason(current, "delete"),
          writeLock: writeLock.enabled,
          confirmPull: p?.kind === "pull" && !confirmReason(p),
          confirmPublish: p?.kind === "publish" && !confirmReason(p),
        },
      };
    },
  };
}
