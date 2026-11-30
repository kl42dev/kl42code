import { SERVER_OWNED_PROJECT_OVERRIDE_KEYS, type ProviderDriverKind } from "@t3tools/contracts";
import * as Struct from "effect/Struct";
import { clearProjectSettingsOverrides } from "@t3tools/shared/projectSettings";
import {
  activePromptCopyMatchesFilePath,
  unpinsAfterActivePromptDelete,
} from "../providerSkills.ts";
import { resolveSkillsPins, validateSkillsPinEdit } from "../skillsManager.ts";
import { checkoutInput, type SkillsAuthority } from "./skillsAuthority.ts";
import { failure, invalidCursor, type SkillsSources } from "./skillsSources.ts";
import type {
  SkillsDetail,
  SkillsManagerAdapter,
  SkillsResult,
  SkillsRowView,
  SkillsSourceId,
  SkillsView,
} from "./skillsManager.ts";
import type { ConnectSkillsResult } from "./connectRegistry.ts";
import { checkoutLockAction } from "./libraryCheckout.ts";
import { canCommitLibrarySelection } from "./libraryWorkflow.ts";
import { reuseUnchanged } from "./serverConfigProjection.ts";

type Detail<K> = Extract<SkillsDetail, { kind: K }>;
type Panel = {
  owners: readonly SkillsSourceId[];
  controller: AbortController;
  detail: SkillsDetail;
  row: SkillsRowView | undefined;
  consumed?: true;
  stop?: () => void;
};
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
const pinTarget = ({ project, thread }: SkillsView["launch"]) => ({
  projectId: project?.projectId,
  threadId: thread?.threadId,
});

