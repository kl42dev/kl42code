import {
  activePromptLexicalCopyId,
  activePromptManagedSkillKind,
  activePromptSkillKey,
  type ActivePromptReadSkillInput,
  type ActivePromptReadSkillResult,
  type ProviderDriverKind,
} from "@t3tools/contracts";
import { isAbsolutePath, isNetworkPath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import {
  activePromptCopyMatchesFilePath,
  unpinsAfterActivePromptDelete,
} from "../providerSkills.ts";
import { transitionSkillsPanel, type ActionPanel, type Detail } from "./skillsActionPanel.ts";
import type { SkillsPanelOpen } from "./skillsActions.ts";
import type { SkillsActionRun } from "./skillsActionRuns.ts";
import type { Authorization, SkillsAuthority } from "./skillsAuthority.ts";
import { invalidCursor, type SkillsSources } from "./skillsSources.ts";
import {
  inventoryCopyIdentity,
  isSkillName,
  makeRow,
  type SkillsDeliveryRow,
} from "./skillsSourceRows.ts";
import type { SkillsRowRef, SkillsView } from "./skillsManager.ts";
import { configuredPins, pinTarget, type createSkillsPinEdits } from "./skillsPinEdits.ts";
import {
  skillCapability,
  failure,
  type SkillsFileReceipt,
  type SkillsFileOpenOffer,
  type SkillsFileOpenOfferId,
  type SkillsFileOpenTarget,
  type SkillsFileViewer,
  type SkillsCreatedCopy,
  type SkillsCreatedCopyRef,
  type SkillsManagerParityAdapter,
  type SkillsTargetId,
  type SkillsUnavailable,
} from "./skillsManagerTypes.ts";

const denied = { ok: false, error: "denied" } as const;
const stale = { ok: false, error: "stale" } as const;
const changedTarget = { ok: false, error: "target-changed" } as const;
const samePin = (a: string, b: string) => activePromptSkillKey(a) === activePromptSkillKey(b);
type DeletedPin = Extract<SkillsFileReceipt, { kind: "deleted" | "not-deleted" }>["pin"];
type CreatedPin = Extract<SkillsFileReceipt, { kind: "created" }>["pin"];
type ReceiptTarget = Pick<SkillsFileReceipt, "target" | "targetLabel" | "name">;
const fileCommands = {
  create: "createActivePromptSkill",
  save: "writeActivePromptSkill",
  delete: "deleteActivePromptSkill",
} as const;

type InventoryRef = Extract<SkillsRowRef, { kind: "inventory" }>;
type FileViewerTarget = {
  [Kind in SkillsFileOpenTarget["kind"]]: Omit<
    Extract<SkillsFileOpenTarget, { kind: Kind }>,
    "path"
  >;
}[SkillsFileOpenTarget["kind"]];
type FileRead = {
  readonly kind: "legacy" | "created";
  readonly input: ActivePromptReadSkillInput;
  readonly ref: InventoryRef;
  readonly socket: Authorization["socket"];
  readonly route: Authorization["route"];
  readonly signal: AbortSignal;
  readonly target: SkillsTargetId;
  readonly viewer: SkillsFileViewer;
};
export type SkillsFileOpenEvidence = FileRead & {
  readonly path: string;
  readonly fileId: string | undefined;
};

let nextFileOpenOfferId = 0;
const viewerAbsolutePath = (path: string) =>
  isAbsolutePath(path) && !/^[a-z]:$/i.test(path) && !path.includes("\0");

export function createSkillsFileActions({
  read,
  auth,
  sources,
  panel,
  pins,
  open,
  close,
  run,
  blocked,
  openingReason,
  canAct,
  targetId,
  publishReceipt,
}: {
  read: () => SkillsView;
  auth: SkillsAuthority;
  sources: SkillsSources;
  panel: () => ActionPanel | null;
  pins: ReturnType<typeof createSkillsPinEdits>;
  open: SkillsPanelOpen;
  close: () => void;
  run: SkillsActionRun;
  blocked: () => SkillsUnavailable | null;
  openingReason: () => SkillsUnavailable | null;
  canAct: () => boolean;
  targetId: () => SkillsTargetId;
  publishReceipt: (receipt: SkillsFileReceipt) => void;
}) {
  const issuedCreatedCopies = new WeakSet<SkillsCreatedCopyRef>();
  const offers = new WeakMap<SkillsFileOpenEvidence, SkillsFileOpenOffer>();

  function viewerTarget(ref: InventoryRef, cwd: string | null): FileViewerTarget | null {
    const { visible, context, launch, tab } = read();
    const mode = context.fileViewer ?? "none";
    const { environmentId } = context;
    if (
      !visible ||
      mode === "none" ||
      tab === "environment" ||
      context.isScratch ||
      !cwd ||
      cwd !== launch.cwd ||
      !viewerAbsolutePath(cwd) ||
      ref.environmentId !== environmentId
    )
      return null;
    if (
      launch.kind === "thread" &&
      launch.thread &&
      ref.target.kind === "thread" &&
      launch.thread.threadId === ref.target.threadId &&
      context.savedThreadId === ref.target.threadId
    )
      return { kind: "thread", environmentId, threadId: ref.target.threadId };
    if (
      mode === "thread-and-draft" &&
      context.savedThreadId === null &&
      launch.kind === "project" &&
      launch.checkout === "registered" &&
      ref.target.kind === "project" &&
      launch.project?.projectId === ref.target.projectId &&
      context.draftProjectId === ref.target.projectId
    )
      return { kind: "draft", environmentId, projectId: ref.target.projectId, cwd };
    return null;
  }

  function beginFileRead(
    kind: FileRead["kind"],
    input: ActivePromptReadSkillInput,
    ref: InventoryRef,
    signal: AbortSignal,
  ): FileRead | null {
    if (!viewerTarget(ref, input.cwd)) return null;
    const authority = auth.fileReadAuthority(kind, input);
    return (
      authority && {
        kind,
        input,
        ref,
        signal,
        target: targetId(),
        viewer: read().context.fileViewer ?? "none",
        socket: authority.socket,
        route: authority.route,
      }
    );
  }

  function checkedFile(read: FileRead | null, value: ActivePromptReadSkillResult) {
    const path = value.filePath;
    if (
      !read ||
      read.signal.aborted ||
      !value.found ||
      value.truncated ||
      value.rawContent === null ||
      activePromptManagedSkillKind(value) ||
      !samePin(value.name, read.input.skillName) ||
      !path ||
      !viewerAbsolutePath(path) ||
      (isNetworkPath(path) && workspaceRelativeFilePath(path, read.input.cwd) === null)
    )
      return {};
    return {
      fileOpenEvidence: { ...read, path, fileId: value.fileId } satisfies SkillsFileOpenEvidence,
    };
  }

  function checkedOpen(value: Detail<"inventory">) {
    const owner = panel();
    const evidence = value.fileOpenEvidence;
    if (
      !owner ||
      owner.detail !== value ||
      owner.state.kind !== "current" ||
      !evidence ||
      evidence.signal.aborted ||
      evidence.signal !== owner.controller.signal ||
      value.status !== "found" ||
      value.truncated ||
      value.row.ref !== evidence.ref ||
      evidence.viewer !== read().context.fileViewer ||
      evidence.target !== targetId() ||
      (evidence.kind === "legacy" && sources.row(evidence.ref)?.legacy?.input !== evidence.input)
    )
      return null;
    const authority = auth.fileReadAuthority(evidence.kind, evidence.input);
    if (authority?.socket !== evidence.socket || authority.route !== evidence.route) return null;
    const viewer = viewerTarget(evidence.ref, evidence.input.cwd);
    if (!viewer) return null;
    const target: SkillsFileOpenTarget = { ...viewer, path: evidence.path };
    const capability = skillCapability(blocked() ?? (auth.allowsFileViewer() ? null : "denied"));
    return { evidence, target, capability };
  }

  function fileOffer(value: Detail<"inventory">): SkillsFileOpenOffer | null {
    const checked = checkedOpen(value);
    if (!checked) return null;
    const { evidence, target, capability } = checked;
    const existing = offers.get(evidence);
    if (existing?.capability === capability) return existing;
    const offer = {
      id: existing?.id ?? (String(++nextFileOpenOfferId) as SkillsFileOpenOfferId),
      viewer: target.kind,
      capability,
    };
    offers.set(evidence, offer);
    return offer;
  }

  function receiptTarget(name: string, personal = false): ReceiptTarget {
    const { launch, tab } = read();
    const project = personal || tab === "environment" ? null : launch.project;
    return {
      target: targetId(),
      name,
      targetLabel: [auth.environmentLabel(), project?.title, project && launch.cwd]
        .filter(Boolean)
        .join(" · "),
    };
  }
  async function write<A>(
    operation: "create" | "save" | "delete",
    target: ReceiptTarget,
    execute: (signal: AbortSignal, receipt: AbortSignal) => Promise<A>,
  ) {
    let started = false;
    const result = await run(
      "write",
      (signal, receipt) => {
        started = true;
        return execute(signal, receipt);
      },
      () =>
        (operation === "create" ? read().visible : canAct()) &&
        auth.allows(fileCommands[operation]),
      operation === "create" ? "create" : undefined,
    );
    if (started && !result.ok && (operation === "create" || result.error !== "conflict"))
      publishReceipt({ kind: "failed", operation, reason: result.error, ...target });
    return result;
  }
  const pinAfterCreate = (driver: ProviderDriverKind) => {
    const scope = pins.current();
    if (!scope) return skillCapability("needs-pin-scope");
    if (scope.driver && scope.driver !== driver) return skillCapability("driver-mismatch");
    return pins.edits(scope, panel()?.detail.kind === "pins" ? blocked() : null).add;
  };
  const createdCopyReadReason = (ref: SkillsCreatedCopyRef): SkillsUnavailable | null =>
    openingReason() ??
    (ref.target !== targetId() ? "stale" : auth.allowsCreatedCopyRead(ref.input) ? null : "denied");

  async function readCreatedInventory(
    createdCopyRef: SkillsCreatedCopyRef,
    signal: AbortSignal,
  ): Promise<Detail<"inventory">> {
    const { input, filePath, scope } = createdCopyRef;
    const { context, launch, tab } = read();
    const copyId = activePromptLexicalCopyId(filePath);
    const provenance = scope === "project" ? "workspace" : "user";
    const ref: InventoryRef = {
      kind: "inventory",
      environmentId: context.environmentId,
      target:
        tab === "environment"
          ? { kind: "environment" }
          : (launch.inventoryTarget ?? { kind: "environment" }),
      snapshotId: "created",
      copyId,
    };
    const fileRead = issuedCreatedCopies.has(createdCopyRef)
      ? beginFileRead("created", input, ref, signal)
      : null;
    const value = await auth.readCreatedCopy(input, signal);
    if (!value.found || value.filePath?.replaceAll("\\", "/") !== filePath.replaceAll("\\", "/"))
      throw { reason: "missing-copy" };
    const row = makeRow(ref, [copyId], value.name, value.description, [provenance]);
    return {
      kind: "inventory",
      row: row.view,
      createdCopyRef,
      copyIdentity: { name: value.name, provenance, copyId, path: filePath },
      status: "found",
      content: value.rawContent,
      displayPath: filePath,
      truncated: value.truncated,
      ...checkedFile(fileRead, value),
      binding:
        !value.truncated && !value.managed && value.fileId && value.revision
          ? {
              ...input,
              fileId: value.fileId,
              revision: value.revision,
              canEdit: value.editable,
              canDelete: value.deletable,
            }
          : null,
    };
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
      copyIdentity: inventoryCopyIdentity(row, ref),
      content: null,
      truncated: false,
      binding: null,
      validUtf8: null,
      observations: item?.observations ?? [],
    } as const;
    if (row.legacy && auth.allows("readActivePromptSkill", row.legacy.input)) {
      const fileRead =
        !row.legacy.copy.managed && row.legacy.copy.scope !== "system"
          ? beginFileRead("legacy", row.legacy.input, ref, signal)
          : null;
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
        ...(found &&
          value.filePath && {
            displayPath: value.filePath,
            copyIdentity: { ...base.copyIdentity, path: value.filePath },
          }),
        status: found ? "found" : (value.unavailableReason ?? "missing"),
        content: found ? value.rawContent : null,
        truncated: value.truncated,
        binding,
        ...(found && checkedFile(fileRead, value)),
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

  function recovery(value: Detail<"inventory">) {
    if (panel()?.state.kind !== "stale" || value.row.ref.kind !== "inventory")
      return { reason: "not-applicable" } as const;
    if (read().suspended) return { reason: "suspended" } as const;
    if (!read().visible) return { reason: "hidden" } as const;
    if (blocked() === "busy") return { reason: "busy" } as const;
    if (value.createdCopyRef)
      return {
        reason: createdCopyReadReason(value.createdCopyRef),
        createdCopyRef: value.createdCopyRef,
      };
    return sources.fileRecovery(value.row.ref);
  }
  const conflict =
    (
      operation: "save" | "delete",
      p: ActionPanel | null,
      value: Detail<"inventory">,
      target: ReceiptTarget,
    ) =>
    (error: unknown): never => {
      if (failure(error) === "conflict") {
        if (p && panel() === p && target.target === targetId()) {
          p.detail = { ...value, saveError: "conflict" };
          transitionSkillsPanel(p, { kind: "conflict" });
        }
        publishReceipt({ kind: "conflict", operation, ...target });
        if (p && panel() === p && read().visible && target.target === targetId())
          sources.retry("inventory");
      }
      throw error;
    };
  const methods = {
    async createSkill(input, pinOnCreate = false, targetIdentity) {
      if (targetIdentity !== targetId()) return changedTarget;
      const { launch, tab, context } = read();
      if (!read().visible) return denied;
      const cwd = tab === "environment" ? null : launch.cwd;
      const provider = auth.creatableInstances(cwd).find((p) => p.instanceId === input.instanceId);
      const reason =
        auth.createReason() ??
        (!provider ? "no-providers" : !provider.locations[input.scope] ? "needs-project" : null);
      if (reason || !provider) return { ok: false, error: reason ?? "no-providers" } as const;
      const captured = receiptTarget(input.name, input.scope === "user");
      const identity = captured.target;
      const scope = pins.current();
      const capability = pinAfterCreate(provider.driver);
      const target = pinTarget(launch);
      let pin: CreatedPin = { kind: "not-attempted", reason: "not-requested" };
      const result = await write("create", captured, async (s, receipt) => {
        const created = await auth.call("createActivePromptSkill", { ...input, cwd }, receipt);
        const value = {
          name: created.name,
          discovered: created.discovered,
          filePath: created.filePath,
          pinned: false,
        };
        if (!pinOnCreate) return value;
        if (!created.discovered || !scope || !capability.enabled) {
          pin = {
            kind: "not-attempted",
            reason: created.discovered ? (capability.reason ?? "unavailable") : "not-discovered",
          };
          return value;
        }
        if (read().context !== context || identity !== targetId() || s.aborted) {
          pin = { kind: "failed", reason: "stale" };
          return { ...value, pinError: "stale" as const };
        }
        const names = configuredPins(pins.current() ?? scope);
        if (names.some((name) => samePin(name, created.name))) {
          pin = { kind: "pinned" };
          return { ...value, pinned: true };
        }
        try {
          await pins.write(pins.current() ?? scope, [...names, created.name], s, target, receipt);
          pin = { kind: "pinned" };
          return { ...value, pinned: true };
        } catch (error) {
          const reason = failure(error);
          pin = { kind: "failed", reason };
          return { ...value, pinError: reason };
        }
      });
      if (!result.ok) return result;
      const { name, discovered, filePath, ...value } = result.value;
      const ref =
        discovered && filePath && isSkillName(name)
          ? Object.freeze({
              target: identity,
              input: Object.freeze({ instanceId: input.instanceId, cwd, skillName: name }),
              filePath,
              scope: input.scope,
            })
          : null;
      const createdCopy: SkillsCreatedCopy = ref
        ? { kind: "discovered", ref, open: skillCapability(createdCopyReadReason(ref)) }
        : { kind: "not-discovered-yet" };
      if (ref) issuedCreatedCopies.add(ref);
      publishReceipt({ kind: "created", ...captured, name, discovered, pin, createdCopy });
      if (read().visible && read().context === context && identity === targetId())
        sources.retry("inventory");
      return { ok: true, value: { ...value, name, discovered, createdCopy } } as const;
    },
    openCreatedSkill(ref) {
      const reason = createdCopyReadReason(ref);
      if (reason)
        return Promise.resolve(
          ref.target !== targetId() ? changedTarget : ({ ok: false, error: reason } as const),
        );
      return open(["inventory"], undefined, { kind: "created-copy", ref }, (signal) =>
        readCreatedInventory(ref, signal),
      );
    },
    openInventoryFile(offerId) {
      const { visible, suspended } = read();
      if (!visible) return { ok: false, error: suspended ? "suspended" : "hidden" } as const;
      const value = panel()?.detail;
      const current = value?.kind === "inventory" && checkedOpen(value);
      if (!current || offers.get(current.evidence)?.id !== offerId) return stale;
      if (!current.capability.enabled)
        return { ok: false, error: current.capability.reason } as const;
      return { ok: true, value: current.target } as const;
    },
    async saveFile(content, targetIdentity) {
      if (targetIdentity !== targetId()) return changedTarget;
      const p = panel();
      const value = p?.detail;
      if (!p || value?.kind !== "inventory" || value.saveError || !value.binding?.canEdit)
        return denied;
      const binding = value.binding;
      const { instanceId, cwd, skillName, fileId, revision } = binding;
      const target = receiptTarget(skillName);
      const result = await write("save", target, async (_, receipt) => {
        const saved = await auth
          .call(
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
          )
          .catch(conflict("save", p, value, target));
        if (panel() === p && !receipt.aborted) {
          const { fileOpenEvidence, ...detail } = value;
          // The S0 save checks the file ID and writes in place. Its reply only carries the path.
          const keepEvidence =
            fileOpenEvidence?.fileId === fileId && fileOpenEvidence.path === saved.filePath;
          p.detail = {
            ...detail,
            content,
            displayPath: saved.filePath,
            copyIdentity: { ...value.copyIdentity, path: saved.filePath },
            binding: { ...binding, revision: saved.revision },
            ...(keepEvidence && { fileOpenEvidence }),
          };
          if (fileOpenEvidence && !keepEvidence && canAct())
            transitionSkillsPanel(p, { kind: "invalidate" });
        }
      });
      if (result.ok) publishReceipt({ kind: "saved", ...target });
      return result;
    },
    async deleteFile() {
      const owner = panel();
      const value = owner?.detail;
      if (!canAct() || value?.kind !== "inventory" || value.saveError || !value.binding?.canDelete)
        return denied;
      const {
        instanceId,
        cwd,
        skillName,
        fileId: expectedFileId,
        revision: expectedRevision,
      } = value.binding;
      const scope = pins.current();
      const { context, launch } = read();
      const captured = receiptTarget(skillName);
      const identity = captured.target;
      const target = pinTarget(launch);
      const hasCatalog =
        auth.value().authorization?.config.environment.capabilities.activePromptsCatalog === true;
      let pin: DeletedPin = { kind: "not-pinned" };
      const result = await write("delete", captured, async (s, receipt) => {
        const removed = await auth
          .call(
            "deleteActivePromptSkill",
            {
              instanceId,
              cwd,
              skillName,
              expectedFileId,
              expectedRevision,
            },
            receipt,
          )
          .catch(conflict("delete", owner, value, captured));
        try {
          if (!scope?.stored?.some((name) => samePin(name, skillName))) return removed;
          if (!removed.deleted) {
            pin = { kind: "kept-not-deleted" };
            return removed;
          }
          if (!unpinsAfterActivePromptDelete(hasCatalog, removed)) {
            pin = { kind: removed.remaining === "some" ? "kept-copy" : "kept-unknown" };
            return removed;
          }
          try {
            if (s.aborted || read().context !== context || identity !== targetId()) throw stale;
            await pins.write(
              scope,
              scope.stored.filter((name) => !samePin(name, skillName)),
              s,
              target,
              receipt,
            );
            pin = { kind: "removed" };
          } catch (error) {
            const reason = failure(error);
            pin = { kind: "failed", reason };
            return { ...removed, pinError: reason };
          }
          return removed;
        } finally {
          if (removed.deleted && owner && panel() === owner) {
            if (read().visible) {
              close();
              sources.retry("inventory");
            } else transitionSkillsPanel(owner, { kind: "consume" });
          }
        }
      });
      if (result.ok) {
        publishReceipt({
          kind: result.value.deleted ? "deleted" : "not-deleted",
          ...captured,
          pin,
        });
      }
      return result;
    },
    async rereadFile() {
      const p = panel();
      const value = p?.detail;
      if (!p || value?.kind !== "inventory") return denied;
      const candidate = recovery(value);
      if (candidate.reason !== null) return { ok: false, error: candidate.reason } as const;
      const result = await run(
        "read",
        async (signal) => {
          const next =
            "createdCopyRef" in candidate
              ? await readCreatedInventory(candidate.createdCopyRef, signal)
              : await readInventory(candidate.row, signal);
          if (
            signal.aborted ||
            panel() !== p ||
            ("row" in candidate && sources.rebound(candidate.row.view) !== candidate.row)
          )
            throw stale;
          if ("row" in candidate) p.row = candidate.row.view;
          p.detail = next;
          transitionSkillsPanel(p, { kind: "recovered" });
        },
        () => read().visible,
      );
      if (!result.ok && invalidCursor(result.error) && panel() === p) sources.retry("inventory");
      return result;
    },
  } satisfies Pick<
    SkillsManagerParityAdapter,
    | "createSkill"
    | "openCreatedSkill"
    | "openInventoryFile"
    | "saveFile"
    | "deleteFile"
    | "rereadFile"
  >;

  return {
    methods,
    readInventory,
    readCreatedInventory,
    createdCopyReadReason,
    pinAfterCreate,
    describe(value: Detail<"inventory">, deliveryRow: SkillsDeliveryRow) {
      const scope = pins.current();
      const { fileOpenEvidence: _evidence, ...detail } = value;
      return {
        ...detail,
        row: panel()?.state.kind === "current" ? deliveryRow(value.row) : value.row,
        openFile: fileOffer(value),
        cleanupTarget: scope
          ? { scope: scope.scope, ...(scope.driver && { driver: scope.driver }) }
          : null,
        reread: skillCapability(recovery(value).reason),
      };
    },
  };
}
