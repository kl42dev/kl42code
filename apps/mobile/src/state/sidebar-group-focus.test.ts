import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import {
  assignSidebarThreads,
  resolveSidebarThreadGroupId,
} from "@t3tools/client-runtime/state/sidebar-groups";
import { vi } from "vite-plus/test";

vi.mock("../features/home/useChatMode", () => ({ getMobileSidebarMode: () => "code" }));
vi.mock("expo-secure-store", () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn() }));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("../lib/runtime", async () => {
  const Layer = await import("effect/Layer");
  return { runtime: { runPromise: vi.fn() }, layer: Layer.empty };
});

import * as MobilePreferences from "../persistence/mobile-preferences";
import { createMobilePreferencesState } from "./preferences";
import { captureNewThreadGroupFocus } from "./sidebar-group-focus";

const groups = [
  { id: "a", name: "A" },
  { id: "b", name: "B" },
];
// A thread grouped on its own: its project is not, so a sibling would start Ungrouped.
const member = { environmentId: "laptop", id: "member", projectId: "p1" };
const fresh = { environmentId: "laptop", id: "fresh", projectId: "p1" };

describe("new thread group focus", () => {
  it("writes the focus read at submit through the real preferences command", async () => {
    let stored: MobilePreferences.Preferences = {
      sidebarGroupsEnabled: true,
      sidebarGroups: groups,
      sidebarGroupAssignments: assignSidebarThreads({ groups, assignments: {} }, [member], "a")
        .assignments,
      focusedSidebarGroup: "a",
    };
    const savePatch = vi.fn((patch: Partial<MobilePreferences.Preferences>) =>
      Effect.sync(() => {
        stored = { ...stored, ...patch };
        return stored;
      }),
    );
    const store = MobilePreferences.MobilePreferencesStore.of({
      load: Effect.sync(() => stored),
      savePatch,
      update: (transform) => Effect.suspend(() => savePatch(transform(stored))),
    });
    const preferences = createMobilePreferencesState(
      Atom.runtime(Layer.succeed(MobilePreferences.MobilePreferencesStore, store)),
    );
    const registry = AtomRegistry.make();
    const unmount = registry.mount(preferences.preferencesAtom);
    expect(AsyncResult.isSuccess(registry.get(preferences.preferencesAtom))).toBe(true);

    const record = captureNewThreadGroupFocus(registry, preferences);
    // Focus moves after the submit; the thread still joins the group it was created under.
    stored = { ...stored, focusedSidebarGroup: "b" };
    await record(fresh);

    expect(savePatch).toHaveBeenCalledOnce();
    const saved = { groups, assignments: stored.sidebarGroupAssignments ?? {} };
    expect(resolveSidebarThreadGroupId(saved, fresh)).toBe("a");
    unmount();
    registry.dispose();
  });
});