export function createSkillsActions(
  read: () => SkillsView,
  auth: SkillsAuthority,
  sources: SkillsSources,
  changed: () => void,
  canAct: () => boolean,
  selectedDriver: () => ProviderDriverKind | undefined,
) {
  let panel: Panel | null = null;
  let active: Panel | null = null;
  let standalone: AbortController | undefined;
  let write: AbortController | undefined;
  let busy = false;
  let packageTools = read().context.packageTools === true;
  const detail = () => panel?.detail ?? null;
  function close(id?: SkillsSourceId) {
    if (id === undefined) standalone?.abort();
    const p = panel;
    if (id !== undefined && !p?.owners.includes(id)) return;
    write?.abort();
    if (!p) return;
    panel = null;
    p.controller.abort();
    p.stop?.();
    if (p !== active && (p.detail.kind === "pull" || p.detail.kind === "publish"))
      sources.store?.cancelReview(p.detail.review.reviewId);
  }
  function begin(
    owners: Panel["owners"],
    value: SkillsDetail = { kind: "loading" },
    row?: SkillsRowView,
  ) {
    close();
    return (panel = { owners, controller: new AbortController(), detail: value, row });
  }
  async function open(
    owners: Panel["owners"],
    row: SkillsRowView | undefined,
    load: (signal: AbortSignal, panel: Panel) => Promise<SkillsDetail>,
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
        p.detail = { kind: "error", reason: failure(error) };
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
  async function run<A>(
    mode: "write" | "read" | "relay",
    execute: (signal: AbortSignal, receipt: AbortSignal) => Promise<A>,
  ): Promise<SkillsResult<A>> {
    if (!canAct() || busy) return denied;
    const owner = panel;
    busy = true;
    active = mode === "relay" ? owner : null;
    const signal = (owner?.controller ?? (standalone = new AbortController())).signal;
    const receipt = mode === "write" ? (write = new AbortController()).signal : signal;
    changed();
    try {
      if (signal.aborted || !canAct()) return stale;
      return { ok: true, value: await execute(signal, receipt) };
    } catch (error) {
      return receipt.aborted && mode !== "relay" ? stale : { ok: false, error: failure(error) };
    } finally {
      write = undefined;
      busy = false;
      active = null;
      standalone = undefined;
      changed();
    }
  }
  const scopePins = (scope: Detail<"pins">["scope"]) => {
    const { launch } = read();
    const settings = auth.settings();
    const projectId = launch.project?.projectId ?? null;
    const inherited = resolveSkillsPins(
      scope === "environment" ? undefined : settings,
      scope === "driver" || scope === "thread" ? projectId : null,
      scope === "thread" ? selectedDriver() : undefined,
    );
    const stored =
      scope === "environment"
        ? (settings?.defaultActivePromptSkills ?? [])
        : scope === "project" && projectId
          ? (settings?.projectSettingsOverrides[projectId]?.defaultActivePromptSkills ?? null)
          : scope === "thread"
            ? (launch.thread?.activePromptSkills ?? null)
            : null;
    return { stored, inherited: inherited.configured, inheritedSource: inherited.source };
  };
  async function writePins(
    p: Detail<"pins">,
    names: readonly string[] | null,
    signal: AbortSignal,
    { projectId, threadId }: ReturnType<typeof pinTarget>,
    receipt: AbortSignal,
  ) {
    if (signal.aborted) throw stale;
    const baseline = scopePins(p.scope);
    const stored = p.scope === "driver" ? p.stored : baseline.stored;
    const error = validateSkillsPinEdit(stored ?? baseline.inherited, names, auth.paused());
    if (error) throw { reason: error };
    switch (p.scope) {
      case "thread":
        if (!threadId) throw denied;
        await auth.call("setActivePrompts", { threadId, skillNames: names }, receipt);
        return;
      case "environment":
        if (auth.locked()) throw { reason: "policy-locked" };
        await auth.call(
          "updateSettings",
          { patch: { defaultActivePromptSkills: names ?? [] } },
          receipt,
        );
        return;
      case "project": {
        const settings = auth.settings();
        if (!projectId || !settings) throw denied;
        if (auth.locked() && names !== null && validateSkillsPinEdit(stored ?? [], names, true))
          throw { reason: "policy-locked" };
        const entry =
          names === null
            ? clearProjectSettingsOverrides(settings, projectId, ["defaultActivePromptSkills"])
            : { ...settings.projectSettingsOverrides[projectId], defaultActivePromptSkills: names };
        await auth.call(
          "updateSettings",
          {
            patch: {
              projectSettingsOverrides: {
                [projectId]: entry && Struct.omit(entry, SERVER_OWNED_PROJECT_OVERRIDE_KEYS),
              },
            },
          },
          receipt,
        );
        return;
      }
      case "driver": {
        if (!projectId || !p.driver) throw denied;
        if (names !== null && (p.lockedByPolicy || auth.locked()))
          throw { reason: "policy-locked" };
        const result = await auth.call(
          "setProjectHarnessPins",
          { projectId, driver: p.driver, skillNames: names, expectedOverride: stored },
          receipt,
        );
        if (!signal.aborted && panel?.detail === p)
          panel.detail = { ...p, stored: result.configuredOverride };
      }
    }
  }
  function edited() {
    const value = detail();
    if (value?.kind === "pins") return value;
    const { tab } = read();
    return tab === "thread" || tab === "project" || tab === "environment"
      ? ({ kind: "pins", scope: tab, ...scopePins(tab) } as const)
      : null;
  }
  function inspect(launch: SkillsView["launch"], registered: boolean, signal: AbortSignal) {
    const payload = !signal.aborted && checkoutInput(launch, registered);
    return payload && auth.allows("inspectCheckout", payload)
      ? auth.call("inspectCheckout", payload, signal)
      : null;
  }
  async function history(first = false): Promise<SkillsResult> {
    const p = panel;
    const value = p?.detail;
    const store = sources.store;
    if (
      !p ||
      !store ||
      value?.kind !== "package" ||
      value.target.kind !== "connect" ||
      !value.target.packageId ||
      !sources.exact(value.target.source) ||
      (!first && !value.nextCursor && !value.error)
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
    return (
      sources.live(ref) ||
      (sources.exact(ref.source) && value?.kind === "package" && value.actions.includes(ref))
    );
  };
  function review(
    id: SkillsView["context"]["environmentId"],
    owners: Panel["owners"],
    name: "importRevision" | "previewExport",
    row: SkillsRowView | undefined,
    load: () => Promise<Detail<"pull" | "publish">>,
  ) {
    if (!canAct() || busy) return Promise.resolve(denied);
    const store = sources.store;
    return open(owners, row, async (signal, p) => {
      if (!(await auth.awaitDestination(name, id, signal))) throw denied;
      if (signal.aborted) throw stale;
      const before = auth.value(id).authorization;
      p.stop = auth.observe(id, ({ authorization }) => {
        if (
          panel === p &&
          (authorization?.socket !== before?.socket || !auth.allows(name, undefined, id))
        ) {
          close();
          changed();
        }
      });
      const value = await load();
      if (signal.aborted) store?.cancelReview(value.review.reviewId);
      return value;
    });
  }
  async function readDriver(
    projectId: ReturnType<typeof pinTarget>["projectId"],
    driver: NonNullable<Detail<"pins">["driver"]>,
    signal: AbortSignal,
  ): Promise<Detail<"pins">> {
    if (!projectId) throw denied;
    let afterDriver: typeof driver | undefined;
    for (;;) {
      const view = await auth.call(
        "getProjectHarnessPins",
        { projectId, ...(afterDriver ? { afterDriver } : {}) },
        signal,
      );
      if (signal.aborted) throw stale;
      const entry = view.entries.find((e) => e.driver === driver);
      if (entry || !view.nextDriver || view.nextDriver >= driver)
        return {
          kind: "pins",
          scope: "driver",
          driver,
          ...scopePins("driver"),
          stored: entry?.skillNames ?? null,
          lockedByPolicy: view.lockedByPolicy,
        };
      if (afterDriver && afterDriver >= view.nextDriver) throw stale;
      afterDriver = view.nextDriver;
    }
  }
  async function readInventory(
    row: NonNullable<ReturnType<SkillsSources["row"]>>,
    signal: AbortSignal,
  ): Promise<Detail<"inventory">> {
    const ref = row.view.ref;
    if (ref.kind !== "inventory") throw stale;
    const item = row.inventory;
    const base = {
      kind: "inventory",
      row: row.view,
      content: null,
      truncated: false,
      binding: null,
      validUtf8: null,
      observations: item?.observations ?? [],
    } as const;
    if (row.legacy && auth.allows("readActivePromptSkill", row.legacy.input)) {
      const value = await auth.call("readActivePromptSkill", row.legacy.input, signal);
      const found =
        value.found &&
        value.filePath &&
        activePromptCopyMatchesFilePath(row.legacy.copy, value.filePath);
      const binding =
        found &&
        !value.truncated &&
        !value.managed &&
        !row.legacy.copy.managed &&
        value.fileId &&
        value.revision
          ? {
              ...row.legacy.input,
              fileId: value.fileId,
              revision: value.revision,
              canEdit: value.editable,
              canDelete: value.deletable,
            }
          : null;
      return {
        ...base,
        status: found ? "found" : (value.unavailableReason ?? "missing"),
        content: found ? value.rawContent : null,
        truncated: value.truncated,
        binding,
      };
    }
    if (
      item?.kind !== "file" ||
      item.identityMode !== "canonical" ||
      item.state !== "active" ||
      !auth.allows("readSkillInventoryFile", ref)
    )
      return { ...base, status: item?.kind === "virtual" ? "virtual" : "held" };
    const { target, snapshotId, copyId } = ref;
    const value = await auth.call("readSkillInventoryFile", { target, snapshotId, copyId }, signal);
    if (value.copyId !== copyId) throw stale;
    if (value.status !== "found") return { ...base, status: value.status };
    const page = sources.snapshot().sourceProgress.inventory?.inventory;
    const binding =
      !item.protected &&
      page &&
      page.checkout !== "worktree-missing" &&
      page.checkout !== "held" &&
      page.coverage !== "partial-pending" &&
      page.coverage !== "partial-no-fs-read" &&
      value.validUtf8 &&
      !value.truncated
        ? (value.s0EditContext ?? null)
        : null;
    return {
      ...base,
      status: "found",
      content: value.content,
      truncated: value.truncated,
      binding,
      validUtf8: value.validUtf8,
    };
  }
  async function revalidatePanel(
    p: Panel,
    row: ReturnType<SkillsSources["row"]>,
  ): Promise<"current" | "stale" | "checking"> {
    const previous = p.detail;
    if (p.consumed) return "stale";
    if (
      p.owners.some((id) => id === "inventory" || id === "local") &&
      !read().launch.inventoryTarget
    )
      return "stale";
    if (
      row?.view.ref.kind === "inventory" &&
      (previous.kind === "inventory" || previous.kind === "loading")
    ) {
      const signal = p.controller.signal;
      const current = await readInventory(row, signal);
      if (signal.aborted || sources.rebound(row.view) !== row) return "checking";
      if (
        previous.kind === "inventory" &&
        (previous.status !== current.status ||
          previous.content !== current.content ||
          previous.truncated !== current.truncated ||
          reuseUnchanged(previous.binding, current.binding) !== previous.binding)
      )
        return "stale";
      p.detail = previous.kind === "inventory" ? { ...previous, row: current.row } : current;
      return "current";
    }
    switch (previous.kind) {
      case "loading":
      case "error":
      case "inventory":
        return "stale";
      case "connect": {
        if (!row) return "stale";
        const action =
          previous.action &&
          row.view.chips.find((chip) => chip.ref.source === previous.action?.source)?.ref;
        if (previous.action && (!action || !sources.exact(action.source))) return "stale";
        p.detail = { ...previous, row: row.view, action: action ?? null };
        break;
      }
      case "local":
        if (row?.view.ref.kind !== "local") return "stale";
        p.detail = { ...previous, ref: row.view.ref };
        break;
      case "package":
        if (previous.target.kind === "connect")
          return sources.exact(previous.target.source) ? "current" : "stale";
        if (row?.view.ref.kind === "local")
          p.detail = { ...previous, target: { kind: "local", ref: row.view.ref } };
        break;
      case "pull":
        return sources.exact(previous.review.ref.source) ? "current" : "stale";
      case "publish":
        return sources.exact(previous.review.destination) ? "current" : "stale";
    }
    return "current";
  }
  const methods = {
    openDetail(ref, source) {
      if (!read().visible) return;
      const row = sources.row(ref);
      if (!row) return;
      if (ref.kind === "connect") {
        const picked = row.view.chips.find(
          (c) => c.ref.source === source || (!source && row.view.chips.length === 1),
        );
        const owners = row.package
          ? [row.package.source.scope]
          : row.view.chips.map((c) => c.ref.source.scope);
        begin(owners, { kind: "connect", row: row.view, action: picked?.ref ?? null }, row.view);
        changed();
      } else if (ref.kind === "local")
        void open(["local"], row.view, async (signal) => {
          const { launch } = read();
          const revision = await auth.call("readRevision", revisionInput(ref), signal);
          if (
            signal.aborted ||
            revision.summary.revisionId !== ref.revisionId ||
            revision.summary.packageId !== ref.packageId
          )
            throw stale;
          const projectId = launch.project?.projectId;
          const selection =
            projectId && auth.allows("getSelection")
              ? await auth.call("getSelection", { projectId }, signal)
              : null;
          const checkout = await Promise.resolve(inspect(launch, false, signal)).catch(() => null);
          return { kind: "local", ref, revision, selection, checkout };
        });
      else
        void open(["inventory"], row.view, (signal) =>
          readInventory(row, signal).catch((error: unknown) => {
            if (!signal.aborted && invalidCursor(failure(error))) sources.retry("inventory");
            throw error;
          }),
        );
    },
    openPackageTools(ref, scope) {
      if (!read().visible) return;
      const row = ref && sources.row(ref);
      if (ref && !row) return;
      const chip = row?.view.chips.find(
        (c) => c.ref.source === scope || (!scope && row.view.chips.length === 1),
      );
      const remote =
        chip?.ref ??
        row?.package ??
        (scope && !row ? { source: scope, packageId: null } : undefined);
      if (
        remote ? !sources.exact(remote.source) : ref?.kind === "connect" || !auth.packageAvailable()
      )
        return;
      packageTools = true;
      begin(
        [remote?.source.scope ?? "local"],
        {
          kind: "package",
          target: remote
            ? { kind: "connect", source: remote.source, packageId: remote.packageId }
            : { kind: "local", ref: ref?.kind === "local" ? ref : null },
          revisions: [],
          actions: [],
          nextCursor: null,
          error: null,
        },
        row?.view,
      );
      changed();
      if (remote?.packageId) void history(true);
    },
    closePackageTools() {
      packageTools = false;
      close();
      changed();
    },
    closeDetail() {
      close();
      changed();
    },
    loadPackageHistory: () => history(),
    openPins(scope, driver) {
      const { launch, visible } = read();
      const projectId = launch.project?.projectId;
      if (
        !visible ||
        !launch.inventoryTarget ||
        (scope === "thread" && !launch.thread) ||
        (scope === "project" && !launch.project)
      )
        return Promise.resolve(denied);
      if (scope !== "driver") {
        begin(["inventory"], { kind: "pins", scope, ...scopePins(scope) });
        changed();
        return Promise.resolve(done);
      }
      if (!projectId || !driver) return Promise.resolve(denied);
      return open(["inventory"], undefined, (signal) => readDriver(projectId, driver, signal));
    },
    openInstructions() {
      const thread = read().launch.thread;
      if (!thread || !auth.allows("readThreadInstructions")) return Promise.resolve(denied);
      return open(["inventory"], undefined, async (s) => ({
        kind: "instructions",
        value: await auth.call("readThreadInstructions", { threadId: thread.threadId }, s),
      }));
    },
    openCheckout(registered = false) {
      const { launch, visible } = read();
      if (!visible || !launch.project || (registered && !packageTools))
        return Promise.resolve(denied);
      const path = registered
        ? launch.project.workspaceRoot
        : (launch.cwd ?? launch.project.workspaceRoot);
      return open(["local"], undefined, async (s) => ({
        kind: "checkout",
        registered,
        path,
        pin: await inspect(launch, registered, s),
      }));
    },
    setPins(names) {
      const p = detail();
      const target = pinTarget(read().launch);
      return p?.kind === "pins"
        ? run("write", (s, receipt) => writePins(p, names, s, target, receipt))
        : Promise.resolve(denied);
    },
    async createSkill(input, pinOnCreate = false) {
      const { launch, tab, context } = read();
      if (!canAct()) return denied;
      const cwd = tab === "environment" ? null : launch.cwd;
      const provider = auth.creatableInstances(cwd).find((p) => p.instanceId === input.instanceId);
      if (!provider?.roots[input.scope]) return denied;
      const p = edited();
      const target = pinTarget(launch);
      const result = await run("write", async (s, receipt) => {
        const created = await auth.call("createActivePromptSkill", { ...input, cwd }, receipt);
        const value = { name: created.name, discovered: created.discovered, pinned: false };
        if (!pinOnCreate || !created.discovered || !p || (p.driver && p.driver !== provider.driver))
          return value;
        if (read().context !== context || s.aborted) return { ...value, pinError: "stale" };
        const before = p.stored ?? scopePins(p.scope).inherited;
        if (auth.paused() || before.includes(created.name)) return value;
        try {
          await writePins(p, [...before, created.name], s, target, receipt);
          return { ...value, pinned: true };
        } catch (error) {
          return { ...value, pinError: failure(error) };
        }
      });
      if (result.ok && canAct() && read().context === context) sources.retry("inventory");
      return result;
    },
    async saveFile(content) {
      const p = panel;
      const value = p?.detail;
      if (!p || value?.kind !== "inventory" || !value.binding?.canEdit) return denied;
      const binding = value.binding;
      const { instanceId, cwd, skillName, fileId, revision } = binding;
      return run("write", async (_, receipt) => {
        try {
          const saved = await auth.call(
            "writeActivePromptSkill",
            {
              instanceId,
              cwd,
              skillName,
              expectedFileId: fileId,
              expectedRevision: revision,
              content,
            },
            receipt,
          );
          if (panel === p) {
            const { saveError: _previousConflict, ...base } = value;
            p.detail = { ...base, content, binding: { ...binding, revision: saved.revision } };
          }
        } catch (error) {
          if (panel === p && failure(error) === "conflict")
            p.detail = { ...value, saveError: "conflict" };
          throw error;
        }
      });
    },
    async deleteFile(driver) {
      const value = detail();
      if (!canAct() || value?.kind !== "inventory" || !value.binding?.canDelete) return denied;
      const {
        instanceId,
        cwd,
        skillName,
        fileId: expectedFileId,
        revision: expectedRevision,
      } = value.binding;
      const editedPins = edited();
      const { context, launch } = read();
      const target = pinTarget(launch);
      const hasCatalog =
        auth.value().authorization?.config.environment.capabilities.activePromptsCatalog === true;
      const result = await run("write", async (s, receipt) => {
        const removed = await auth.call(
          "deleteActivePromptSkill",
          { instanceId, cwd, skillName, expectedFileId, expectedRevision },
          receipt,
        );
        if (removed.deleted && unpinsAfterActivePromptDelete(hasCatalog, removed)) {
          if (s.aborted || read().context !== context) return { ...removed, pinError: "stale" };
          try {
            const pins = driver ? await readDriver(target.projectId, driver, s) : editedPins;
            if (pins?.stored?.includes(skillName))
              await writePins(
                pins,
                pins.stored.filter((name) => name !== skillName),
                s,
                target,
                receipt,
              );
          } catch (error) {
            return { ...removed, pinError: failure(error) };
          }
        }
        return removed;
      });
      if (canAct() && panel?.detail === value && result.ok && result.value.deleted) {
        close("inventory");
        sources.retry("inventory");
      }
      return result;
    },
    previewSelection(entries) {
      const p = panel;
      const value = p?.detail;
      if (!p || value?.kind !== "local" || !value.selection) return Promise.resolve(denied);
      const projectId = value.selection.projectId;
      return run("read", async (s) => {
        const submitted = structuredClone(entries);
        const preview = await auth.call("previewSelection", { projectId, entries: submitted }, s);
        if (
          s.aborted ||
          p.detail !== value ||
          preview.projectId !== projectId ||
          preview.baseGeneration !== value.selection?.generation
        )
          throw stale;
        p.detail = { ...value, review: { entries: submitted, preview } };
      });
    },
    discardSelectionReview() {
      const p = panel;
      if (!read().visible || p?.detail.kind !== "local" || !p.detail.review) return;
      const { review: _review, ...detail } = p.detail;
      p.detail = detail;
      changed();
    },
    commitSelection() {
      const p = panel;
      const value = p?.detail;
      if (
        !p ||
        value?.kind !== "local" ||
        !value.review ||
        !canCommitLibrarySelection(value.review.preview)
      )
        return Promise.resolve(denied);
      const { review, ...previous } = value;
      return run("write", async (s, receipt) => {
        p.detail = previous;
        const selection = await auth.call(
          "commitSelection",
          {
            projectId: review.preview.projectId,
            entries: review.entries,
            expectedGeneration: review.preview.baseGeneration,
          },
          receipt,
        );
        if (!s.aborted) p.detail = { ...previous, selection };
      });
    },
    writeLock() {
      const p = panel;
      const value = p?.detail;
      const projectId = read().launch.project?.projectId;
      if (
        !p ||
        !projectId ||
        value?.kind !== "checkout" ||
        !packageTools ||
        !value.registered ||
        !checkoutLockAction(value.pin) ||
        value.pin?.lockGeneration == null ||
        !value.pin.selectionDigest
      )
        return Promise.resolve(denied);
      const { lockGeneration, selectionDigest } = value.pin;
      return run("write", async (s, receipt) => {
        const pin = await auth.call(
          "writeCheckoutLock",
          {
            projectId,
            expectedGeneration: lockGeneration,
            expectedSelectionDigest: selectionDigest,
          },
          receipt,
        );
        if (!s.aborted) p.detail = { ...value, pin };
      });
    },
    previewPull(ref, destination) {
      const store = sources.store;
      return store && live(ref)
        ? review(
            destination,
            [ref.source.scope],
            "importRevision",
            sources.actionRow(ref)?.view,
            async () => ({
              kind: "pull",
              destination,
              review: unwrap(await store.previewPull(ref)),
            }),
          )
        : Promise.resolve(denied);
    },
    previewPublish(ref, destination) {
      const store = sources.store;
      const row = sources.row(ref);
      return store && row && sources.exact(destination)
        ? review(
            ref.environmentId,
            ["local", destination.scope],
            "previewExport",
            row.view,
            async () => ({
              kind: "publish",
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
      if (!store || (p?.kind !== "pull" && p?.kind !== "publish") || !confirmable(p))
        return Promise.resolve(denied);
      const context = read().context;
      return run("relay", async () => {
        unwrap(
          p.kind === "pull"
            ? await store.confirmPull(p.review, p.destination)
            : await store.confirmPublish(p.review),
        );
        if (owner && owner === panel) {
          if (canAct()) close();
          else owner.consumed = true;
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
      const role = sources.exact(ref.source)?.role;
      return live(ref) && (role === "owner" || role === "admin")
        ? run("relay", async () => unwrap(await sources.store!.removeRevision(ref)))
        : Promise.resolve(denied);
    },
    canUsePackageTools(name, input, destination) {
      const p = detail();
      return (
        canAct() &&
        packageTools &&
        (p?.kind !== "package" || p.target.kind === "local") &&
        auth.canUsePackageTools(name, input, destination)
      );
    },
  } satisfies Pick<
    SkillsManagerAdapter,
    | "openDetail"
    | "openPackageTools"
    | "closePackageTools"
    | "closeDetail"
    | "loadPackageHistory"
    | "openPins"
    | "openInstructions"
    | "openCheckout"
    | "setPins"
    | "createSkill"
    | "saveFile"
    | "deleteFile"
    | "previewSelection"
    | "discardSelectionReview"
    | "commitSelection"
    | "writeLock"
    | "previewPull"
    | "previewPublish"
    | "confirmRelayReview"
    | "removeRevision"
    | "canUsePackageTools"
  >;
  function confirmable(p: Detail<"pull" | "publish">) {
    return p.kind === "pull"
      ? Boolean(
          sources.exact(p.review.ref.source) &&
          auth.allows("importRevision", undefined, p.destination),
        )
      : !p.review.tooLarge &&
          Boolean(
            sources.exact(p.review.destination) &&
            auth.allows("exportRevision", undefined, p.review.environmentId),
          );
  }
  return {
    methods,
    close,
    get panelKey(): object | null {
      return panel;
    },
    owns(id?: SkillsSourceId) {
      return panel !== null && (id === undefined || panel.owners.includes(id));
    },
    pause(rendered: SkillsDetail | null) {
      standalone?.abort();
      // The write receipt outlives the read and follow-up work tied to this view.
      write = undefined;
      const p = panel;
      if (!p) return;
      p.stop?.();
      delete p.stop;
      p.controller.abort();
      p.controller = new AbortController();
      if (rendered) p.detail = rendered;
    },
    revalidate() {
      if (!panel || busy || !sources.settled(panel.owners)) return;
      const scope = panel.detail.kind === "connect" ? panel.detail.action?.source.scope : undefined;
      const row = panel.row && sources.rebound(panel.row, scope);
      return panel.row && !row ? ("missing" as const) : revalidatePanel(panel, row);
    },
    reset(tools: boolean) {
      close();
      packageTools = tools;
    },
    portable(id: SkillsView["context"]["environmentId"]) {
      const kind = active?.detail.kind ?? detail()?.kind;
      return auth.allows(kind === "pull" ? "importRevision" : "exportRevision", undefined, id);
    },
    snapshot() {
      const p = canAct() ? detail() : null;
      const pins = p?.kind === "pins" ? scopePins(p.scope) : null;
      return {
        detail:
          p?.kind === "pins" && pins
            ? { ...p, ...pins, stored: p.scope === "driver" ? p.stored : pins.stored }
            : detail(),
        busy: busy || p?.kind === "loading",
        packageTools,
        actionPermissions: {
          saveFile:
            p?.kind === "inventory" &&
            p.binding?.canEdit === true &&
            auth.allows("writeActivePromptSkill"),
          deleteFile:
            p?.kind === "inventory" &&
            p.binding?.canDelete === true &&
            auth.allows("deleteActivePromptSkill"),
          writeLock:
            p?.kind === "checkout" &&
            p.registered &&
            Boolean(checkoutLockAction(p.pin)) &&
            auth.allows("writeCheckoutLock"),
          confirmPull: !busy && p?.kind === "pull" && confirmable(p),
          confirmPublish: !busy && p?.kind === "publish" && confirmable(p),
        },
      };
    },
  };
}
