import type { ActionPanel } from "./skillsActionPanel.ts";
import type { SkillsRowView } from "./skillsManager.ts";
import { failure, type SkillsResult } from "./skillsManagerTypes.ts";

const denied = { ok: false, error: "denied" } as const;
const stale = { ok: false, error: "stale" } as const;

export type ActionScope = "create" | { readonly ref: SkillsRowView["ref"]; readonly key: string };
export type SkillsActionRun = <A>(
  mode: "write" | "read" | "relay",
  execute: (signal: AbortSignal, receipt: AbortSignal) => Promise<A>,
  allowed?: () => boolean,
  scope?: ActionScope,
) => Promise<SkillsResult<A>>;

export function createSkillsActionRuns(
  panel: () => ActionPanel | null,
  canAct: () => boolean,
  changed: () => void,
  settled: () => void,
) {
  const runs = new Map<
    "detail" | "create" | "row-pin",
    {
      readonly mode: Parameters<SkillsActionRun>[0];
      readonly owner: ActionPanel | null;
      readonly controller: AbortController;
      readonly scope: ActionScope | undefined;
    }
  >();
  function cancelStandalone() {
    for (const { owner, controller } of runs.values()) if (!owner) controller.abort();
  }
  async function run<A>(
    mode: "write" | "read" | "relay",
    execute: (signal: AbortSignal, receipt: AbortSignal) => Promise<A>,
    allowed = canAct,
    scope?: ActionScope,
  ): Promise<SkillsResult<A>> {
    const channel = !scope ? "detail" : scope === "create" ? "create" : "row-pin";
    if (!allowed()) return denied;
    if (runs.has(channel)) return { ok: false, error: "busy" };
    const owner = scope ? null : panel();
    const controller = owner?.controller ?? new AbortController();
    runs.set(channel, { mode, owner, controller, scope });
    const { signal } = controller;
    // Dispatched writes settle independently of detail and surface navigation.
    const receipt = mode === "write" ? new AbortController().signal : signal;
    changed();
    try {
      if (signal.aborted || !allowed()) return stale;
      return { ok: true, value: await execute(signal, receipt) };
    } catch (error) {
      return receipt.aborted && mode !== "relay" ? stale : { ok: false, error: failure(error) };
    } finally {
      runs.delete(channel);
      settled();
    }
  }
  return {
    run,
    cancelStandalone,
    detail: () => runs.get("detail"),
    creating: () => runs.has("create"),
    pendingPin: () => runs.get("row-pin")?.scope,
    busy: () => runs.size > 0,
  };
}
