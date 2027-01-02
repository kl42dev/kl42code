import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  OutboundWebhookId,
  ProjectId,
  RunId,
  ThreadId,
  type OutboundWebhookDisabledReason,
  type OutboundWebhookUpsertInput,
  type SpineEvent,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Webhooks from "./OutboundWebhookService.ts";
import * as WebhookTransport from "./webhookTransport.ts";

const startMs = Date.parse("2027-01-02T12:00:00.000Z");
const threadId = ThreadId.make("thread:hooks");
const projectId = ProjectId.make("project:hooks");

type Answer = (
  request: WebhookTransport.WebhookRequest,
) => Effect.Effect<WebhookTransport.WebhookAttempt>;
const status = (code: number, retryAfter?: string): WebhookTransport.WebhookAttempt => ({
  type: "response",
  status: code,
  retryAfter,
});

interface World {
  readonly secrets: Map<string, Uint8Array>;
  readonly requests: Array<WebhookTransport.WebhookRequest>;
  answer: Answer;
}

const makeWorld = (answer: Answer = () => Effect.succeed(status(200))): World => ({
  secrets: new Map(),
  requests: [],
  answer,
});

/** One server life with a running worker. Every life shares the database and the secrets. */
const withWebhooks = <A, E, R>(
  world: World,
  use: (webhooks: Webhooks.OutboundWebhookService["Service"]) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const webhooks = yield* Webhooks.OutboundWebhookService;
    yield* webhooks.start();
    yield* webhooks.drain;
    return yield* use(webhooks);
  }).pipe(
    Effect.provide(
      Webhooks.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ServerSecretStore.ServerSecretStore)({
              get: (name) => Effect.sync(() => Option.fromUndefinedOr(world.secrets.get(name))),
              set: (name, value) => Effect.sync(() => void world.secrets.set(name, value)),
              remove: (name) => Effect.sync(() => void world.secrets.delete(name)),
              listRecords: () =>
                Effect.sync(() => [...world.secrets.keys()].map((name) => ({ name }) as never)),
            }),
            Layer.succeed(WebhookTransport.WebhookTransport, {
              check: () => Effect.void,
              send: (request) =>
                Effect.suspend(() => {
                  world.requests.push(request);
                  return world.answer(request);
                }),
            }),
            ServerSettings.layerTest(),
            Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:hooks")),
            }),
          ),
        ),
      ),
    ),
    Effect.scoped,
  );

const layerDatabase = Layer.merge(SqlitePersistence.layerMemory, NodeCrypto.layer);

const input = (patch: Partial<OutboundWebhookUpsertInput> = {}): OutboundWebhookUpsertInput => ({
  label: "Chat",
  url: "https://hooks.example/services/T000/very-secret-token",
  scope: { type: "environment" },
  events: ["thread.idle"],
  includeSubagents: false,
  includeSnippet: false,
  ...patch,
});

const event = (id: string, patch: Partial<SpineEvent> = {}): SpineEvent => ({
  eventId: `evt_${id}`,
  event: "thread.idle",
  occurredAt: DateTime.formatIso(DateTime.makeUnsafe(startMs)),
  sequence: 7,
  environmentId: EnvironmentId.make("environment:hooks"),
  projectId,
  threadId,
  parentThreadId: null,
  runId: RunId.make("run:1"),
  title: "Fix login",
  trigger: "user",
  outcome: "completed",
  ...patch,
});

const enqueue = (
  webhooks: Webhooks.OutboundWebhookService["Service"],
  sent: SpineEvent,
  options: { readonly isSubagent?: boolean; readonly snippet?: string } = {},
) =>
  webhooks
    .enqueue({
      event: sent,
      isSubagent: options.isSubagent ?? false,
      snippet: Effect.succeed(options.snippet),
    })
    .pipe(Effect.andThen(webhooks.wake));

