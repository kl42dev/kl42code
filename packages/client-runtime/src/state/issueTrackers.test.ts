import {
  EnvironmentId,
  IssueTrackerAccountId,
  IssueTrackerKind,
  MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES,
  ProjectId,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  boundIssueTrackerScopes,
  otherIssueTrackerAccount,
  issueTrackerBindingFor,
  issueTrackerScopeOptions,
  mainIssueTrackerOptions,
} from "./issueTrackers.ts";

describe("issueTrackerScopeOptions", () => {
  it("offers no new team once the binding is full, and keeps bound ones removable", () => {
    const tracker = {
      tracker: IssueTrackerKind.make("linear"),
      displayName: "Linear",
      host: "linear.app",
      scopeNoun: "team",
      credential: { label: "Personal API key", helpUrl: null },
      connected: true,
      account: "demo",
      detail: null,
      scopes: [
        { key: "ENG", name: "Engineering" },
        { key: "OPS", name: "Operations" },
      ],
    };
    const full = [
      "ENG",
      ...Array.from({ length: MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES }, (_, i) => `T${i}`),
    ];
    const options = issueTrackerScopeOptions(tracker, full);
    expect(options.find((scope) => scope.key === "OPS")?.addable).toBe(false);
    expect(options.find((scope) => scope.key === "ENG")?.addable).toBe(true);
    expect(options.find((scope) => scope.key === "T0")).toEqual({
      key: "T0",
      name: "T0",
      addable: true,
    });
    expect(issueTrackerScopeOptions(tracker, ["ENG"]).every((scope) => scope.addable)).toBe(true);
  });
});

describe("boundIssueTrackerScopes", () => {
  it("keeps each account's teams apart, and binds new picks with that account", () => {
    const tracker = IssueTrackerKind.make("linear");
    const second = { tracker, accountId: IssueTrackerAccountId.make("second") };
    const binding = issueTrackerBindingFor(second, [], ["ENG", "OPS"]) ?? undefined;
    expect(binding).toEqual({ ...second, scope: "ENG", additionalScopes: ["OPS"] });
    expect(boundIssueTrackerScopes(second, binding)).toEqual(["ENG", "OPS"]);
    expect(boundIssueTrackerScopes({ tracker }, binding)).toEqual([]);
    const accounts = [{ ...second, workspace: "othercorp", account: "demo" }];
    expect(otherIssueTrackerAccount({ tracker }, binding, accounts)).toBe("othercorp · demo");
    expect(otherIssueTrackerAccount(second, binding, accounts)).toBeUndefined();
  });
});

describe("mainIssueTrackerOptions", () => {
  const environmentId = EnvironmentId.make("primary");
  const id = ProjectId.make("project");
  const linear = { tracker: IssueTrackerKind.make("linear"), scope: "ENG" };

  it.each([
    ["a git host and a bound tracker", "github", linear, ["linear", "git-host"]],
    ["only a git host", "github", undefined, []],
    ["a git host that has no issues", "bitbucket", linear, []],
    ["only a bound tracker", undefined, linear, []],
  ])("offers a choice only between two trackers: %s", (_, provider, binding, expected) => {
    const repositoryIdentity = provider
      ? {
          canonicalKey: "git.example.com/acme/app",
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: "https://git.example.com/acme/app.git",
          },
          provider: SourceControlProviderKind.make(provider),
          owner: "acme",
          name: "app",
        }
      : null;
    const lists = new Map([
      [environmentId, { trackers: [], bindings: binding ? { [id]: binding } : {} }],
    ]);
    const options = mainIssueTrackerOptions([{ id, environmentId, repositoryIdentity }], lists);
    expect(options.map((option) => option.value)).toEqual(expected);
  });
});
