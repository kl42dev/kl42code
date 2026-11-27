import type { ActiveTurnComposerAction } from "@t3tools/client-runtime/state/composer-dispatch";
import { create } from "zustand";

interface ComposerDeliveryControl {
  readonly primaryAction: ActiveTurnComposerAction;
  readonly availableOptions: ReadonlyArray<ActiveTurnComposerAction>;
  readonly selectMode: (mode: ActiveTurnComposerAction) => void;
}

const useDeliveryControls = create<Record<string, ComposerDeliveryControl | undefined>>(() => ({}));

export function publishComposerDeliveryControl(
  key: string,
  control: ComposerDeliveryControl | undefined,
): void {
  useDeliveryControls.setState((current) => {
    const previous = current[key];
    if (control === undefined) {
      if (previous === undefined) return current;
      const next = { ...current };
      delete next[key];
      return next;
    }
    if (
      previous?.primaryAction === control.primaryAction &&
      previous.selectMode === control.selectMode &&
      previous.availableOptions.length === control.availableOptions.length &&
      previous.availableOptions.every((mode, index) => mode === control.availableOptions[index])
    )
      return current;
    return { ...current, [key]: control };
  }, true);
}

export function useComposerDeliveryControl(key: string | null) {
  return useDeliveryControls((controls) => (key === null ? undefined : controls[key]));
}

export function focusedComposerDeliveryKey(opener: HTMLElement | null): string | null {
  if (!opener?.isConnected) return null;
  const form =
    opener.closest<HTMLElement>("[data-composer-delivery-key]") ??
    opener
      .closest("[data-side-chat-pane]")
      ?.querySelector<HTMLElement>("[data-composer-delivery-key]");
  return form?.dataset.composerDeliveryKey ?? null;
}
