import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { issueViewMatches } from "./issueSavedViews";

const preferences = {
  who: "assigned",
  status: "open",
  host: "github.com",
  q: "crash",
  label: ["bug", "priority"],
  assignee: "octocat",
  order: "created",
} as const;
const view = { id: "mine", name: "Issues Assigned to Me", preferences };

describe("saved issue views", () => {
  it("matches regardless of label order", () => {
    expect(issueViewMatches(view, { ...preferences, label: ["priority", "bug"], q: "crash" })).toBe(
      true,
    );
    expect(issueViewMatches(view, { ...preferences, assignee: undefined })).toBe(false);
    expect(issueViewMatches(view, { ...preferences, label: ["bug"] })).toBe(false);
  });

  it("tells a view of one project from the same view of every project", () => {
    const scoped = {
      ...preferences,
      inProject: "api" as ProjectId,
      inEnvironment: "env-1" as EnvironmentId,
    };
    // Views saved before the project filter carry no project and mean every project.
    expect(issueViewMatches(view, scoped)).toBe(false);
    expect(issueViewMatches({ ...view, preferences: scoped }, scoped)).toBe(true);
    expect(
      issueViewMatches(
        { ...view, preferences: scoped },
        { ...scoped, inEnvironment: "env-2" as EnvironmentId },
      ),
    ).toBe(false);
  });
});
