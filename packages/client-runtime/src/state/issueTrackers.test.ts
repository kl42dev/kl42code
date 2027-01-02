import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IssueTrackerAccountId,
  IssueTrackerKind,
  MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES,
  ProjectId,
  SourceControlProviderKind,
  type DefaultIssueTracker,
  type ServerConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  boundIssueTrackerScopes,
  otherIssueTrackerAccount,
  issueTrackerBindingFor,
  issueTrackerScopeOptions,
  mainIssueTrackerChoice,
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

describe("mainIssueTrackerChoice", () => {
  interface Checkout {
    readonly host?: string;
    readonly bound?: true;
    readonly chosen?: DefaultIssueTracker;
    readonly old?: true;
  }
  const linear = IssueTrackerKind.make("linear");
  const both: Checkout = { host: "github", bound: true };
  const offered = ["linear", "git-host"];

  it.each<readonly [string, ReadonlyArray<Checkout>, ReadonlyArray<string> | null, string | null]>([
    ["two trackers", [both], offered, null],
    ["only a git host", [{ host: "github" }], null, null],
    ["a git host that has no issues", [{ host: "bitbucket", bound: true }], null, null],
    ["only a bound tracker", [{ bound: true }], null, null],
    ["an older server", [{ ...both, old: true }], null, null],
    // A group is offered only what every checkout can honor.
    ["two alike checkouts", [both, both], offered, null],
    ["a checkout without the team", [both, { host: "github" }], ["pick"], null],
    ["a checkout on an older server", [both, { ...both, old: true }], ["pick"], null],
    // A choice the project no longer has stays visible, so it can be changed.
    ["a lost team", [{ host: "github", chosen: linear }], ["git-host"], "linear (unavailable)"],
    [
      "a lost git host",
      [{ bound: true, chosen: "git-host" }],
      ["linear"],
      "Git host (unavailable)",
    ],
    ["every tracker lost", [{ chosen: linear }], [], "linear (unavailable)"],
  ])("offers a choice only where it holds: %s", (_, shown, expected, unavailable) => {
    const checkouts = shown.map(({ host }, index) => ({
      id: ProjectId.make("project"),
      environmentId: EnvironmentId.make(`machine-${index}`),
      repositoryIdentity: host
        ? {
            canonicalKey: "git.example.com/acme/app",
            locator: {
              source: "git-remote" as const,
              remoteName: "origin",
              remoteUrl: "https://git.example.com/acme/app.git",
            },
            provider: SourceControlProviderKind.make(host),
            owner: "acme",
            name: "app",
          }
        : null,
    }));
    const configs = new Map(
      shown.map(({ chosen, old }, index) => [
        checkouts[index]!.environmentId,
        {
          environment: { capabilities: old ? {} : { defaultIssueTracker: true } },
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            projectSettingsOverrides: chosen ? { project: { defaultIssueTracker: chosen } } : {},
          },
        } as unknown as ServerConfig,
      ]),
    );
    const lists = new Map(
      shown.map(({ bound }, index) => [
        checkouts[index]!.environmentId,
        { trackers: [], bindings: bound ? { project: { tracker: linear, scope: "ENG" } } : {} },
      ]),
    );
    const choice = mainIssueTrackerChoice(checkouts, configs, lists);
    const options = choice && (choice.options?.map((option) => option.value) ?? ["pick"]);
    expect(options).toEqual(expected);
    expect(choice?.unavailable ?? null).toBe(unavailable);
  });
});
