import {
  OUTBOUND_WEBHOOK_MAX_COUNT,
  OutboundWebhookDeliveryError,
  OutboundWebhookDisabledReason,
  OutboundWebhookError,
  OutboundWebhookId,
  ProjectId,
  SpineEventType,
  ThreadId,
  type OutboundWebhook,
  type OutboundWebhookDelivery,
  type OutboundWebhookDeliveryState,
  type OutboundWebhookIdInput,
  type OutboundWebhookListDeliveriesResult,
  type OutboundWebhookListResult,
  type OutboundWebhookMutationResult,
  type OutboundWebhookScope,
  type OutboundWebhookSecretResult,
  type OutboundWebhookSetEnabledInput,
  type OutboundWebhookTestResult,
  type OutboundWebhookUpsertInput,
  type SpineEvent,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { formatSigningSecret, signedHeaders } from "./webhookSigning.ts";
import * as WebhookTransport from "./webhookTransport.ts";

const SECRET_NAME_PREFIX = "outbound-webhook-signing-";
const secretName = (id: string) => `${SECRET_NAME_PREFIX}${id}`;

/** An event nobody accepted for this long is old news. */
const DELIVERY_TTL = Duration.hours(1);
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000, 3_600_000];
/** The last attempt is due at the deadline itself, so it may start a little after it. */
const DEADLINE_GRACE_MS = 60_000;
const MAX_CONCURRENT_WEBHOOKS = 4;
const MAX_FAILED_IN_A_ROW = 10;
const KEPT_FINISHED_DELIVERIES = 100;

