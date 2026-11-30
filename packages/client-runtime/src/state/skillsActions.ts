import {
  activePromptSkillCreationRoots,
  resolveProjectProviderInstanceEnabled,
  SERVER_OWNED_PROJECT_OVERRIDE_KEYS,
} from "@t3tools/contracts";
import * as Struct from "effect/Struct";
import { clearProjectSettingsOverrides } from "@t3tools/shared/projectSettings";
import {
  activePromptCopyMatchesFilePath,
  unpinsAfterActivePromptDelete,
} from "../providerSkills.ts";
import { validateSkillsPinEdit } from "../skillsManager.ts";
import { checkoutInput, type SkillsAuthority } from "./skillsAuthority.ts";
import { failure, invalidCursor, type SkillsSources } from "./skillsSources.ts";
import type {
  SkillsDetail,
  SkillsManagerAdapter,
  SkillsResult,
  SkillsSourceId,
  SkillsView,
} from "./skillsManager.ts";
import type { ConnectSkillsResult } from "./connectRegistry.ts";
import { checkoutLockAction } from "./libraryCheckout.ts";
import { canCommitLibrarySelection } from "./libraryWorkflow.ts";

type Detail<K> = Extract<SkillsDetail, { kind: K }>;
type Panel = {
  owners: readonly SkillsSourceId[];
  controller: AbortController;
  detail: SkillsDetail;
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
) {
  let panel: Panel | null = null;
  let active: Panel | null = null;
  let standalone: AbortController | undefined;
  let busy = false;
  let packageTools = read().context.packageTools === true;
  const detail = () => panel?.detail ?? null;
  function close(id?: SkillsSourceId) {
    if (id === undefined) standalone?.abort();
    const p = panel;
    if (!p || (id !== undefined && !p.owners.includes(id))) return;
    panel = null;
    p.controller.abort();
    p.stop?.();
    if (p !== active && (p.detail.kind === "pull" || p.detail.kind === "publish"))
      sources.store?.cancelReview(p.detail.review.reviewId);
  }
  function begin(owners: Panel["owners"], value: SkillsDetail = { kind: "loading" }) {
    close();
    return (panel = { owners, controller: new AbortController(), detail: value });
  }
  async function open(
    owners: Panel["owners"],
    load: (signal: AbortSignal, panel: Panel) => Promise<SkillsDetail>,
  ): Promise<SkillsResult> {
    const p = begin(owners);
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
    execute: (signal: AbortSignal) => Promise<A>,
    detached = false,
  ): Promise<SkillsResult<A>> {
    if (!read().visible || busy) return denied;
    const owner = panel;
    busy = true;
    active = detached ? owner : null;
    const signal = detached
      ? new AbortController().signal
      : (owner?.controller ?? (standalone = new AbortController())).signal;
    changed();
    try {
      return { ok: true, value: await execute(signal) };
    } catch (error) {
      return signal.aborted ? stale : { ok: false, error: failure(error) };
    } finally {
      busy = false;
      active = null;
      standalone = undefined;
      changed();
    }
  }
  const scopePins = (scope: Detail<"pins">["scope"]) => {
    const { launch } = read();
    const settings = auth.settings();
    const project = launch.project
      ? settings?.projectSettingsOverrides[launch.project.projectId]
      : undefined;
    const defaults = settings?.defaultActivePromptSkills ?? [];
    if (scope === "environment") return { stored: defaults, inherited: defaults };
    if (scope === "project")
      return { stored: project?.defaultActivePromptSkills ?? null, inherited: defaults };
    return {
      stored: scope === "thread" ? (launch.thread?.activePromptSkills ?? null) : null,
      inherited: project?.defaultActivePromptSkills ?? defaults,
    };
  };
  async function writePins(
    p: Detail<"pins">,
    names: readonly string[] | null,
    signal: AbortSignal,
    { projectId, threadId }: ReturnType<typeof pinTarget>,
  ) {
    if (signal.aborted) throw stale;
    const baseline = scopePins(p.scope);
    const stored = p.scope === "driver" ? p.stored : baseline.stored;
    const error = validateSkillsPinEdit(stored ?? baseline.inherited, names, auth.paused());
    if (error) throw { reason: error };
    switch (p.scope) {
      case "thread":
        if (!threadId) throw denied;
        await auth.call("setActivePrompts", { threadId, skillNames: names }, signal);
        return;
      case "environment":
        if (auth.locked()) throw { reason: "policy-locked" };
        await auth.call(
          "updateSettings",
          { patch: { defaultActivePromptSkills: names ?? [] } },
          signal,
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
          signal,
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
          signal,
        );
        if (panel?.detail === p) panel.detail = { ...p, stored: result.configuredOverride };
      }
    }
  }
  function edited() {
    const value = detail();
    if (value?.kind === "pins") return value;
    const { tab } = read();
    return tab === "thread" || tab === "project" || tab === "environment"
      ? ({ kind: "pins", scope: tab, stored: scopePins(tab).stored } as const)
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
    return run(async (signal) => {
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
    load: () => Promise<Detail<"pull" | "publish">>,
  ) {
    if (!read().visible) return Promise.resolve(denied);
    return open(owners, async (signal, p) => {
      if (!(await auth.awaitDestination(name, id, signal))) throw denied;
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
      if (signal.aborted) sources.store?.cancelReview(value.review.reviewId);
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
      const entry = view.entries.find((e) => e.driver === driver);
      if (entry || !view.nextDriver || view.nextDriver >= driver)
        return {
          kind: "pins",
          scope: "driver",
          driver,
          stored: entry?.skillNames ?? null,
          lockedByPolicy: view.lockedByPolicy,
        };
      if (afterDriver && afterDriver >= view.nextDriver) throw stale;
      afterDriver = view.nextDriver;
    }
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
        begin(owners, { kind: "connect", row: row.view, action: picked?.ref ?? null });
        changed();
      } else if (ref.kind === "local")
        void open(["local"], async (signal) => {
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
        void open(["inventory"], async (signal) => {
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
          try {
            const value = await auth.call(
              "readSkillInventoryFile",
              { target, snapshotId, copyId },
              signal,
            );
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
          } catch (error) {
            if (!signal.aborted && invalidCursor(failure(error))) sources.retry("inventory");
            throw error;
          }
        });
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
      begin([remote?.source.scope ?? "local"], {
        kind: "package",
        target: remote
          ? { kind: "connect", source: remote.source, packageId: remote.packageId }
          : { kind: "local", ref: ref?.kind === "local" ? ref : null },
        revisions: [],
        actions: [],
        nextCursor: null,
        error: null,
      });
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
        begin(["inventory"], { kind: "pins", scope, stored: scopePins(scope).stored });
        changed();
        return Promise.resolve(done);
      }
      if (!projectId || !driver) return Promise.resolve(denied);
      return open(["inventory"], (signal) => readDriver(projectId, driver, signal));
    },
    openInstructions() {
      const thread = read().launch.thread;
      if (!thread || !auth.allows("readThreadInstructions")) return Promise.resolve(denied);
      return open(["inventory"], async (s) => ({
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
      return open(["local"], async (s) => ({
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
        ? run((s) => writePins(p, names, s, target))
        : Promise.resolve(denied);
    },
    async createSkill(input, pinOnCreate = false) {
      const { launch, tab, context } = read();
      if (!read().visible) return denied;
      const provider = auth
        .value()
        .config?.providers.find((p) => p.instanceId === input.instanceId);
      const settings = auth.settings();
      const cwd = tab === "environment" ? null : launch.cwd;
      if (
        !settings ||
        !provider?.enabled ||
        !activePromptSkillCreationRoots(provider.driver) ||
        !resolveProjectProviderInstanceEnabled(
          settings,
          launch.project?.projectId ?? null,
          input.instanceId,
        ) ||
        (input.scope === "project" && !cwd)
      )
        return denied;
      const p = edited();
      const target = pinTarget(launch);
      const result = await run(async (s) => {
        const created = await auth.call("createActivePromptSkill", { ...input, cwd }, s);
        const value = { name: created.name, discovered: created.discovered, pinned: false };
        if (!pinOnCreate || !created.discovered || !p || (p.driver && p.driver !== provider.driver))
          return value;
        if (read().context !== context || s.aborted) return { ...value, pinError: "stale" };
        const before = p.stored ?? scopePins(p.scope).inherited;
        if (auth.paused() || before.includes(created.name)) return value;
        try {
          await writePins(p, [...before, created.name], s, target);
          return { ...value, pinned: true };
        } catch (error) {
          return { ...value, pinError: failure(error) };
        }
      });
      if (result.ok && read().visible && read().context === context) sources.retry("inventory");
      return result;
    },
    async saveFile(content) {
      const value = detail();
      if (value?.kind !== "inventory" || !value.binding?.canEdit) return denied;
      const {
        instanceId,
        cwd,
        skillName,
        fileId: expectedFileId,
        revision: expectedRevision,
      } = value.binding;
      const result = await run(async (s) => {
        await auth.call(
          "writeActivePromptSkill",
          { instanceId, cwd, skillName, expectedFileId, expectedRevision, content },
          s,
        );
      });
      if (panel?.detail === value && (result.ok || result.error === "conflict"))
        sources.retry("inventory");
      return result;
    },
    async deleteFile(driver) {
      const value = detail();
      if (value?.kind !== "inventory" || !value.binding?.canDelete) return denied;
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
      const result = await run(async (s) => {
        const removed = await auth.call(
          "deleteActivePromptSkill",
          { instanceId, cwd, skillName, expectedFileId, expectedRevision },
          s,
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
              );
          } catch (error) {
            return { ...removed, pinError: failure(error) };
          }
        }
        return removed;
      });
      if (panel?.detail === value && (result.ok || result.error === "conflict"))
        sources.retry("inventory");
      return result;
    },
    previewSelection(entries) {
      const p = panel;
      const value = p?.detail;
      if (!p || value?.kind !== "local" || !value.selection) return Promise.resolve(denied);
      const projectId = value.selection.projectId;
      return run(async (s) => {
        const submitted = structuredClone(entries);
        const preview = await auth.call("previewSelection", { projectId, entries: submitted }, s);
        if (
          s.aborted ||
          preview.projectId !== projectId ||
          preview.baseGeneration !== value.selection?.generation
        )
          throw stale;
        p.detail = { ...value, review: { entries: submitted, preview } };
      });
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
      return run(async (s) => {
        p.detail = previous;
        const selection = await auth.call(
          "commitSelection",
          {
            projectId: review.preview.projectId,
            entries: review.entries,
            expectedGeneration: review.preview.baseGeneration,
          },
          s,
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
      return run(async (s) => {
        p.detail = {
          ...value,
          pin: await auth.call(
            "writeCheckoutLock",
            {
              projectId,
              expectedGeneration: lockGeneration,
              expectedSelectionDigest: selectionDigest,
            },
            s,
          ),
        };
      });
    },
    previewPull(ref, destination) {
      const store = sources.store;
      return store && live(ref)
        ? review(destination, [ref.source.scope], "importRevision", async () => ({
            kind: "pull",
            destination,
            review: unwrap(await store.previewPull(ref)),
          }))
        : Promise.resolve(denied);
    },
    previewPublish(ref, destination) {
      const store = sources.store;
      return store && sources.row(ref) && sources.exact(destination)
        ? review(ref.environmentId, ["local", destination.scope], "previewExport", async () => ({
            kind: "publish",
            review: unwrap(
              await store.previewPublish(
                destination,
                ref.environmentId,
                ref.packageId,
                ref.revisionId,
              ),
            ),
          }))
        : Promise.resolve(denied);
    },
    confirmRelayReview() {
      const owner = panel;
      const p = detail();
      const store = sources.store;
      if (!store || (p?.kind !== "pull" && p?.kind !== "publish") || !confirmable(p))
        return Promise.resolve(denied);
      const context = read().context;
      return run(async () => {
        unwrap(
          p.kind === "pull"
            ? await store.confirmPull(p.review, p.destination)
            : await store.confirmPublish(p.review),
        );
        if (owner === panel) close();
        if (
          p.kind === "pull" &&
          read().visible &&
          context === read().context &&
          context.environmentId === p.destination
        )
          sources.retry("local");
      }, true);
    },
    removeRevision(ref) {
      const role = sources.exact(ref.source)?.role;
      return live(ref) && (role === "owner" || role === "admin")
        ? run(async () => unwrap(await sources.store!.removeRevision(ref)), true)
        : Promise.resolve(denied);
    },
    canUsePackageTools(name, input, destination) {
      const p = detail();
      return (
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
    reset(tools: boolean) {
      close();
      packageTools = tools;
    },
    portable(id: SkillsView["context"]["environmentId"]) {
      return auth.allows(
        detail()?.kind === "pull" || active?.detail.kind === "pull"
          ? "importRevision"
          : "exportRevision",
        undefined,
        id,
      );
    },
    snapshot() {
      const p = detail();
      return {
        detail:
          p?.kind === "pins" && p.scope !== "driver"
            ? { ...p, stored: scopePins(p.scope).stored }
            : p,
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
