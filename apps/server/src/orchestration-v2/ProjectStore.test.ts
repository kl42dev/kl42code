import { assert, it } from "@effect/vitest";
import { EventId, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";

it.layer(ProjectStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)))(
  "ProjectStoreV2",
  (it) => {
    it.effect("stores a model selection without options as JSON without an options key", () =>
      Effect.gen(function* () {
        const projects = yield* ProjectStore.ProjectStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const projectId = ProjectId.make("project-null-options");
        const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
        yield* projects.apply({
          sequence: 1,
          eventId: EventId.make("event-null-options"),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: "2026-03-24T00:00:00.000Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId,
            title: "Null options project",
            workspaceRoot: "/tmp/project-null-options",
            defaultModelSelection: modelSelection,
            scripts: [],
            createdAt: "2026-03-24T00:00:00.000Z",
            updatedAt: "2026-03-24T00:00:00.000Z",
          },
        });

        const rows = yield* sql<{ readonly defaultModelSelection: string | null }>`
          SELECT default_model_selection_json AS "defaultModelSelection"
          FROM projection_projects
          WHERE project_id = ${projectId}
        `;
        assert.strictEqual(rows[0]?.defaultModelSelection, JSON.stringify(modelSelection));
        const project = Option.getOrNull(yield* projects.get(projectId));
        assert.deepStrictEqual(project?.defaultModelSelection, modelSelection);
        // Events from before tracked folders have no list.
        assert.deepStrictEqual(project?.trackedFolders, []);
      }),
    );

    it.effect("keeps pin and archive times and tracked folders across later updates", () =>
      Effect.gen(function* () {
        const projects = yield* ProjectStore.ProjectStoreV2;
        const projectId = ProjectId.make("project-organized");
        const at = "2026-03-24T00:00:00.000Z";
        const event = { aggregateKind: "project", aggregateId: projectId, occurredAt: at } as const;
        const meta = { commandId: null, causationEventId: null, correlationId: null, metadata: {} };
        const trackedFolders = [{ path: "/tmp/project-shared", name: "Shared" }];
        yield* projects.apply({
          ...event,
          ...meta,
          sequence: 1,
          eventId: EventId.make("event-organized-created"),
          type: "project.created",
          payload: {
            projectId,
            title: "Organized",
            workspaceRoot: "/tmp/project-organized",
            defaultModelSelection: null,
            scripts: [],
            createdAt: at,
            updatedAt: at,
          },
        });
        yield* projects.apply({
          ...event,
          ...meta,
          sequence: 2,
          eventId: EventId.make("event-organized-pinned"),
          type: "project.meta-updated",
          payload: { projectId, pinnedAt: at, archivedAt: at, trackedFolders, updatedAt: at },
        });
        yield* projects.apply({
          ...event,
          ...meta,
          sequence: 3,
          eventId: EventId.make("event-organized-renamed"),
          type: "project.meta-updated",
          payload: { projectId, title: "Renamed", updatedAt: at },
        });
        const project = Option.getOrNull(yield* projects.get(projectId));
        assert.strictEqual(project?.pinnedAt, at);
        assert.strictEqual(project?.archivedAt, at);
        assert.deepStrictEqual(project?.trackedFolders, trackedFolders);
      }),
    );

    it.effect(
      "keeps a project's snooze across other updates and remembers when a hand woke it",
      () =>
        Effect.gen(function* () {
          const projects = yield* ProjectStore.ProjectStoreV2;
          const projectId = ProjectId.make("project-snoozed");
          const day = (n: number) => `2026-03-${String(n).padStart(2, "0")}T00:00:00.000Z`;
          const event = (sequence: number) =>
            ({
              aggregateKind: "project",
              aggregateId: projectId,
              occurredAt: day(sequence),
              commandId: null,
              causationEventId: null,
              correlationId: null,
              metadata: {},
              sequence,
              eventId: EventId.make(`event-snoozed-${sequence}`),
            }) as const;
          yield* projects.apply({
            ...event(1),
            type: "project.created",
            payload: {
              projectId,
              title: "Snoozed",
              workspaceRoot: "/tmp/project-snoozed",
              defaultModelSelection: null,
              scripts: [],
              createdAt: day(1),
              updatedAt: day(1),
            },
          });
          const update = Effect.fn(function* (
            sequence: number,
            patch: { snoozedUntil?: string | null; snoozedAt?: string | null; title?: string },
          ) {
            yield* projects.apply({
              ...event(sequence),
              type: "project.meta-updated",
              payload: { projectId, ...patch, updatedAt: day(sequence) },
            });
            const { snoozedUntil, snoozedAt, lastSnoozeWakeAt } = Option.getOrThrow(
              yield* projects.get(projectId),
            );
            return [snoozedUntil, snoozedAt, lastSnoozeWakeAt];
          });
          // Clearing a snooze that was never set is not a wake.
          assert.deepStrictEqual(yield* update(2, { snoozedUntil: null, snoozedAt: null }), [
            null,
            null,
            null,
          ]);
          const snoozed = [day(9), day(3), null];
          assert.deepStrictEqual(
            yield* update(3, { snoozedUntil: day(9), snoozedAt: day(3) }),
            snoozed,
          );
          assert.deepStrictEqual(yield* update(4, { title: "Renamed" }), snoozed);
          assert.deepStrictEqual(yield* update(5, { snoozedUntil: null, snoozedAt: null }), [
            null,
            null,
            day(5),
          ]);
          // Repeating the clear is not another wake.
          assert.deepStrictEqual(
            (yield* update(6, { snoozedUntil: null, snoozedAt: null }))[2],
            day(5),
          );

          // [snoozed until, cleared on, remembered wake]: a late clear keeps the time it expired.
          for (const [until, clearedOn, wokeAt] of [
            [9, 9, 9],
            [12, 15, 12],
            [16, 20, 16],
          ] as const) {
            yield* update(clearedOn - 1, {
              snoozedUntil: day(until),
              snoozedAt: day(clearedOn - 1),
            });
            const cleared = yield* update(clearedOn, { snoozedUntil: null, snoozedAt: null });
            assert.deepStrictEqual(cleared, [null, null, day(wokeAt)]);
          }
          // Snoozing again keeps the last wake; clearing an older expiry never moves it back.
          assert.deepStrictEqual(yield* update(21, { snoozedUntil: day(14), snoozedAt: day(13) }), [
            day(14),
            day(13),
            day(16),
          ]);
          assert.deepStrictEqual((yield* update(22, { snoozedUntil: null }))[2], day(16));
          yield* update(23, { snoozedUntil: INDEFINITE_SNOOZE_UNTIL, snoozedAt: day(23) });
          assert.deepStrictEqual((yield* update(24, { snoozedUntil: null }))[2], day(24));
        }),
    );

    it.effect("marks a project's title as custom only once it is renamed", () =>
      Effect.gen(function* () {
        const projects = yield* ProjectStore.ProjectStoreV2;
        const projectId = ProjectId.make("project-renamed");
        const event = {
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: "2026-03-24T00:00:00.000Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
        } as const;
        const hasCustomTitle = () =>
          projects
            .getShell(projectId)
            .pipe(Effect.map((shell) => Option.getOrNull(shell)?.hasCustomTitle));
        yield* projects.apply({
          ...event,
          sequence: 1,
          eventId: EventId.make("event-renamed-created"),
          type: "project.created",
          payload: {
            projectId,
            title: "repo",
            workspaceRoot: "/tmp/repo",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-03-24T00:00:00.000Z",
            updatedAt: "2026-03-24T00:00:00.000Z",
          },
        });
        assert.strictEqual(yield* hasCustomTitle(), false);
        yield* projects.apply({
          ...event,
          sequence: 2,
          eventId: EventId.make("event-renamed-title"),
          type: "project.meta-updated",
          payload: { projectId, title: "custom repo", updatedAt: "2026-03-24T00:00:02.000Z" },
        });
        assert.strictEqual(yield* hasCustomTitle(), true);
        yield* projects.apply({
          ...event,
          sequence: 3,
          eventId: EventId.make("migration:39:project:project-renamed:baseline"),
          type: "project.created",
          payload: {
            projectId,
            title: "repo",
            workspaceRoot: "/tmp/repo",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-03-24T00:00:00.000Z",
            updatedAt: "2026-03-24T00:00:03.000Z",
          },
        });
        assert.strictEqual(yield* hasCustomTitle(), true);
        assert.strictEqual(
          Option.getOrNull(yield* projects.getShell(projectId))?.title,
          "custom repo",
        );
      }),
    );
  },
);
