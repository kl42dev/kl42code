import type {
  EnvironmentId,
  IssueListEntry,
  IssueListResult,
  IssueTrackerKind,
  IssueTrackerSummary,
  ProjectId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  continueIssuePage,
  groupIssues,
  holdIssuePages,
  issueCursorsForHost,
  issueFilterScopes,
  issueListTargets,
  issueProjectFilterKey,
  issueProjectFilterOptions,
  rememberIssueContinuations,
} from "./issueList.ts";

const environmentId = "env-1" as EnvironmentId;
const api = "api" as ProjectId;

function entry(overrides: Partial<IssueListEntry> & { key: string }): IssueListEntry {
  return {
    tracker: "github" as IssueTrackerKind,
    host: "github.com",
    scope: "acme/api",
    displayKey: `#${overrides.key}`,
    title: `Issue ${overrides.key}`,
    url: `https://github.com/acme/api/issues/${overrides.key}`,
    author: null,
    state: { category: "open", name: "open" },
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    projectId: api,
    projectTitle: "api",
    ...overrides,
  };
}

function answer(overrides: Partial<IssueListResult>): IssueListResult {
  return { viewers: {}, trackers: [], entries: [], errors: [], nextCursors: {}, ...overrides };
}

function hold(first: IssueListResult) {
  return holdIssuePages([[environmentId, first]], new Map()).get(environmentId)!;
}

describe("holdIssuePages", () => {
  it("keeps current pages and their cursor when another project's continuation arrives", () => {
    const alphaCursors = { "github.com acme/api": "a2" };
    const betaCursors = { "github.com acme/web": "b2" };
    const alpha = answer({ entries: [entry({ key: "1" })], nextCursors: alphaCursors });
    const beta = answer({ entries: [entry({ key: "9" })], nextCursors: betaCursors });
    const continuedBeta = continueIssuePage(
      hold(beta),
      answer({ entries: [entry({ key: "10" })], nextCursors: { "github.com acme/web": "b3" } }),
    );
    const loaded = new Map([[environmentId, continuedBeta]]);
    const lateAlpha = continueIssuePage(hold(alpha), answer({ entries: [entry({ key: "2" })] }));
    const after = rememberIssueContinuations(
      loaded,
      [[environmentId, beta]],
      [[environmentId, lateAlpha]],
    );
    expect(holdIssuePages([[environmentId, beta]], after).get(environmentId)).toEqual(
      continuedBeta,
    );
    expect(
      rememberIssueContinuations(
        loaded,
        [[environmentId, alpha]],
        [[environmentId, lateAlpha]],
      ).get(environmentId),
    ).toEqual(lateAlpha);
  });
});

describe("issueListTargets", () => {
  const other = "env-2" as EnvironmentId;
  const input = { state: "open", limit: 50 } as const;

  it("reads every environment, or only the chosen project's", () => {
    expect(issueListTargets([environmentId, other], input, null)).toEqual([
      { environmentId, input },
      { environmentId: other, input },
    ]);
    expect(
      issueListTargets([environmentId, other], input, { environmentId: other, projectId: api }),
    ).toEqual([{ environmentId: other, input: { ...input, projectId: api } }]);
    // A chosen project whose environment cannot be read lists nothing rather than everything.
    expect(
      issueListTargets([environmentId], input, { environmentId: other, projectId: api }),
    ).toEqual([]);
  });
});

describe("issueProjectFilterOptions", () => {
  const other = "env-2" as EnvironmentId;
  const project = (id: string, title: string, env: EnvironmentId, repository: string | null) => ({
    id: id as ProjectId,
    environmentId: env,
    title,
    workspaceRoot: `/w/${id}`,
    repositoryIdentity: repository === null ? null : { canonicalKey: `github.com/${repository}` },
  });
  const labels = new Map([
    [environmentId, "Studio"],
    [other, "VPS"],
  ]);
  const projects = [
    project("api", "api", environmentId, "acme/api"),
    project("api", "api", other, "acme/api"),
    project("web", "web", environmentId, "acme/web"),
    project("web-copy", "web", environmentId, "acme/web"),
    // A Linear team bound in settings, with no repository behind it.
    project("planning", "Planning", other, null),
  ];
  const labelled = (chosen: Parameters<typeof issueProjectFilterOptions>[1]) =>
    issueProjectFilterOptions(projects, chosen, labels).map((option) => [option.key, option.label]);

  it("offers distinct checkouts because their Linear bindings can differ", () => {
    const gone = { environmentId: other, projectId: "gone" as ProjectId };
    expect(labelled(gone)).toEqual([
      [issueProjectFilterKey({ environmentId, projectId: api }), "api · Studio"],
      [issueProjectFilterKey({ environmentId: other, projectId: api }), "api · VPS"],
      [
        issueProjectFilterKey({ environmentId: other, projectId: "planning" as ProjectId }),
        "Planning",
      ],
      [
        issueProjectFilterKey({ environmentId, projectId: "web" as ProjectId }),
        "web · Studio · /w/web",
      ],
      [
        issueProjectFilterKey({ environmentId, projectId: "web-copy" as ProjectId }),
        "web · Studio · /w/web-copy",
      ],
      [issueProjectFilterKey(gone), null],
    ]);
    const copy = { environmentId, projectId: "web-copy" as ProjectId };
    expect(labelled(copy)).toEqual(labelled(null));
  });
});

