import {
  MAX_ACTIVE_PROMPT_SKILLS,
  SERVER_OWNED_PROJECT_OVERRIDE_KEYS,
  activePromptSkillKey,
  type ProviderDriverKind,
} from "@t3tools/contracts";
import { clearProjectSettingsOverrides } from "@t3tools/shared/projectSettings";
import * as Struct from "effect/Struct";
import { resolveSkillsPins, validateSkillsPinEdit } from "../skillsManager.ts";
import type { ActionScope } from "./skillsActionRuns.ts";
import { pinKeysForRow, reuseProjectedArray, type Row } from "./skillsSourceRows.ts";
import type { ActionPanel } from "./skillsActionPanel.ts";
import type { SkillsAuthority } from "./skillsAuthority.ts";
import {
  skillCapability,
  type PinScope,
  type SkillsInventoryPin,
  type SkillsPinsView,
  type SkillsUnavailable,
} from "./skillsManagerTypes.ts";
import type { SkillsRowRef, SkillsView } from "./skillsManager.ts";

export const pinTarget = ({ project, thread }: SkillsView["launch"]) => ({
  projectId: project?.projectId,
  threadId: thread?.threadId,
});
export const configuredPins = (pins: SkillsPinsView) => pins.stored ?? pins.inherited;

export function createSkillsPinEdits(
  read: () => SkillsView,
  auth: SkillsAuthority,
  selectedDriver: () => ProviderDriverKind | undefined,
  panel: () => ActionPanel | null,
) {
  let writing = false;
  function scopePins(scope: PinScope): SkillsPinsView {
    const { launch } = read();
    const settings = auth.settings();
    const projectId = launch.project?.projectId ?? null;
    const inherited = resolveSkillsPins(
      scope === "environment" ? undefined : settings,
      scope === "driver" || scope === "thread" ? projectId : null,
      scope === "thread" ? selectedDriver() : undefined,
      undefined,
      scope === "environment" ? undefined : read().checkoutPrompts,
    );
    const stored =
      scope === "environment"
        ? (settings?.defaultActivePromptSkills ?? [])
        : scope === "project" && projectId
          ? (settings?.projectSettingsOverrides[projectId]?.defaultActivePromptSkills ?? null)
          : scope === "thread"
            ? (launch.thread?.activePromptSkills ?? null)
            : null;
    return {
      kind: "pins",
      scope,
      stored,
      inherited: inherited.configured,
      inheritedSource: inherited.source,
    };
  }
  const policyLocked = (p: SkillsPinsView) =>
    p.scope === "driver"
      ? auth.locked() || p.lockedByPolicy != null
      : p.scope !== "thread" && auth.defaultPinsLocked();
  const command = (p: SkillsPinsView) =>
    p.scope === "thread"
      ? "setActivePrompts"
      : p.scope === "driver"
        ? "setProjectHarnessPins"
        : "updateSettings";
  function inheritanceBlock(p: SkillsPinsView) {
    if (p.scope === "environment" || p.stored !== null || read().launch.kind === "scratch")
      return null;
    if (p.scope === "thread" || p.scope === "driver") {
      const projectId = read().launch.project?.projectId;
      const project = projectId ? auth.settings()?.projectSettingsOverrides[projectId] : undefined;
      if (project?.defaultActivePromptSkills !== undefined) return null;
      if (p.scope === "thread") {
        const driver = selectedDriver();
        if (driver !== undefined && project?.activePromptSkillsByDriver?.[driver] !== undefined)
          return null;
      }
    }
    const state = read().checkoutPrompts?.state;
    if (state === "ready" || state === "unsupported") return null;
    return state === "error" ? ("unavailable" as const) : ("checking" as const);
  }
  function editError(p: SkillsPinsView, names: readonly string[] | null) {
    if (!auth.allows(command(p))) return "denied";
    if (policyLocked(p) && (p.scope === "environment" || names !== null)) return "policy-locked";
    const pending = inheritanceBlock(p);
    if (pending && names?.length) return pending;
    return validateSkillsPinEdit(configuredPins(p), names, auth.paused());
  }
  function affordance(p: SkillsPinsView | null, blocked?: SkillsUnavailable | null) {
    const reason = blocked ?? (!p ? "needs-detail" : !auth.allows(command(p)) ? "denied" : null);
    if (!p || reason) {
      const cap = skillCapability(reason ?? "needs-detail");
      return {
        set: cap,
        edits: { add: cap, turnOff: cap, reset: cap, clear: cap },
        remove: () => cap,
      };
    }
    const names = configuredPins(p);
    const pending = inheritanceBlock(p);
    const locked = policyLocked(p);
    const pinned = names.length > 0;
    const paused = auth.paused();
    return {
      set: skillCapability(locked ? "policy-locked" : null),
      remove(key: string) {
        if (pending) return skillCapability(pending);
        const remaining = names.filter(
          (name) => activePromptSkillKey(name) !== activePromptSkillKey(key),
        );
        return skillCapability(
          locked
            ? "policy-locked"
            : remaining.length === names.length
              ? "no-pins"
              : validateSkillsPinEdit([], remaining, false) === "invalid-pins"
                ? "invalid-pins"
                : null,
        );
      },
      edits: {
        add: skillCapability(
          pending ??
            (locked
              ? "policy-locked"
              : paused
                ? "paused-add"
                : validateSkillsPinEdit([], names, false) === "invalid-pins"
                  ? "invalid-pins"
                  : names.length >= MAX_ACTIVE_PROMPT_SKILLS
                    ? "pin-limit"
                    : null),
        ),
        turnOff: skillCapability(
          p.scope === "environment"
            ? "not-applicable"
            : locked
              ? "policy-locked"
              : p.stored?.length === 0
                ? "no-pins"
                : null,
        ),
        reset: skillCapability(
          p.scope === "environment"
            ? "not-applicable"
            : p.stored === null
              ? "already-inherited"
              : null,
        ),
        clear: skillCapability(
          p.scope !== "environment"
            ? "not-applicable"
            : locked
              ? "policy-locked"
              : pinned
                ? null
                : "no-pins",
        ),
      },
    };
  }
  function current(): SkillsPinsView | null {
    const { tab, visible, launch } = read();
    if (!visible) return null;
    const detail = panel()?.detail;
    const scope = detail?.kind === "pins" ? detail.scope : tab;
    if (scope === "library" || scope === "connect") return null;
    if ((scope === "project" && !launch.project) || (scope === "thread" && !launch.thread))
      return null;
    const base = scopePins(scope);
    return scope === "driver" && detail?.kind === "pins"
      ? { ...detail, inherited: base.inherited, inheritedSource: base.inheritedSource }
      : base;
  }
  const noPins: readonly SkillsInventoryPin[] = [];
  const pinKeys = new WeakMap<
    Row,
    {
      readonly driver: ProviderDriverKind | undefined;
      readonly instanceId: SkillsView["launch"]["instanceId"];
      readonly keys: readonly { readonly key: string; readonly canonical: string }[];
    }
  >();
  function rows(
    blocked: SkillsUnavailable | null,
    rowReason: (ref: SkillsRowRef) => SkillsUnavailable | null,
    pending: ActionScope | undefined,
  ) {
    const scope = current();
    if (!scope) return () => noPins;
    const names = new Set(configuredPins(scope).map(activePromptSkillKey));
    const { edits, remove } = affordance(scope, blocked);
    const removals = new Map<string, ReturnType<typeof remove>>();
    const { instanceId } = read().launch;
    const { driver } = scope;
    return (row: Row, previous = noPins) => {
      let cached = pinKeys.get(row);
      if (!cached || cached.driver !== driver || cached.instanceId !== instanceId) {
        cached = {
          driver,
          instanceId,
          keys: pinKeysForRow(row, driver, instanceId).map((key) => ({
            key,
            canonical: activePromptSkillKey(key),
          })),
        };
        pinKeys.set(row, cached);
      }
      const source = rowReason(row.view.ref);
      return reuseProjectedArray(cached.keys, previous, ({ key, canonical }, prior) => {
        const pinned = names.has(canonical);
        const reason =
          source ??
          (typeof pending === "object" &&
          pending.ref === row.view.ref &&
          activePromptSkillKey(pending.key) === canonical
            ? "busy"
            : null);
        if (pinned && !removals.has(canonical)) removals.set(canonical, remove(key));
        const toggle = reason ? skillCapability(reason) : (removals.get(canonical) ?? edits.add);
        return prior?.key === key && prior.pinned === pinned && prior.toggle === toggle
          ? prior
          : { key, pinned, toggle };
      });
    };
  }
  return {
    scopePins,
    inheritanceBlock,
    affordance,
    edits: (p: SkillsPinsView | null, blocked?: SkillsUnavailable | null) =>
      affordance(p, blocked).edits,
    editError,
    current,
    rows,
    describe(p: SkillsPinsView, blocked?: SkillsUnavailable | null) {
      const configured = configuredPins(p);
      return {
        ...p,
        configured,
        effective: auth.paused() ? [] : configured,
        policyLocked: policyLocked(p),
        edits: affordance(p, blocked).edits,
      };
    },
    async readDriver(
      projectId: ReturnType<typeof pinTarget>["projectId"],
      driver: ProviderDriverKind,
      signal: AbortSignal,
    ): Promise<SkillsPinsView> {
      if (!projectId) throw { reason: "denied" };
      let afterDriver: ProviderDriverKind | undefined;
      for (;;) {
        const view = await auth.call(
          "getProjectHarnessPins",
          { projectId, ...(afterDriver ? { afterDriver } : {}) },
          signal,
        );
        if (signal.aborted) throw { reason: "stale" };
        const entry = view.entries.find((e) => e.driver === driver);
        if (entry || !view.nextDriver || view.nextDriver >= driver)
          return {
            ...scopePins("driver"),
            driver,
            stored: entry?.skillNames ?? null,
            lockedByPolicy: view.lockedByPolicy,
          };
        if (afterDriver && afterDriver >= view.nextDriver) throw { reason: "stale" };
        afterDriver = view.nextDriver;
      }
    },
    async write(
      p: SkillsPinsView,
      names: readonly string[] | null,
      signal: AbortSignal,
      { projectId, threadId }: ReturnType<typeof pinTarget>,
      receipt: AbortSignal,
    ) {
      if (signal.aborted) throw { reason: "stale" };
      const error = editError(p, names);
      if (error) throw { reason: error };
      if (writing) throw { reason: "busy" };
      writing = true;
      try {
        switch (p.scope) {
          case "thread":
            if (!threadId) throw { reason: "denied" };
            await auth.call("setActivePrompts", { threadId, skillNames: names }, receipt);
            return;
          case "environment":
            await auth.call(
              "updateSettings",
              { patch: { defaultActivePromptSkills: names ?? [] } },
              receipt,
            );
            return;
          case "project": {
            const settings = auth.settings();
            if (!projectId || !settings) throw { reason: "denied" };
            const entry =
              names === null
                ? clearProjectSettingsOverrides(settings, projectId, ["defaultActivePromptSkills"])
                : {
                    ...settings.projectSettingsOverrides[projectId],
                    defaultActivePromptSkills: names,
                  };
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
            if (!projectId || !p.driver) throw { reason: "denied" };
            const owner = panel();
            const before = owner?.detail;
            const result = await auth.call(
              "setProjectHarnessPins",
              {
                projectId,
                driver: p.driver,
                skillNames: names,
                expectedOverride: p.stored,
              },
              receipt,
            );
            if (
              owner &&
              panel() === owner &&
              owner.detail === before &&
              before?.kind === "pins" &&
              before.driver === p.driver
            )
              owner.detail = { ...before, stored: result.configuredOverride };
          }
        }
      } finally {
        writing = false;
      }
    },
  };
}
