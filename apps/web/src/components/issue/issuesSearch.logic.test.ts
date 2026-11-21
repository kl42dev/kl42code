import { describe, expect, it } from "vite-plus/test";

import { issuesSearchFromUrl } from "./issuesSearch.logic";

describe("issuesSearchFromUrl", () => {
  it("replaces a malformed label or order instead of letting the raw value through", () => {
    // The router lays the validated keys over the raw search, so a key left out keeps its raw value.
    const raw = { label: true, order: "oldest", assignee: "   " };
    const search = { ...raw, ...issuesSearchFromUrl(raw) };
    expect(search.label).toBeUndefined();
    expect(search.assignee).toBeUndefined();
    expect(search.order).toBeUndefined();
    expect(issuesSearchFromUrl({ label: "bug" }).label).toEqual(["bug"]);
    expect(issuesSearchFromUrl({ label: ["bug", " ui "], order: "created" })).toMatchObject({
      label: ["bug", "ui"],
      order: "created",
    });
  });

  it("keeps the project filter only as a whole and apart from the selected issue's project", () => {
    expect(
      issuesSearchFromUrl({
        inProject: "api",
        inEnvironment: "env-1",
        selectedProjectId: "web",
      }),
    ).toMatchObject({ inProject: "api", inEnvironment: "env-1", selectedProjectId: "web" });
    // A project id names nothing without its environment, so half a filter is no filter.
    const half = { inProject: "api" };
    const search = { ...half, ...issuesSearchFromUrl(half) };
    expect(search.inProject).toBeUndefined();
    expect(search.inEnvironment).toBeUndefined();
  });
});