const seedScopes = Effect.gen(function* () {
  yield* TestClock.setTime(startMs);
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(DateTime.makeUnsafe(startMs));
  yield* sql`
    INSERT INTO projection_projects (
      project_id, title, workspace_root, scripts_json, created_at, updated_at
    ) VALUES (${projectId}, 'Hooks', '/hooks', '[]', ${now}, ${now})
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
      interaction_mode, created_at, updated_at, payload_json
    ) VALUES (
      ${threadId}, ${projectId}, 'Hooks', 'codex', 'codex', 'full-access', 'default',
      ${now}, ${now}, '{}'
    )
  `;
});

const listed = (webhooks: Webhooks.OutboundWebhookService["Service"]) =>
  webhooks.subscribe().pipe(
    Stream.runHead,
    Effect.map((first) => Option.getOrThrow(first).webhooks),
  );

describe("OutboundWebhookService", () => {
  it.effect("keeps the URL and the secret to itself after creating", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      yield* seedScopes;
      yield* withWebhooks(world, (webhooks) =>
        Effect.gen(function* () {
          const made = yield* webhooks.upsert(input());
          assert.match(made.secret ?? "", /^whsec_[A-Za-z0-9+/]{43}=$/);
          assert.match(made.webhook.id, /^whk_[0-9a-z]{26}$/);
          assert.equal(made.webhook.maskedUrl, "https://hooks.example/…oken");

          // An edit without a URL keeps the stored one and makes no secret.
          const { url: _, ...edit } = input({ id: made.webhook.id, label: "Renamed" });
          const edited = yield* webhooks.upsert(edit);
          assert.isNull(edited.secret);
          assert.equal(edited.webhook.label, "Renamed");

          const rotated = yield* webhooks.rotateSecret({ id: made.webhook.id });
          assert.notEqual(rotated.secret, made.secret);
          const shown = JSON.stringify([yield* listed(webhooks), edited]);
          assert.notInclude(shown, "very-secret");
          assert.notInclude(shown, "whsec_");

          yield* webhooks.delete({ id: made.webhook.id });
          assert.equal(world.secrets.size, 0);

          const refused = yield* Effect.flip(
            webhooks.upsert(input({ url: "https://me:pass@hooks.example/" })),
          );
          assert.equal(refused.reason, "invalid_url");
          const gone = yield* Effect.flip(
            webhooks.upsert(input({ scope: { type: "thread", threadId: ThreadId.make("gone") } })),
          );
          assert.equal(gone.reason, "scope_missing");
          assert.equal(world.secrets.size, 0);
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });

  it.effect("retries with the same id and body and a new signature", () => {
    const answers = [status(500), status(503, "60"), status(200)];
    const world = makeWorld(() => Effect.sync(() => answers.shift()!));
    return Effect.gen(function* () {
      yield* seedScopes;
      yield* withWebhooks(world, (webhooks) =>
        Effect.gen(function* () {
          const { webhook } = yield* webhooks.upsert(input());
          yield* enqueue(webhooks, event("retry"));
          // A replay of the same change adds nothing.
          yield* enqueue(webhooks, event("retry"));
          yield* webhooks.drain;
          assert.equal(world.requests.length, 1);
          yield* TestClock.adjust("6 seconds");
          yield* webhooks.drain;
          assert.equal(world.requests.length, 2);
          // The receiver asked for 60 seconds, which is longer than the next step.
          yield* TestClock.adjust("50 seconds");
          yield* webhooks.drain;
          assert.equal(world.requests.length, 2);
          yield* TestClock.adjust("10 seconds");
          yield* webhooks.drain;

          const [first, , third] = world.requests;
          assert.equal(first!.url, input().url);
          assert.deepEqual(JSON.parse(first!.body), event("retry"));
          assert.equal(third!.body, first!.body);
          assert.equal(third!.headers["webhook-id"], "evt_retry");
          assert.equal(first!.headers["webhook-timestamp"], String(startMs / 1_000));
          assert.notEqual(third!.headers["webhook-timestamp"], first!.headers["webhook-timestamp"]);
          assert.notEqual(third!.headers["webhook-signature"], first!.headers["webhook-signature"]);
          const { deliveries } = yield* webhooks.listDeliveries({ id: webhook.id });
          assert.deepInclude(deliveries[0], { state: "delivered", attempts: 3, statusCode: 200 });
          assert.equal(deliveries.length, 1);
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });

  it.effect("sends after a restart what was waiting, unless it is an hour old", () => {
    const world = makeWorld(() => Effect.never);
    return Effect.gen(function* () {
      yield* seedScopes;
      const id = yield* withWebhooks(world, (webhooks) =>
        Effect.gen(function* () {
          const { webhook } = yield* webhooks.upsert(input());
          yield* enqueue(webhooks, event("cut-off"));
          return webhook.id;
        }),
      );
      world.answer = () => Effect.succeed(status(200));
      world.requests.length = 0;
      yield* withWebhooks(world, () =>
        Effect.sync(() =>
          assert.deepEqual(
            world.requests.map(({ headers }) => headers["webhook-id"]),
            ["evt_cut-off"],
          ),
        ),
      );

      yield* withWebhooks(world, (webhooks) =>
        Effect.gen(function* () {
          yield* TestClock.adjust("61 minutes");
          yield* enqueue(webhooks, event("old"));
          yield* webhooks.drain;
          const { deliveries } = yield* webhooks.listDeliveries({ id });
          assert.deepInclude(deliveries[0], { eventId: "evt_old", state: "expired", attempts: 0 });
          assert.equal(world.requests.length, 1);
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });

  it.effect("gives up after an hour, and turns a webhook off after ten such events", () => {
    const world = makeWorld(() => Effect.succeed({ type: "error", error: "timeout" }));
    return Effect.gen(function* () {
      yield* seedScopes;
      yield* withWebhooks(world, (webhooks) =>
        Effect.gen(function* () {
          const { webhook } = yield* webhooks.upsert(input());
          for (let round = 0; round < 10; round++) {
            const occurredAt = DateTime.formatIso(yield* DateTime.now);
            yield* enqueue(webhooks, event(`dead-${round}`, { occurredAt }));
            yield* webhooks.drain;
            for (const wait of ["6 seconds", "34 seconds", "3 minutes", "12 minutes", "1 hour"]) {
              yield* TestClock.adjust(wait as "1 hour");
              yield* webhooks.drain;
            }
          }
          const [after] = yield* listed(webhooks);
          assert.deepInclude(after, { enabled: false, disabledReason: "failing" });
          assert.deepInclude(after!.lastDelivery, {
            state: "failed",
            attempts: 6,
            error: "timeout",
          });

          const { webhook: again } = yield* webhooks.setEnabled({ id: webhook.id, enabled: true });
          assert.deepInclude(again, { enabled: true, disabledReason: null });
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });

  it.effect.each([
    [status(410), 1, "gone"],
    [status(302), 1, null],
    [{ type: "error", error: "blocked_address" }, 1, null],
  ] as const)("does not retry after %o", ([answer, attempts, disabledReason]) => {
    const world = makeWorld(() => Effect.succeed(answer));
    return Effect.gen(function* () {
      yield* seedScopes;
      yield* withWebhooks(world, (webhooks) =>
        Effect.gen(function* () {
          yield* webhooks.upsert(input());
          yield* enqueue(webhooks, event("final"));
          yield* webhooks.drain;
          const [webhook] = yield* listed(webhooks);
          assert.deepInclude(webhook!.lastDelivery, { state: "failed", attempts });
          assert.equal(webhook!.disabledReason, disabledReason as OutboundWebhookDisabledReason);
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });

  it.effect("never sends unsigned: a missing secret turns the webhook off", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      yield* seedScopes;
      yield* withWebhooks(world, (webhooks) =>
        Effect.gen(function* () {
          const { webhook } = yield* webhooks.upsert(input());
          world.secrets.clear();
          yield* enqueue(webhooks, event("unsigned"));
          yield* webhooks.drain;
          assert.equal(world.requests.length, 0);
          assert.equal((yield* listed(webhooks))[0]?.disabledReason, "secret_missing");
          const refused = yield* Effect.flip(
            webhooks.setEnabled({ id: webhook.id, enabled: true }),
          );
          assert.equal(refused.reason, "secret_missing");
          // A new secret is the way back, and what waited is sent.
          yield* webhooks.rotateSecret({ id: webhook.id });
          yield* webhooks.setEnabled({ id: webhook.id, enabled: true });
          yield* webhooks.drain;
          assert.equal(world.requests.length, 1);
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });

  const other = { threadId: ThreadId.make("other"), projectId: ProjectId.make("other") };
  const scopes = {
    environment: { type: "environment" },
    project: { type: "project", projectId },
    thread: { type: "thread", threadId },
  } as const;
  it.effect.each([
    ["environment", false, {}, false, true],
    ["environment", false, other, false, true],
    ["environment", false, { event: "run.completed" }, false, false],
    ["environment", false, {}, true, false],
    ["environment", true, {}, true, true],
    ["project", false, {}, false, true],
    ["project", false, other, false, false],
    ["project", false, {}, true, false],
    ["project", true, {}, true, true],
    ["thread", false, {}, false, true],
    ["thread", false, other, false, false],
    // Someone who picks a subagent's thread asked for that subagent.
    ["thread", false, {}, true, true],
  ] as const)(
    "%s webhook (subagents: %s) for %o of a subagent: %s",
    ([scope, includeSubagents, patch, isSubagent, expected]) => {
      const world = makeWorld();
      return Effect.gen(function* () {
        yield* seedScopes;
        yield* withWebhooks(world, (webhooks) =>
          Effect.gen(function* () {
            yield* webhooks.upsert(input({ scope: scopes[scope], includeSubagents }));
            yield* enqueue(webhooks, event("scope", patch), { isSubagent });
            yield* webhooks.drain;
            assert.equal(world.requests.length, expected ? 1 : 0);
          }),
        );
      }).pipe(Effect.provide(layerDatabase));
    },
  );

  it.effect("keeps one webhook's order, and a slow receiver delays only itself", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      yield* seedScopes;
      const release = yield* Deferred.make<void>();
      const arrived = yield* Queue.unbounded<string>();
      world.answer = ({ url, headers }) =>
        Queue.offer(arrived, `${new URL(url).hostname} ${headers["webhook-id"]}`).pipe(
          Effect.andThen(url.includes("slow") ? Deferred.await(release) : Effect.void),
          Effect.as(status(200)),
        );
      yield* withWebhooks(world, (webhooks) =>
        Effect.gen(function* () {
          yield* webhooks.upsert(input({ url: "https://slow.example/hook" }));
          yield* webhooks.upsert(input({ url: "https://fast.example/hook" }));
          yield* enqueue(webhooks, event("1"));
          yield* enqueue(webhooks, event("2"));
          const first = yield* Queue.takeN(arrived, 3);
          assert.sameMembers(Array.from(first), [
            "slow.example evt_1",
            "fast.example evt_1",
            "fast.example evt_2",
          ]);
          yield* Deferred.succeed(release, undefined);
          yield* webhooks.drain;
          assert.equal(yield* Queue.take(arrived), "slow.example evt_2");
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });

  it.effect("keeps the newest 100 finished deliveries and everything that waits", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      yield* seedScopes;
      yield* withWebhooks(world, (webhooks) =>
        Effect.gen(function* () {
          yield* webhooks.upsert(input());
          for (let index = 0; index < 103; index++) {
            yield* enqueue(webhooks, event(`log-${index}`));
          }
          yield* webhooks.drain;
          world.answer = () => Effect.succeed(status(500));
          yield* enqueue(webhooks, event("waiting-1"));
          yield* enqueue(webhooks, event("waiting-2"));
          yield* webhooks.drain;
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(
            yield* sql`
              SELECT state, COUNT(*) AS count FROM outbound_webhook_deliveries
              GROUP BY state ORDER BY state
            `,
            [
              { state: "delivered", count: 100 },
              { state: "pending", count: 2 },
            ],
          );
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });

  it.effect("adds the reply only where it was asked for", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      yield* seedScopes;
      yield* withWebhooks(world, (webhooks) =>
        Effect.gen(function* () {
          yield* webhooks.upsert(input({ url: "https://plain.example/hook" }));
          yield* webhooks.upsert(
            input({ url: "https://snippet.example/hook", includeSnippet: true }),
          );
          yield* enqueue(webhooks, event("reply"), { snippet: "All green." });
          yield* webhooks.drain;
          const bodyFor = (host: string) =>
            JSON.parse(world.requests.find(({ url }) => url.includes(host))!.body);
          assert.notProperty(bodyFor("plain"), "snippet");
          assert.equal(bodyFor("snippet").snippet, "All green.");
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });

  it.effect("follows its thread: off while archived, gone when deleted", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      yield* seedScopes;
      yield* withWebhooks(world, (webhooks) =>
        Effect.gen(function* () {
          const scope = scopes.thread;
          const on = yield* webhooks.upsert(input({ scope }));
          const off = yield* webhooks.upsert(input({ scope, label: "Off" }));
          const everything = yield* webhooks.upsert(input());
          yield* webhooks.setEnabled({ id: off.webhook.id, enabled: false });
          const reasons = Effect.map(listed(webhooks), (all) =>
            Object.fromEntries(all.map(({ id, disabledReason }) => [id, disabledReason])),
          );
          yield* webhooks.setThreadArchived(threadId, true);
          assert.deepEqual(yield* reasons, {
            [on.webhook.id]: "thread_archived",
            [off.webhook.id]: "user",
            [everything.webhook.id]: null,
          });
          yield* webhooks.setThreadArchived(threadId, false);
          assert.deepEqual(yield* reasons, {
            [on.webhook.id]: null,
            [off.webhook.id]: "user",
            [everything.webhook.id]: null,
          });
          // A retry that became due while archived wakes the worker as soon as the thread returns.
          yield* webhooks.setEnabled({ id: everything.webhook.id, enabled: false });
          world.answer = () => Effect.succeed(status(500));
          yield* enqueue(webhooks, event("retry-archived"), { threadId });
          yield* webhooks.drain;
          assert.equal(world.requests.length, 1);
          yield* webhooks.setThreadArchived(threadId, true);
          yield* TestClock.adjust("6 seconds");
          yield* webhooks.drain;
          assert.equal(world.requests.length, 1);
          const retried = yield* Deferred.make<void>();
          world.answer = () => Deferred.succeed(retried, undefined).pipe(Effect.as(status(200)));
          yield* webhooks.setThreadArchived(threadId, false);
          yield* Deferred.await(retried);
          assert.equal(world.requests.length, 2);
          yield* webhooks.deleteForThread(threadId);
          assert.deepEqual(
            (yield* listed(webhooks)).map(({ id }) => id),
            [everything.webhook.id],
          );
          assert.equal(world.secrets.size, 1);

          // A project's deletion removes only rows.
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DELETE FROM outbound_webhooks`;
          world.secrets.set("another-feature", new Uint8Array(1));
          yield* webhooks.removeOrphanedSecrets;
          assert.deepEqual([...world.secrets.keys()], ["another-feature"]);
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });

  it.effect("sends a signed test without keeping a record, also while disabled", () => {
    const world = makeWorld(() => Effect.succeed(status(404)));
    return Effect.gen(function* () {
      yield* seedScopes;
      yield* withWebhooks(world, (webhooks) =>
        Effect.gen(function* () {
          const { webhook } = yield* webhooks.upsert(input());
          yield* webhooks.setEnabled({ id: webhook.id, enabled: false });
          const result = yield* webhooks.test({ id: webhook.id });
          assert.deepInclude(result, { delivered: false, statusCode: 404, error: "http_status" });
          assert.deepInclude(JSON.parse(world.requests[0]!.body), { event: "webhook.test" });
          assert.match(world.requests[0]!.headers["webhook-signature"]!, /^v1,/);
          assert.deepEqual((yield* webhooks.listDeliveries({ id: webhook.id })).deliveries, []);
          const missing = yield* Effect.flip(
            webhooks.test({ id: OutboundWebhookId.make("whk_none") }),
          );
          assert.equal(missing.reason, "not_found");
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });
});
