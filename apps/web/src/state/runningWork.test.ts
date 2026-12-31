import {
  DEFAULT_SERVER_SETTINGS,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  type TerminalSummary,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { listRunningWork } from "./runningWork";

const STARTED = 1_800_000_000_000;
const PROJECT = ProjectId.make("project");
const CODEX = ProviderInstanceId.make("codex");

function thread(id: string, overrides: Partial<OrchestrationV2ThreadShell> = {}) {
  return {
    id: ThreadId.make(id),
    title: id,
    projectId: PROJECT,
    providerInstanceId: CODEX,
    status: "running",
    activityRunStatus: "running",
    activityRunStartedAt: DateTime.makeUnsafe(STARTED),
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    archivedAt: null,
    settledOverride: null,
    ...overrides,
  } as OrchestrationV2ThreadShell;
}

const idle = { status: "completed", activityRunStatus: null } as const;
const request = (blocking: boolean) => ({
  id: RuntimeRequestId.make("request"),
  kind: "command" as const,
  createdAt: DateTime.makeUnsafe(STARTED),
  blocking,
});

const list = (
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  { continues = true, terminals = [] as ReadonlyArray<TerminalSummary> } = {},
) =>
  listRunningWork({
    threads,
    projects: [{ id: PROJECT, title: "T3" }],
    providers: [{ instanceId: CODEX, driver: ProviderDriverKind.make("codex") }],
    terminals,
    now: DateTime.makeUnsafe(STARTED),
    settings: { ...DEFAULT_SERVER_SETTINGS, continueThreadsAfterServerUpdate: continues },
  });

describe("listRunningWork", () => {
  it("names the thread, project, provider and start of each run", () => {
    expect(list([thread("Fix login")])).toEqual([
      {
        key: "Fix login",
        kind: "thread",
        title: "Fix login",
        project: "T3",
        provider: "Codex",
        startedAt: STARTED,
        resumes: true,
      },
    ]);
  });

  it("leaves out threads a restart does not cut short", () => {
    expect(
      list([
        thread("idle", idle),
        thread("queued", { status: "queued", activityRunStatus: null }),
        thread("async question", { ...idle, pendingRuntimeRequest: request(false) }),
      ]),
    ).toEqual([]);
  });

  it("promises to resume only what the server resumes", () => {
    const resumes = (overrides: Partial<OrchestrationV2ThreadShell>, continues = true) =>
      list([thread("t", overrides)], { continues }).map((item) => [item.kind, item.resumes]);
    expect(resumes({})).toEqual([["thread", true]]);
    expect(resumes({}, false)).toEqual([["thread", false]]);
    expect(resumes({ pendingRuntimeRequest: request(true) })).toEqual([["thread", false]]);
    expect(resumes({ settledOverride: "settled" })).toEqual([["thread", false]]);
    expect(resumes({ snoozedUntil: DateTime.makeUnsafe(STARTED + 1) })).toEqual([
      ["thread", false],
    ]);
    // An expired snooze no longer holds the thread back.
    expect(resumes({ snoozedUntil: DateTime.makeUnsafe(STARTED - 1) })).toEqual([["thread", true]]);
    expect(
      resumes({
        ...idle,
        pendingBackgroundTasks: [{ taskId: "1", kind: "command", description: "vp build" }],
      } as Partial<OrchestrationV2ThreadShell>),
    ).toEqual([["background", false]]);
  });

  it("lists terminals only while a command runs in them", () => {
    const terminal = (terminalId: string, hasRunningSubprocess: boolean) =>
      ({
        threadId: "Fix login",
        terminalId,
        label: terminalId,
        hasRunningSubprocess,
      }) as TerminalSummary;
    expect(
      list([thread("Fix login", idle)], {
        terminals: [terminal("vp run dev", true), terminal("zsh", false)],
      }),
    ).toMatchObject([{ kind: "terminal", title: "vp run dev", project: "T3", resumes: false }]);
  });
});