describe("continueIssuePage", () => {
  const failure = { projectId: api, projectTitle: "api", message: "rate limited" };
  const firstPageFailure = { projectId: "web" as ProjectId, projectTitle: "web", message: "boom" };
  const cursors = { "github.com acme/api": "c1", "linear.app ENG": "l1" };

  it("drops a continuation's error once a retry of the same cursors works", () => {
    const first = hold(answer({ errors: [firstPageFailure], nextCursors: cursors }));
    const failed = continueIssuePage(
      first,
      answer({ errors: [failure], nextCursors: cursors }),
      cursors,
    );
    expect(failed.errors.map((error) => error.message)).toEqual(["boom", "rate limited"]);
    const retried = continueIssuePage(failed, answer({ entries: [entry({ key: "2" })] }), cursors);
    // The first page's failure has no cursor, so no continuation retried it.
    expect(retried.errors.map((error) => error.message)).toEqual(["boom"]);
  });

  it("moves only the cursors asked for and keeps the other trackers' errors", () => {
    const first = hold(answer({ nextCursors: cursors }));
    const linear = issueCursorsForHost(cursors, "linear.app");
    expect(linear).toEqual({ "linear.app ENG": "l1" });
    const linearFailed = continueIssuePage(
      first,
      answer({ errors: [failure], nextCursors: linear }),
      linear,
    );
    const github = issueCursorsForHost(linearFailed.nextCursors, "github.com");
    const next = continueIssuePage(
      linearFailed,
      answer({ entries: [entry({ key: "2" })], nextCursors: { "github.com acme/api": "c2" } }),
      github,
    );
    expect(next.nextCursors).toEqual({ "github.com acme/api": "c2", "linear.app ENG": "l1" });
    expect(next.errors).toEqual([failure]);
    const done = continueIssuePage(
      next,
      answer({}),
      issueCursorsForHost(next.nextCursors, "github.com"),
    );
    expect(done.nextCursors).toEqual({ "linear.app ENG": "l1" });
  });
});

