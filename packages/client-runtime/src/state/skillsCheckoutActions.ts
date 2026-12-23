import { checkoutLockAction } from "./libraryCheckout.ts";
import type { ActionPanel, Detail, PanelDetail } from "./skillsActionPanel.ts";
import type { SkillsPanelOpen } from "./skillsActions.ts";
import type { SkillsActionRun } from "./skillsActionRuns.ts";
import { checkoutInput, type SkillsAuthority } from "./skillsAuthority.ts";
import type { SkillsView } from "./skillsManager.ts";
import type {
  SkillsCapability,
  SkillsCheckoutLockDiagnostic,
  SkillsManagerAdapter,
  SkillsUnavailable,
} from "./skillsManagerTypes.ts";

const denied = { ok: false, error: "denied" } as const;

function diagnostic({
  pin,
  pinUnavailableReason,
}: Detail<"checkout">): SkillsCheckoutLockDiagnostic {
  if (!pin) return pinUnavailableReason ?? "unknown";
  if (pin.checkoutState === "worktree-missing") return "worktree-missing";
  if (pin.status === "invalid")
    return pin.lockGeneration === null ? "unreadable-lock" : "invalid-lock";
  if (pin.status === "conflict")
    return pin.blockedMcp?.length ? "blocked-mcp" : "selection-conflict";
  return pin.status;
}

export function createSkillsCheckoutActions({
  read,
  auth,
  panel,
  open,
  run,
  checkoutReason,
  lockReason,
}: {
  read: () => SkillsView;
  auth: SkillsAuthority;
  panel: () => ActionPanel | null;
  open: SkillsPanelOpen;
  run: SkillsActionRun;
  checkoutReason: (registered: boolean) => SkillsUnavailable | null;
  lockReason: (detail: PanelDetail | null) => SkillsUnavailable | null;
}) {
  function inspect(launch: SkillsView["launch"], registered: boolean, signal: AbortSignal) {
    const payload = !signal.aborted && checkoutInput(launch, registered);
    return payload && auth.allows("inspectCheckout", payload)
      ? auth.call("inspectCheckout", payload, signal)
      : null;
  }

  const methods = {
    openCheckout(registered = false) {
      const { launch } = read();
      const reason = checkoutReason(registered);
      if (!launch.project || reason)
        return Promise.resolve({ ok: false, error: reason ?? "needs-project" } as const);
      const path = registered
        ? launch.project.workspaceRoot
        : (launch.cwd ?? launch.project.workspaceRoot);
      const input = checkoutInput(launch, registered);
      const pinUnavailableReason = auth.checkoutPinReason(input);
      return open(["local"], undefined, { kind: "checkout", registered }, async (s) => ({
        kind: "checkout",
        registered,
        checkoutKind: registered ? "registered" : (launch.checkout ?? "registered"),
        path,
        pin: input && !pinUnavailableReason ? await auth.call("inspectCheckout", input, s) : null,
        pinUnavailableReason,
      }));
    },
    writeLock() {
      const p = panel();
      const value = p?.detail;
      const projectId = read().launch.project?.projectId;
      if (
        lockReason(value ?? null) ||
        !p ||
        !projectId ||
        value?.kind !== "checkout" ||
        value.pin?.lockGeneration == null ||
        !value.pin.selectionDigest
      )
        return Promise.resolve(denied);
      const { lockGeneration, selectionDigest } = value.pin;
      return run("write", async (_, receipt) => {
        const pin = await auth.call(
          "writeCheckoutLock",
          {
            projectId,
            expectedGeneration: lockGeneration,
            expectedSelectionDigest: selectionDigest,
          },
          receipt,
        );
        if (panel() === p && !receipt.aborted) p.detail = { ...value, pin };
      });
    },
  } satisfies Pick<SkillsManagerAdapter, "openCheckout" | "writeLock">;

  return {
    methods,
    inspect,
    describe(value: Detail<"checkout">, capability: SkillsCapability) {
      const kind = value.registered ? checkoutLockAction(value.pin) : null;
      return {
        ...value,
        lockDiagnostic: diagnostic(value),
        lockAction: kind ? { kind, capability } : null,
      };
    },
  };
}
