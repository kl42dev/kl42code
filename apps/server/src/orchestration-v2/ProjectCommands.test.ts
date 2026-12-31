import { assert, describe, it } from "@effect/vitest";
import { CommandId, EventId, ProjectId, type ProjectScript } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";

import {
  planProjectCommand,
  type ProjectCommand,
  type ProjectCommandState,
} from "./ProjectCommands.ts";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import type { ProjectRow } from "./ProjectStore.ts";

const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const projectId = ProjectId.make("project-scripts");

const row = (overrides: Partial<ProjectRow> = {}): ProjectRow => ({
  projectId,
  title: "Scripts",
  workspaceRoot: "/tmp/scripts",
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  hasCustomTitle: false,
  autoPull: false,
  faviconPath: null,
  projectIcon: null,
  scripts: [],
  trackedFolders: [],
  pinnedAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  lastSnoozeWakeAt: null,
  archivedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
  ...overrides,
});

const script = (id: string): ProjectScript => ({
  id,
  name: "Install dependencies",
  command: "vp i",
  icon: "configure",
  runOnWorktreeCreate: false,
});

const plan = (command: ProjectCommand, state: Partial<ProjectCommandState> = {}) =>
  planProjectCommand({
    command,
    state: { project: undefined, workspaceOwner: undefined, ...state },
    eventId: EventId.make("event:planned"),
    now,
  });

const payloadOf = (result: ReturnType<typeof plan>) => {
  assert.isTrue(Result.isSuccess(result));
  return Result.getOrThrow(result).payload as Record<string, unknown>;
};

const failureOf = (result: ReturnType<typeof plan>) => {
  assert.isTrue(Result.isFailure(result));
  return Result.isFailure(result) ? result.failure : assert.fail("expected a rejection");
};