describe("issueFilterScopes", () => {
  const tracker = (overrides: Partial<IssueTrackerSummary>): IssueTrackerSummary =>
    ({
      tracker: "linear",
      host: "linear.app",
      projectCount: 1,
      capabilities: { labels: true, assignees: true },
      configured: true,
      detail: null,
      ...overrides,
    }) as IssueTrackerSummary;
  const linearRow = entry({
    key: "ENG-1",
    tracker: "linear" as IssueTrackerKind,
    host: "linear.app",
    scope: "ENG",
  });

  it("offers a bound standalone tracker's scope, named by the rows it listed", () => {
    const held = new Map([
      [
        environmentId,
        hold(
          answer({
            trackers: [tracker({})],
            entries: [linearRow, { ...linearRow, key: "ENG-2" }],
          }),
        ),
      ],
    ]);
    expect(issueFilterScopes(held, [])).toEqual([
      {
        environmentId,
        input: { projectId: api, tracker: "linear", host: "linear.app", scope: "ENG" },
      },
    ]);
  });

  it("offers a bound tracker's scope the answer names when a search matches nothing", () => {
    const scope = {
      projectId: api,
      tracker: "linear" as IssueTrackerKind,
      host: "linear.app",
      scope: "ENG",
    };
    const held = new Map([
      [environmentId, hold(answer({ trackers: [tracker({})], entries: [], scopes: [scope] }))],
    ]);
    expect(issueFilterScopes(held, [])).toEqual([{ environmentId, input: scope }]);
  });

  it("offers the same team key of two Linear accounts as two scopes", () => {
    const first = {
      projectId: api,
      tracker: "linear" as IssueTrackerKind,
      host: "linear.app",
      scope: "ENG",
    };
    const second = hold(
      answer({
        trackers: [tracker({})],
        scopes: [first, { ...first, projectId: "home" as ProjectId }],
      }),
    );
    const other = hold(
      answer({ trackers: [tracker({})], scopes: [{ ...first, projectId: "o" as ProjectId }] }),
    );
    // Older servers name no scopes; their rows stand in, once per team on that server.
    const older = hold(
      answer({ trackers: [tracker({})], entries: [linearRow, { ...linearRow, key: "ENG-2" }] }),
    );
    const count = (...pages: ReadonlyArray<ReturnType<typeof hold>>) =>
      issueFilterScopes(
        new Map(pages.map((page, index) => [`env-${index}` as EnvironmentId, page])),
        [],
      ).length;
    expect([count(second), count(second, other), count(other, second)]).toEqual([2, 3, 3]);
    expect([count(older), count(older, second), count(second, older)]).toEqual([1, 3, 3]);
  });

  it("skips a tracker that cannot be read", () => {
    const held = new Map([
      [
        environmentId,
        hold(answer({ trackers: [tracker({ configured: false })], entries: [linearRow] })),
      ],
    ]);
    expect(issueFilterScopes(held, [])).toEqual([]);
  });

  it("offers only the chosen project's repository when a project filter is on", () => {
    const github = tracker({ tracker: "github" as IssueTrackerKind, host: "github.com" });
    const repository = (name: string) => ({
      canonicalKey: `github.com/acme/${name}`,
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: `https://github.com/acme/${name}.git`,
      },
      provider: "github",
      owner: "acme",
      name,
    });
    const projects = [
      {
        id: api,
        environmentId,
        title: "api",
        workspaceRoot: "/w/api",
        repositoryIdentity: repository("api"),
      },
      {
        id: "web" as ProjectId,
        environmentId,
        title: "web",
        workspaceRoot: "/w/web",
        repositoryIdentity: repository("web"),
      },
    ] as unknown as Parameters<typeof issueFilterScopes>[1];
    const held = new Map([[environmentId, hold(answer({ trackers: [github], scopes: [] }))]]);
    expect(
      issueFilterScopes(held, projects, { environmentId, projectId: "web" as ProjectId }).map(
        (scope) => scope.input.scope,
      ),
    ).toEqual(["acme/web"]);
    expect(issueFilterScopes(held, projects).map((scope) => scope.input.scope)).toEqual([
      "acme/api",
      "acme/web",
    ]);
  });
});

describe("groupIssues", () => {
  it("lists an issue once when two environments hold the same repository", () => {
    const github = {
      tracker: "github",
      host: "github.com",
      projectCount: 1,
      capabilities: { labels: true, assignees: true },
      configured: true,
      detail: null,
    } as IssueTrackerSummary;
    const page = answer({
      trackers: [github],
      entries: [entry({ key: "1" }), entry({ key: "2" })],
    });
    const held = holdIssuePages(
      [
        [environmentId, page],
        [
          "env-2" as EnvironmentId,
          answer({
            ...page,
            entries: page.entries.map((row) => ({ ...row, projectId: "other" as ProjectId })),
          }),
        ],
      ],
      new Map(),
    );
    const [group] = groupIssues(held, "", []);
    expect(group!.rows.map((row) => row.displayKey)).toEqual(["#1", "#2"]);
  });

  it("keeps same-keyed issues from two Linear workspaces apart", () => {
    const linear = {
      tracker: "linear",
      host: "linear.app",
      projectCount: 1,
      capabilities: { labels: true, assignees: true },
      configured: true,
      detail: null,
    } as IssueTrackerSummary;
    const inWorkspace = (workspace: string) =>
      answer({
        trackers: [linear],
        entries: [
          entry({
            tracker: "linear" as IssueTrackerKind,
            host: "linear.app",
            scope: "ENG",
            key: "ENG-1",
            url: `https://linear.app/${workspace}/issue/ENG-1`,
          }),
        ],
      });
    const held = holdIssuePages(
      [
        [environmentId, inWorkspace("acme")],
        ["env-2" as EnvironmentId, inWorkspace("globex")],
      ],
      new Map(),
    );
    const [group] = groupIssues(held, "", []);
    expect(group!.rows.map((row) => row.url)).toEqual([
      "https://linear.app/acme/issue/ENG-1",
      "https://linear.app/globex/issue/ENG-1",
    ]);
  });
});
