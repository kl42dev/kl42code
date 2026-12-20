import { expect, it } from "vite-plus/test";

import { createWorkspaceListHeaderItems } from "./workspace-list-header-items";

it("leaves Settings reachable without showing a filter button for an empty menu", () => {
  const filter = {
    accessibilityLabel: "Filter",
    title: "Filter",
    icon: "line.3.horizontal.decrease",
    items: [],
  };
  const items = createWorkspaceListHeaderItems({ filter, onOpenSettings: () => {} });
  expect(items.map((item) => item.type)).toEqual(["button"]);
});