describe("planProjectCommand", () => {
  it("keeps legacy scripts editable and removable while rejecting new invalid ones", () => {
    const legacy = script("install-javascript-dependencies");
    const withLegacy = (scripts: ReadonlyArray<ProjectScript>) =>
      plan(
        {
          type: "project.meta.update",
          commandId: CommandId.make("cmd-repair-script"),
          projectId,
          scripts,
        },
        { project: row({ scripts: [legacy] }) },
      );
    for (const scripts of [[{ ...legacy, command: "vp install" }, script("lint")], []]) {
      assert.deepEqual(payloadOf(withLegacy(scripts)).scripts, scripts);
    }
    assert.equal(
      failureOf(withLegacy([legacy, script("another.invalid.id")]))._tag,
      "ProjectCommandInvariantError",
    );
  });

  it("keeps the first pin and archive time, and clears both on undo", () => {
    const earlier = "2025-12-01T00:00:00.000Z";
    const update = (project: ProjectRow, change: { pinned?: boolean; archived?: boolean }) =>
      payloadOf(
        plan(
          {
            type: "project.meta.update",
            commandId: CommandId.make("cmd-organize"),
            projectId,
            ...change,
          },
          { project },
        ),
      );
    assert.deepInclude(update(row(), { pinned: true, archived: true }), {
      pinnedAt: "2026-01-01T00:00:00.000Z",
      archivedAt: "2026-01-01T00:00:00.000Z",
    });
    const organized = row({ pinnedAt: earlier, archivedAt: earlier });
    assert.deepInclude(update(organized, { pinned: true, archived: true }), {
      pinnedAt: earlier,
      archivedAt: earlier,
    });
    assert.deepInclude(update(organized, { pinned: false, archived: false }), {
      pinnedAt: null,
      archivedAt: null,
    });
    const untouched = update(organized, {});
    assert.notProperty(untouched, "pinnedAt");
    assert.notProperty(untouched, "archivedAt");
  });

  it("snoozes until a future time, restamps each snooze, and clears both fields on wake", () => {
    const snooze = (project: ProjectRow, snoozedUntil?: string | null) =>
      plan(
        {
          type: "project.meta.update",
          commandId: CommandId.make("cmd-snooze"),
          projectId,
          ...(snoozedUntil === undefined ? {} : { snoozedUntil }),
        },
        { project },
      );
    const snoozed = row({
      snoozedUntil: "2026-01-02T00:00:00.000Z",
      snoozedAt: "2025-12-31T00:00:00.000Z",
    });
    for (const snoozedUntil of ["2026-01-03T00:00:00.000Z", INDEFINITE_SNOOZE_UNTIL]) {
      assert.deepInclude(payloadOf(snooze(snoozed, snoozedUntil)), {
        snoozedUntil,
        snoozedAt: "2026-01-01T00:00:00.000Z",
      });
    }
    assert.deepInclude(payloadOf(snooze(snoozed, null)), { snoozedUntil: null, snoozedAt: null });
    assert.notProperty(payloadOf(snooze(snoozed)), "snoozedUntil");
    assert.notProperty(payloadOf(snooze(snoozed)), "snoozedAt");
    assert.deepInclude(payloadOf(snooze(row(), "2026-01-03T02:30:00+02:30")), {
      snoozedUntil: "2026-01-03T00:00:00.000Z",
    });
    for (const rejected of [
      "2026-01-01T00:00:00.000Z",
      "2025-12-31T00:00:00.000Z",
      "2026-01-01T01:00:00+02:00",
      "2099",
      "2099-02-31T12:00:00Z",
      "2099-01-01T10:00:00",
    ]) {
      assert.equal(failureOf(snooze(row(), rejected))._tag, "ProjectCommandInvariantError");
    }
  });

  it("records tracked folders on create and replaces them on update", () => {
    const trackedFolders = [{ path: "/tmp/shared", name: "Shared" }];
    const create = (folders?: typeof trackedFolders) =>
      payloadOf(
        plan({
          type: "project.create",
          commandId: CommandId.make("cmd-create-tracked"),
          projectId,
          title: "Tracked",
          workspaceRoot: "/tmp/scripts",
          ...(folders === undefined ? {} : { trackedFolders: folders }),
        }),
      );
    const update = (folders?: typeof trackedFolders) =>
      payloadOf(
        plan(
          {
            type: "project.meta.update",
            commandId: CommandId.make("cmd-update-tracked"),
            projectId,
            ...(folders === undefined ? {} : { trackedFolders: folders }),
          },
          { project: row({ trackedFolders }) },
        ),
      );
    assert.deepEqual(create(trackedFolders).trackedFolders, trackedFolders);
    assert.notProperty(create(), "trackedFolders");
    assert.deepEqual(update([]).trackedFolders, []);
    assert.notProperty(update(), "trackedFolders");
  });

  it("rejects a workspace root held by another active project", () => {
    const owner = row({
      projectId: ProjectId.make("project-existing"),
      workspaceRoot: "/tmp/project",
    });
    const create = failureOf(
      plan(
        {
          type: "project.create",
          commandId: CommandId.make("cmd-duplicate-root"),
          projectId: ProjectId.make("project-duplicate-root"),
          title: "Duplicate",
          workspaceRoot: "/tmp/project",
        },
        { workspaceOwner: owner },
      ),
    );
    assert.equal(create._tag, "ProjectWorkspaceConflictError");
    assert.equal(
      create.message,
      "Active project 'project-existing' already exists for workspace root '/tmp/project'.",
    );
    const move = failureOf(
      plan(
        {
          type: "project.meta.update",
          commandId: CommandId.make("cmd-move-root"),
          projectId,
          workspaceRoot: "/tmp/project",
        },
        { project: row(), workspaceOwner: owner },
      ),
    );
    assert.equal(move._tag, "ProjectWorkspaceConflictError");
  });

  it("requires the project to exist, and to be absent on create", () => {
    const create: ProjectCommand = {
      type: "project.create",
      commandId: CommandId.make("cmd-create-twice"),
      projectId,
      title: "Twice",
      workspaceRoot: "/tmp/twice",
    };
    assert.include(failureOf(plan(create, { project: row() })).message, "cannot be created twice");
    const deleted = row({ deletedAt: "2026-01-01T00:00:00.000Z" });
    assert.include(
      failureOf(plan(create, { project: deleted })).message,
      "cannot be created twice",
    );
    for (const command of [
      { type: "project.meta.update", commandId: CommandId.make("cmd-missing"), projectId },
      { type: "project.delete", commandId: CommandId.make("cmd-missing"), projectId },
    ] as const) {
      for (const project of [undefined, deleted]) {
        assert.equal(
          failureOf(plan(command, { project }))._tag,
          "ProjectCommandMissingProjectError",
        );
      }
    }
  });
});
