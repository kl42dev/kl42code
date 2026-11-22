import { describe, expect, it, vi } from "vite-plus/test";

import type { AppBarAction } from "../../components/ui/AppBar.types";
import { splitAndroidHeaderActions } from "../../components/ui/headerMenu.android";
import { threadProjectHeaderItems } from "./thread-project-header";

const files: AppBarAction = { accessibilityLabel: "Open files", icon: "folder", onPress: () => {} };
const input = {
  title: "Project",
  settingsLabel: "Project settings",
  projectLabel: "T3 Code",
  checkoutLabel: "Laptop · t3code-2",
  onOpenSettings: vi.fn(),
};

describe("the thread's project in its top bar", () => {
  it.each([
    { name: "a compact phone with Files", wide: false, actions: [files] },
    { name: "a large screen with Files", wide: true, actions: [files] },
    { name: "a large screen without Files", wide: true, actions: [] as AppBarAction[] },
  ])("Android keeps Project settings in the bar's More menu: $name", ({ wide, actions }) => {
    const { menu, action } = threadProjectHeaderItems("android", input);
    expect(menu).toBeNull();
    const { visibleActions, overflowActions } = splitAndroidHeaderActions(
      [...actions, action!],
      wide,
    );
    expect(visibleActions).toEqual(actions);
    expect(overflowActions).toEqual([
      expect.objectContaining({
        accessibilityLabel: "Project settings",
        subtitle: "T3 Code · Laptop · t3code-2",
      }),
    ]);
    overflowActions[0]!.onPress();
    expect(input.onOpenSettings).toHaveBeenCalled();
  });

  it("iOS shows a Project menu naming the checkout", () => {
    const { menu, action } = threadProjectHeaderItems("ios", input);
    expect(action).toBeNull();
    expect(menu).toMatchObject({
      title: "Project",
      items: [
        { title: "T3 Code", subtitle: "Laptop · t3code-2", disabled: true },
        { title: "Project settings" },
      ],
    });
  });
});
