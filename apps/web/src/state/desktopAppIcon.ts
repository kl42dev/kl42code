import type { DesktopAppIconState, DesktopBridge } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";

type DesktopAppIconBridge = Pick<DesktopBridge, "getAppIconState" | "setAppIcon">;

class DesktopAppIconUnavailableError extends Schema.TaggedError<DesktopAppIconUnavailableError>()(
  "DesktopAppIconUnavailableError",
  {},
) {
  override get message(): string {
    return "App icons are unavailable.";
  }
}

class DesktopAppIconLoadError extends Schema.TaggedError<DesktopAppIconLoadError>()(
  "DesktopAppIconLoadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to load the app icon.";
  }
}

export function getDesktopAppIconBridge(): DesktopAppIconBridge | undefined {
  return typeof window === "undefined" ? undefined : window.desktopBridge;
}

const loadDesktopAppIconState = Effect.fn("loadDesktopAppIconState")(function* () {
  const bridge = getDesktopAppIconBridge();
  if (!bridge) {
    return yield* new DesktopAppIconUnavailableError();
  }
  return yield* Effect.tryPromise({
    try: (): Promise<DesktopAppIconState> => bridge.getAppIconState(),
    catch: (cause) => new DesktopAppIconLoadError({ cause }),
  });
});

export const desktopAppIconStateAtom = Atom.make(loadDesktopAppIconState()).pipe(
  Atom.keepAlive,
  Atom.withLabel("desktop:app-icon:load"),
);

export function refreshDesktopAppIconState(): void {
  appAtomRegistry.refresh(desktopAppIconStateAtom);
}