interface WebhookRow {
  readonly webhook_id: string;
  readonly label: string;
  readonly url: string;
  readonly scope: OutboundWebhookScope["type"];
  readonly project_id: string | null;
  readonly thread_id: string | null;
  readonly events_json: string;
  readonly include_subagents: number;
  readonly include_snippet: number;
  readonly enabled: number;
  readonly disabled_reason: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface DeliveryRow {
  readonly delivery_id: number;
  readonly webhook_id: string;
  readonly event_id: string;
  readonly event: string;
  readonly state: OutboundWebhookDeliveryState;
  readonly attempts: number;
  readonly next_attempt_at: string | null;
  readonly status_code: number | null;
  readonly error: string | null;
  readonly created_at: string;
  readonly finished_at: string | null;
}

interface DueRow {
  readonly delivery_id: number;
  readonly webhook_id: string;
  readonly url: string;
  readonly event_id: string;
  readonly body: string;
  readonly attempts: number;
  readonly next_attempt_at: string;
  readonly expires_at: string;
}

const EventsJson = Schema.fromJsonString(Schema.Array(SpineEventType));
const encodeEvents = Schema.encodeSync(EventsJson);
const decodeEvents = Schema.decodeUnknownOption(EventsJson);
const encodeBody = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
/** A row can hold a name that a newer server wrote; `decodeEvents` then reads none of them. */
const eventsOf = (row: WebhookRow): ReadonlyArray<SpineEventType> =>
  Option.getOrElse(decodeEvents(row.events_json), () => []);
const decodeDisabledReason = Schema.decodeUnknownOption(OutboundWebhookDisabledReason);
const decodeDeliveryError = Schema.decodeUnknownOption(OutboundWebhookDeliveryError);

/** Names the receiver without its credential, which is usually in the path or the query. */
function maskWebhookUrl(value: string): string {
  const url = new URL(value);
  const rest = value.slice(value.indexOf(url.host) + url.host.length);
  if (rest === "" || rest === "/") return `${url.protocol}//${url.host}`;
  return `${url.protocol}//${url.host}/…${rest.length >= 12 ? rest.slice(-4) : ""}`;
}

const scopeOf = (row: WebhookRow): OutboundWebhookScope => {
  switch (row.scope) {
    case "environment":
      return { type: "environment" };
    case "project":
      return { type: "project", projectId: ProjectId.make(row.project_id!) };
    case "thread":
      return { type: "thread", threadId: ThreadId.make(row.thread_id!) };
  }
};

const deliveryOf = (row: DeliveryRow): OutboundWebhookDelivery => ({
  eventId: row.event_id,
  event: row.event,
  state: row.state,
  attempts: row.attempts,
  nextAttemptAt: row.next_attempt_at,
  statusCode: row.status_code,
  error: Option.getOrNull(decodeDeliveryError(row.error)),
  createdAt: row.created_at,
  finishedAt: row.finished_at,
});

const webhookOf = (row: WebhookRow, lastDelivery: DeliveryRow | undefined): OutboundWebhook => ({
  id: OutboundWebhookId.make(row.webhook_id),
  label: row.label,
  maskedUrl: maskWebhookUrl(row.url),
  scope: scopeOf(row),
  events: eventsOf(row),
  includeSubagents: row.include_subagents === 1,
  includeSnippet: row.include_snippet === 1,
  enabled: row.enabled === 1,
  disabledReason: Option.getOrNull(decodeDisabledReason(row.disabled_reason)),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  lastDelivery: lastDelivery === undefined ? null : deliveryOf(lastDelivery),
});

const parseUrl = (value: string) => {
  const url = URL.parse(value);
  return url !== null &&
    (url.protocol === "https:" || url.protocol === "http:") &&
    url.username === "" &&
    url.password === ""
    ? url
    : undefined;
};

const addressError = (rejection: WebhookTransport.WebhookAddressRejected) =>
  new OutboundWebhookError({
    reason: (
      {
        unresolved: "unresolved_host",
        plaintext: "plaintext_not_allowed",
        loopback: "loopback_blocked",
        private: "address_blocked",
        link_local: "invalid_url",
      } as const
    )[rejection.reason],
    message: rejection.message,
  });

const storageError = (cause: unknown) =>
  new OutboundWebhookError({
    reason: "storage",
    message: "Could not read or save webhooks.",
    cause,
  });

const secretStoreError = (cause: unknown) =>
  new OutboundWebhookError({
    reason: "secret_store",
    message: "Could not read or save the webhook's signing secret.",
    cause,
  });

const secretMissing = () =>
  new OutboundWebhookError({
    reason: "secret_missing",
    message: "This webhook has no signing secret. Create a new one first.",
  });

const isWebhookError = Schema.is(OutboundWebhookError);
const mapStorage = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => (isWebhookError(cause) ? cause : storageError(cause))));

/** Delay seconds or an HTTP date, as milliseconds from `nowMs`. */
const retryAfterMs = (value: string | undefined, nowMs: number): number => {
  if (value === undefined) return 0;
  const delay = /^\d+$/.test(value.trim()) ? Number(value) * 1_000 : Date.parse(value) - nowMs;
  return Number.isFinite(delay) ? Math.max(0, delay) : 0;
};

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

/** What a thread event needs from its caller to be matched and written. */
export interface EnqueueInput {
  readonly event: SpineEvent;
  readonly isSubagent: boolean;
  /** Read only when a matching webhook asked for it. */
  readonly snippet: Effect.Effect<string | undefined>;
}

export class OutboundWebhookService extends Context.Service<
  OutboundWebhookService,
  {
    readonly subscribe: () => Stream.Stream<OutboundWebhookListResult, OutboundWebhookError>;
    readonly listDeliveries: (
      input: OutboundWebhookIdInput,
    ) => Effect.Effect<OutboundWebhookListDeliveriesResult, OutboundWebhookError>;
    readonly upsert: (
      input: OutboundWebhookUpsertInput,
    ) => Effect.Effect<OutboundWebhookSecretResult, OutboundWebhookError>;
    readonly setEnabled: (
      input: OutboundWebhookSetEnabledInput,
    ) => Effect.Effect<OutboundWebhookMutationResult, OutboundWebhookError>;
    readonly delete: (
      input: OutboundWebhookIdInput,
    ) => Effect.Effect<{ readonly id: OutboundWebhookId }, OutboundWebhookError>;
    readonly rotateSecret: (
      input: OutboundWebhookIdInput,
    ) => Effect.Effect<OutboundWebhookSecretResult, OutboundWebhookError>;
    /** Sends one `webhook.test` now, also for a disabled webhook, and keeps no record of it. */
    readonly test: (
      input: OutboundWebhookIdInput,
    ) => Effect.Effect<OutboundWebhookTestResult, OutboundWebhookError>;
    /** Writes a delivery per matching webhook in the caller's transaction. Call `wake` after it. */
    readonly enqueue: (input: EnqueueInput) => Effect.Effect<void, SqlError.SqlError>;
    readonly wake: Effect.Effect<void>;
    readonly deleteForThread: (threadId: ThreadId) => Effect.Effect<void, OutboundWebhookError>;
    /** Turns a thread's webhooks off while it is archived, and back on if that is why they were. */
    readonly setThreadArchived: (
      threadId: ThreadId,
      archived: boolean,
    ) => Effect.Effect<void, OutboundWebhookError>;
    /** Removes signing secrets whose webhook is gone, as a project's deletion leaves them. */
    readonly removeOrphanedSecrets: Effect.Effect<void>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Returns once nothing is due or being sent. Needs a started worker. */
    readonly drain: Effect.Effect<void>;
  }
>()("t3/outboundWebhooks/OutboundWebhookService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const settings = yield* ServerSettings.ServerSettingsService;
  const transport = yield* WebhookTransport.WebhookTransport;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const random = yield* SecureRandom.SecureRandom;
  const mac = yield* Mac.Mac;
  const changes = yield* PubSub.sliding<void>(1);
  const wakes = yield* Queue.sliding<void>(1);
  const drains: Array<Deferred.Deferred<void>> = [];
  // A secret exists before its row, so removing orphans must not run between the two writes.
  const secretWrites = yield* Semaphore.make(1);

  const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);
  const wake = Queue.offer(wakes, undefined).pipe(Effect.asVoid);

  const list = Effect.fn("OutboundWebhookService.list")(function* () {
    const rows =
      yield* sql<WebhookRow>`SELECT * FROM outbound_webhooks ORDER BY created_at, webhook_id`;
    const latest = yield* sql<DeliveryRow>`
      SELECT delivery.* FROM outbound_webhooks AS webhook
      JOIN outbound_webhook_deliveries AS delivery ON delivery.delivery_id = (
        SELECT MAX(delivery_id) FROM outbound_webhook_deliveries
        WHERE webhook_id = webhook.webhook_id
      )
    `;
    const latestById = new Map(latest.map((row) => [row.webhook_id, row]));
    return { webhooks: rows.map((row) => webhookOf(row, latestById.get(row.webhook_id))) };
  }, mapStorage);

  const findRow = Effect.fn("OutboundWebhookService.find")(function* (id: OutboundWebhookId) {
    const [row] = yield* sql<WebhookRow>`SELECT * FROM outbound_webhooks WHERE webhook_id = ${id}`;
    if (row !== undefined) return row;
    return yield* new OutboundWebhookError({
      reason: "not_found",
      message: "This webhook no longer exists.",
    });
  }, mapStorage);

  const findWebhook = Effect.fn("OutboundWebhookService.findWebhook")(function* (
    id: OutboundWebhookId,
  ) {
    const row = yield* findRow(id);
    const [last] = yield* sql<DeliveryRow>`
      SELECT * FROM outbound_webhook_deliveries WHERE webhook_id = ${id}
      ORDER BY delivery_id DESC LIMIT 1
    `;
    return webhookOf(row, last);
  }, mapStorage);

  const requireScope = Effect.fn("OutboundWebhookService.requireScope")(function* (
    scope: OutboundWebhookScope,
  ) {
    if (scope.type === "environment") return;
    const found =
      scope.type === "project"
        ? yield* sql`
            SELECT 1 FROM projection_projects
            WHERE project_id = ${scope.projectId} AND deleted_at IS NULL
          `
        : yield* sql`
            SELECT 1 FROM orchestration_v2_projection_threads
            WHERE thread_id = ${scope.threadId} AND deleted_at IS NULL AND archived_at IS NULL
          `;
    if (found.length > 0) return;
    return yield* new OutboundWebhookError({
      reason: "scope_missing",
      message: `This ${scope.type} no longer exists, or it is archived.`,
    });
  }, mapStorage);

  const network = settings.getSettings.pipe(
    Effect.map((current) => current.outboundWebhookNetwork),
    Effect.mapError(storageError),
  );

  const requireUrl = Effect.fn("OutboundWebhookService.requireUrl")(function* (value: string) {
    const url = parseUrl(value);
    if (url === undefined) {
      return yield* new OutboundWebhookError({
        reason: "invalid_url",
        message: "Enter an http or https URL without a user name or password.",
      });
    }
    yield* transport.check(url, yield* network).pipe(Effect.mapError(addressError));
    return url.href;
  });

  const writeSecret = Effect.fn("OutboundWebhookService.writeSecret")(function* (
    id: OutboundWebhookId,
  ) {
    const key = yield* random.randomBytes(32);
    yield* secrets.set(secretName(id), key).pipe(Effect.mapError(secretStoreError));
    return formatSigningSecret(key);
  });

  const removeSecret = (id: string) =>
    secrets
      .remove(secretName(id))
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("A webhook's signing secret was not removed", { webhookId: id, cause }),
        ),
      );

  const upsert: OutboundWebhookService["Service"]["upsert"] = Effect.fn(
    "OutboundWebhookService.upsert",
  )(function* (input) {
    yield* requireScope(input.scope);
    const url = input.url === undefined ? undefined : yield* requireUrl(input.url);
    const now = DateTime.formatIso(yield* DateTime.now);
    const values = {
      label: input.label,
      scope: input.scope.type,
      project_id: input.scope.type === "project" ? input.scope.projectId : null,
      thread_id: input.scope.type === "thread" ? input.scope.threadId : null,
      events_json: encodeEvents(input.events),
      include_subagents: input.includeSubagents ? 1 : 0,
      include_snippet: input.includeSnippet ? 1 : 0,
      updated_at: now,
    };
    if (input.id !== undefined) {
      yield* findRow(input.id);
      yield* sql`
        UPDATE outbound_webhooks SET ${sql.update(url === undefined ? values : { ...values, url })}
        WHERE webhook_id = ${input.id}
      `.pipe(Effect.mapError(storageError));
      yield* notifyChanged;
      return { webhook: yield* findWebhook(input.id), secret: null };
    }
    if (url === undefined) {
      return yield* new OutboundWebhookError({
        reason: "invalid_url",
        message: "A new webhook needs a URL.",
      });
    }
    const id = OutboundWebhookId.make(`whk_${(yield* random.ulid).toLowerCase()}`);
    const secret = yield* secretWrites.withPermits(1)(
      Effect.gen(function* () {
        const [total] = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM outbound_webhooks
        `;
        if ((total?.count ?? 0) >= OUTBOUND_WEBHOOK_MAX_COUNT) {
          return yield* new OutboundWebhookError({
            reason: "limit_reached",
            message: `An environment can have at most ${OUTBOUND_WEBHOOK_MAX_COUNT} webhooks.`,
          });
        }
        const created = yield* writeSecret(id);
        yield* sql`
          INSERT INTO outbound_webhooks ${sql.insert({
            ...values,
            webhook_id: id,
            url,
            created_at: now,
          })}
        `.pipe(Effect.onError(() => removeSecret(id)));
        return created;
      }).pipe(mapStorage),
    );
    yield* notifyChanged;
    return { webhook: yield* findWebhook(id), secret };
  });

  const disable = (id: string, reason: OutboundWebhookDisabledReason) =>
    sql`
      UPDATE outbound_webhooks SET enabled = 0, disabled_reason = ${reason}
      WHERE webhook_id = ${id} AND enabled = 1
    `.pipe(Effect.asVoid);

  const setEnabled: OutboundWebhookService["Service"]["setEnabled"] = Effect.fn(
    "OutboundWebhookService.setEnabled",
  )(function* ({ id, enabled }) {
    const row = yield* findRow(id);
    if (enabled) {
      yield* requireScope(scopeOf(row));
      const secret = yield* secrets.get(secretName(id)).pipe(Effect.mapError(secretStoreError));
      if (Option.isNone(secret)) return yield* secretMissing();
      yield* sql`
        UPDATE outbound_webhooks SET enabled = 1, disabled_reason = NULL, failed_in_a_row = 0
        WHERE webhook_id = ${id}
      `.pipe(Effect.mapError(storageError));
      yield* wake;
    } else {
      yield* disable(id, "user").pipe(Effect.mapError(storageError));
    }
    yield* notifyChanged;
    return { webhook: yield* findWebhook(id) };
  });

  const deleteRows = Effect.fn("OutboundWebhookService.deleteRows")(function* (
    ids: ReadonlyArray<string>,
  ) {
    if (ids.length === 0) return;
    yield* sql`DELETE FROM outbound_webhooks WHERE webhook_id IN ${sql.in(ids)}`.pipe(
      Effect.mapError(storageError),
    );
    yield* Effect.forEach(ids, removeSecret, { discard: true });
    yield* notifyChanged;
  });

  const readKey = (id: string) => secrets.get(secretName(id));

  const signAndSend = Effect.fn("OutboundWebhookService.signAndSend")(function* (input: {
    readonly key: Uint8Array;
    readonly url: string;
    readonly eventId: string;
    readonly body: string;
  }) {
    const allowed = yield* network;
    const now = yield* DateTime.now;
    const headers = yield* signedHeaders({
      key: input.key,
      id: input.eventId,
      timestampSeconds: Math.floor(DateTime.toEpochMillis(now) / 1_000),
      body: input.body,
    }).pipe(Effect.provideService(Mac.Mac, mac));
    return yield* transport.send({ url: input.url, headers, body: input.body, network: allowed });
  });

  const test: OutboundWebhookService["Service"]["test"] = Effect.fn("OutboundWebhookService.test")(
    function* ({ id }) {
      const row = yield* findRow(id);
      const key = yield* readKey(id).pipe(Effect.mapError(secretStoreError));
      if (Option.isNone(key)) return yield* secretMissing();
      const startedAt = yield* DateTime.now;
      const eventId = `evt_test_${(yield* random.ulid).toLowerCase()}`;
      const [elapsed, attempt] = yield* signAndSend({
        key: key.value,
        url: row.url,
        eventId,
        body: encodeBody({
          eventId,
          event: "webhook.test",
          occurredAt: DateTime.formatIso(startedAt),
          environmentId: yield* identity.getEnvironmentId,
        }),
      }).pipe(Effect.mapError(storageError), Effect.timed);
      const status = attempt.type === "response" ? attempt.status : null;
      return {
        delivered: status !== null && status >= 200 && status < 300,
        statusCode: status,
        error: attempt.type === "error" ? attempt.error : errorOfStatus(attempt.status),
        durationMs: Math.round(Duration.toMillis(elapsed)),
      };
    },
  );

  const enqueue: OutboundWebhookService["Service"]["enqueue"] = Effect.fn(
    "OutboundWebhookService.enqueue",
  )(function* ({ event, isSubagent, snippet }) {
    const rows = yield* sql<WebhookRow>`
      SELECT * FROM outbound_webhooks
      WHERE enabled = 1 AND (
        scope = 'thread' AND thread_id = ${event.threadId}
        OR ${isSubagent ? sql`include_subagents = 1` : sql`1 = 1`} AND (
          scope = 'environment' OR scope = 'project' AND project_id = ${event.projectId}
        )
      )
    `;
    const matching = rows.filter((row) => eventsOf(row).includes(event.event));
    if (matching.length === 0) return;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const now = iso(nowMs);
    const deadlineMs = Date.parse(event.occurredAt) + Duration.toMillis(DELIVERY_TTL);
    const expired = deadlineMs < nowMs;
    const text =
      !expired && matching.some((row) => row.include_snippet === 1) ? yield* snippet : undefined;
    for (const row of matching) {
      const body =
        row.include_snippet === 1 && text !== undefined ? { ...event, snippet: text } : event;
      yield* sql`
        INSERT OR IGNORE INTO outbound_webhook_deliveries ${sql.insert({
          webhook_id: row.webhook_id,
          event_id: event.eventId,
          event: event.event,
          body: encodeBody(body),
          state: expired ? "expired" : "pending",
          next_attempt_at: expired ? null : now,
          expires_at: iso(deadlineMs),
          created_at: now,
          finished_at: expired ? now : null,
        })}
      `;
      if (expired) yield* pruneFinished(row.webhook_id);
    }
  });

  const pruneFinished = (webhookId: string) => sql`
    DELETE FROM outbound_webhook_deliveries
    WHERE webhook_id = ${webhookId} AND state <> 'pending' AND delivery_id NOT IN (
      SELECT delivery_id FROM outbound_webhook_deliveries
      WHERE webhook_id = ${webhookId} AND state <> 'pending'
      ORDER BY delivery_id DESC LIMIT ${KEPT_FINISHED_DELIVERIES}
    )
  `;

  const finish = Effect.fn("OutboundWebhookService.finish")(function* (
    row: DueRow,
    result: {
      readonly state: "delivered" | "failed" | "expired";
      readonly attempts: number;
      readonly statusCode?: number | null;
      readonly error?: OutboundWebhookDeliveryError | null;
      readonly gone?: boolean;
    },
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          UPDATE outbound_webhook_deliveries SET ${sql.update({
            state: result.state,
            attempts: result.attempts,
            next_attempt_at: null,
            finished_at: now,
            ...(result.statusCode === undefined ? {} : { status_code: result.statusCode }),
            ...(result.error === undefined ? {} : { error: result.error }),
          })} WHERE delivery_id = ${row.delivery_id}
        `;
        yield* pruneFinished(row.webhook_id);
        if (result.state === "delivered") {
          yield* sql`
            UPDATE outbound_webhooks SET failed_in_a_row = 0 WHERE webhook_id = ${row.webhook_id}
          `;
        }
        if (result.state === "failed") {
          const [webhook] = yield* sql<{ readonly failed_in_a_row: number }>`
            UPDATE outbound_webhooks SET failed_in_a_row = failed_in_a_row + 1
            WHERE webhook_id = ${row.webhook_id} RETURNING failed_in_a_row
          `;
          if (result.gone === true) yield* disable(row.webhook_id, "gone");
          else if ((webhook?.failed_in_a_row ?? 0) >= MAX_FAILED_IN_A_ROW) {
            yield* disable(row.webhook_id, "failing");
          }
        }
      }),
    );
  });

  const attemptDelivery = Effect.fn("OutboundWebhookService.attempt")(function* (row: DueRow) {
    yield* Effect.annotateCurrentSpan({ "webhook.id": row.webhook_id });
    const startedMs = DateTime.toEpochMillis(yield* DateTime.now);
    const deadlineMs = Date.parse(row.expires_at);
    // The server or the webhook was off in between.
    if (startedMs > deadlineMs + (row.attempts === 0 ? 0 : DEADLINE_GRACE_MS)) {
      return yield* finish(row, {
        state: row.attempts === 0 ? "expired" : "failed",
        attempts: row.attempts,
      });
    }
    const key = yield* readKey(row.webhook_id).pipe(Effect.result);
    if (key._tag === "Success" && Option.isNone(key.success)) {
      return yield* disable(row.webhook_id, "secret_missing");
    }
    const attempt: WebhookTransport.WebhookAttempt =
      key._tag === "Failure" || Option.isNone(key.success)
        ? { type: "error", error: "secret_unavailable" }
        : yield* signAndSend({
            key: key.success.value,
            url: row.url,
            eventId: row.event_id,
            body: row.body,
          });
    const attempts = row.attempts + 1;
    const statusCode = attempt.type === "response" ? attempt.status : null;
    const error = attempt.type === "error" ? attempt.error : errorOfStatus(attempt.status);
    if (error === null) {
      return yield* finish(row, { state: "delivered", attempts, statusCode, error });
    }
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (
      statusCode === 410 ||
      error === "redirect" ||
      error === "blocked_address" ||
      nowMs >= deadlineMs
    ) {
      return yield* finish(row, {
        state: "failed",
        attempts,
        statusCode,
        error,
        gone: statusCode === 410,
      });
    }
    const jitter = (yield* random.intBetween(900, 1_100)) / 1_000;
    const delay = Math.max(
      RETRY_DELAYS_MS[Math.min(attempts, RETRY_DELAYS_MS.length) - 1]! * jitter,
      retryAfterMs(attempt.type === "response" ? attempt.retryAfter : undefined, nowMs),
    );
    yield* sql`
      UPDATE outbound_webhook_deliveries SET ${sql.update({
        attempts,
        status_code: statusCode,
        error,
        next_attempt_at: iso(Math.min(nowMs + delay, deadlineMs)),
      })} WHERE delivery_id = ${row.delivery_id}
    `;
  });

  /** The oldest unsent delivery of each enabled webhook: later ones wait, to keep their order. */
  const nextPerWebhook = sql<DueRow>`
    SELECT delivery.delivery_id, delivery.webhook_id, webhook.url, delivery.event_id,
      delivery.body, delivery.attempts, delivery.next_attempt_at, delivery.expires_at
    FROM outbound_webhooks AS webhook
    JOIN outbound_webhook_deliveries AS delivery ON delivery.delivery_id = (
      SELECT MIN(delivery_id) FROM outbound_webhook_deliveries
      WHERE webhook_id = webhook.webhook_id AND state = 'pending'
    )
    WHERE webhook.enabled = 1
    ORDER BY delivery.next_attempt_at
  `;

  const runWorker = Effect.gen(function* () {
    const attempts = yield* FiberSet.make<void, never>();
    const sending = new Set<string>();
    /** Starts what is due and returns how long until more is, or undefined. */
    const startDue = Effect.gen(function* () {
      const rows = (yield* nextPerWebhook).filter((row) => !sending.has(row.webhook_id));
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      for (const row of rows) {
        const waitMs = Date.parse(row.next_attempt_at) - nowMs;
        if (waitMs > 0) return waitMs;
        // A finished attempt wakes the worker, which then starts the rest.
        if (sending.size >= MAX_CONCURRENT_WEBHOOKS) return undefined;
        sending.add(row.webhook_id);
        yield* attemptDelivery(row).pipe(
          Effect.andThen(notifyChanged),
          // The row is still pending, so pause: retrying at once would spin on a broken database.
          Effect.catchCause((cause) =>
            Effect.logWarning("A webhook delivery attempt failed to run", {
              webhookId: row.webhook_id,
              cause,
            }).pipe(Effect.andThen(Effect.sleep("5 seconds"))),
          ),
          Effect.ensuring(
            Effect.sync(() => sending.delete(row.webhook_id)).pipe(Effect.andThen(wake)),
          ),
          (attempt) => FiberSet.run(attempts, attempt),
        );
      }
      return undefined;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Reading due webhook deliveries failed", { cause }).pipe(
          Effect.as(5_000),
        ),
      ),
    );
    while (true) {
      const asked = drains.splice(0);
      const waitMs = yield* startDue;
      if (sending.size === 0) {
        yield* Effect.forEach(asked, (done) => Deferred.succeed(done, undefined), {
          discard: true,
        });
      } else {
        drains.push(...asked);
      }
      yield* waitMs === undefined
        ? Queue.take(wakes)
        : Queue.take(wakes).pipe(Effect.timeoutOption(waitMs));
    }
  }).pipe(Effect.scoped);

  const removeOrphanedSecrets = secretWrites
    .withPermits(1)(
      Effect.gen(function* () {
        const listRecords = secrets.listRecords;
        if (listRecords === undefined) return;
        const rows = yield* sql<{ readonly webhook_id: string }>`
          SELECT webhook_id FROM outbound_webhooks
        `;
        const kept = new Set(rows.map((row) => secretName(row.webhook_id)));
        for (const { name } of yield* listRecords()) {
          if (name.startsWith(SECRET_NAME_PREFIX) && !kept.has(name)) yield* secrets.remove(name);
        }
      }),
    )
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Removing unused webhook signing secrets failed", { cause }),
      ),
      Effect.andThen(notifyChanged),
    );

  return OutboundWebhookService.of({
    subscribe: () =>
      Stream.unwrap(
        Effect.map(PubSub.subscribe(changes), (subscription) =>
          Stream.concat(Stream.make(undefined), Stream.fromSubscription(subscription)).pipe(
            Stream.mapEffect(list),
          ),
        ),
      ),
    listDeliveries: Effect.fn("OutboundWebhookService.listDeliveries")(function* ({ id }) {
      yield* findRow(id);
      const rows = yield* sql<DeliveryRow>`
        SELECT * FROM outbound_webhook_deliveries WHERE webhook_id = ${id}
        ORDER BY delivery_id DESC LIMIT ${KEPT_FINISHED_DELIVERIES}
      `;
      return { deliveries: rows.map(deliveryOf) };
    }, mapStorage),
    upsert,
    setEnabled,
    delete: Effect.fn("OutboundWebhookService.delete")(function* ({ id }) {
      yield* findRow(id);
      yield* deleteRows([id]);
      return { id };
    }),
    rotateSecret: Effect.fn("OutboundWebhookService.rotateSecret")(function* ({ id }) {
      const secret = yield* secretWrites.withPermits(1)(
        findRow(id).pipe(Effect.andThen(writeSecret(id))),
      );
      return { webhook: yield* findWebhook(id), secret };
    }),
    test,
    enqueue,
    wake: wake.pipe(Effect.andThen(notifyChanged)),
    deleteForThread: Effect.fn("OutboundWebhookService.deleteForThread")(function* (threadId) {
      const rows = yield* sql<{ readonly webhook_id: string }>`
        SELECT webhook_id FROM outbound_webhooks WHERE thread_id = ${threadId}
      `;
      yield* deleteRows(rows.map((row) => row.webhook_id));
    }, mapStorage),
    setThreadArchived: Effect.fn("OutboundWebhookService.setThreadArchived")(function* (
      threadId,
      archived,
    ) {
      yield* archived
        ? sql`
            UPDATE outbound_webhooks SET enabled = 0, disabled_reason = 'thread_archived'
            WHERE thread_id = ${threadId} AND enabled = 1
          `
        : sql`
            UPDATE outbound_webhooks SET enabled = 1, disabled_reason = NULL, failed_in_a_row = 0
            WHERE thread_id = ${threadId} AND disabled_reason = 'thread_archived'
          `;
      if (!archived) yield* wake;
      yield* notifyChanged;
    }, mapStorage),
    removeOrphanedSecrets,
    start: Effect.fn("OutboundWebhookService.start")(function* () {
      yield* forkParked(removeOrphanedSecrets.pipe(Effect.andThen(runWorker)));
    }),
    drain: Effect.gen(function* () {
      const done = yield* Deferred.make<void>();
      drains.push(done);
      yield* wake;
      yield* Deferred.await(done);
    }),
  });
});

const errorOfStatus = (status: number): OutboundWebhookDeliveryError | null =>
  status >= 200 && status < 300 ? null : status >= 300 && status < 400 ? "redirect" : "http_status";

export const layer = Layer.effect(OutboundWebhookService, make);
