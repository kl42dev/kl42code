import {
  MODEL_GATEWAY_INSTANCE_PREFIX,
  type ProviderThreadId,
  type OrchestrationV2ProviderTurn,
  type ThreadId,
  ThreadUsageTotals,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

export function isTerminalProviderTurn(turn: Pick<OrchestrationV2ProviderTurn, "status">) {
  return turn.status !== "pending" && turn.status !== "running";
}

export function withoutProviderTurnCost(turn: OrchestrationV2ProviderTurn) {
  if (turn.cost === undefined) return turn;
  const { cost: _cost, ...usage } = turn;
  return usage;
}

const tokenFields = [
  "inputTokens",
  "cachedInputTokens",
  "cacheCreationTokens",
  "outputTokens",
  "reasoningTokens",
] as const;
type TokenField = (typeof tokenFields)[number];

function addUsageTotals(left: ThreadUsageTotals, right: ThreadUsageTotals): ThreadUsageTotals {
  const tokens: Partial<Record<TokenField, number>> = {};
  for (const field of tokenFields) {
    const a = left[field];
    const b = right[field];
    const count = a === undefined ? b : a + (b ?? 0);
    if (count !== undefined) tokens[field] = count;
  }
  const known = {
    ...tokens,
    hasUnpricedTurns: left.hasUnpricedTurns === true || right.hasUnpricedTurns === true,
  };
  if (left.costs === undefined) {
    return { ...known, ...(right.costs === undefined ? {} : { costs: right.costs }) };
  }
  if (right.costs === undefined) return { ...known, costs: left.costs };

  const byCurrency = new Map(left.costs.map((cost) => [cost.currency, cost]));
  for (const cost of right.costs) {
    const previous = byCurrency.get(cost.currency);
    byCurrency.set(
      cost.currency,
      previous === undefined
        ? cost
        : {
            ...cost,
            amount: previous.amount + cost.amount,
            source: previous.source === cost.source ? cost.source : "mixed",
          },
    );
  }
  return {
    ...known,
    costs: [...byCurrency.values()].toSorted((a, b) => a.currency.localeCompare(b.currency)),
  };
}

function turnContribution(
  turn: OrchestrationV2ProviderTurn | undefined,
  subscription: boolean,
): ThreadUsageTotals | undefined {
  if (turn === undefined || !isTerminalProviderTurn(turn)) return undefined;
  const tokens: Partial<Record<TokenField, number>> = {};
  for (const field of tokenFields) {
    const count = turn.turnTokenUsage?.[field];
    if (count !== undefined) tokens[field] = count;
  }
  return turn.cost === undefined
    ? { ...tokens, hasUnpricedTurns: !subscription }
    : { ...tokens, hasUnpricedTurns: false, costs: [turn.cost] };
}

const totalsJson = Schema.fromJsonString(ThreadUsageTotals);
const decodeTotals = Schema.decodeUnknownEffect(totalsJson);
const encodeTotals = Schema.encodeEffect(totalsJson);

export function makeThreadUsageTotals(sql: SqlClient.SqlClient) {
  const readStored = Effect.fn("ProjectionStore.readStoredUsageTotals")(function* (
    threadId: ThreadId,
  ) {
    const rows = yield* sql<{ readonly usage_totals_json: string | null }>`
      SELECT usage_totals_json FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
    `;
    const stored = rows[0]?.usage_totals_json;
    return stored == null ? undefined : yield* decodeTotals(stored);
  });

  // The thread_id index bounds legacy work to one thread. SUM preserves an entirely unknown counter.
  const sumTurns = Effect.fn("ProjectionStore.sumThreadUsage")(function* (
    threadId: ThreadId,
    subscriptionThreadId: ProviderThreadId | null = null,
  ) {
    const rows = yield* sql<
      Record<TokenField, number | null> & {
        readonly amount: number | null;
        readonly currency: string | null;
        readonly source: NonNullable<ThreadUsageTotals["costs"]>[number]["source"] | null;
        readonly unpriced: number;
      }
    >`
      WITH terminal_turns AS (
        SELECT turn.payload_json,
          (COALESCE(provider_thread.provider_instance_id GLOB ${MODEL_GATEWAY_INSTANCE_PREFIX + "*"}, 0)
            OR turn.provider_thread_id IS ${subscriptionThreadId}) AS subscription
        FROM orchestration_v2_projection_provider_turns AS turn
        LEFT JOIN orchestration_v2_projection_provider_threads AS provider_thread
          USING (provider_thread_id)
        WHERE turn.thread_id = ${threadId}
          AND turn.status IN ('completed', 'failed', 'cancelled', 'interrupted')
          AND json_valid(turn.payload_json)
      ), usage AS (
        SELECT payload_json, subscription,
          CASE WHEN NOT subscription THEN json_extract(payload_json, '$.cost') END AS cost
        FROM terminal_turns
      )
      SELECT
        SUM(json_extract(payload_json, '$.turnTokenUsage.inputTokens')) AS inputTokens,
        SUM(json_extract(payload_json, '$.turnTokenUsage.cachedInputTokens')) AS cachedInputTokens,
        SUM(json_extract(payload_json, '$.turnTokenUsage.cacheCreationTokens')) AS cacheCreationTokens,
        SUM(json_extract(payload_json, '$.turnTokenUsage.outputTokens')) AS outputTokens,
        SUM(json_extract(payload_json, '$.turnTokenUsage.reasoningTokens')) AS reasoningTokens,
        SUM(json_extract(cost, '$.amount')) AS amount,
        json_extract(cost, '$.currency') AS currency,
        MAX(NOT subscription AND json_extract(cost, '$.currency') IS NULL) AS unpriced,
        CASE WHEN MIN(json_extract(cost, '$.source')) <>
                  MAX(json_extract(cost, '$.source'))
             THEN 'mixed'
             ELSE MIN(json_extract(cost, '$.source'))
        END AS source
      FROM usage
      GROUP BY currency
      ORDER BY currency
    `;
    let totals: ThreadUsageTotals = {};
    for (const row of rows) {
      const tokens: Partial<Record<TokenField, number>> = {};
      for (const field of tokenFields) {
        if (row[field] !== null) tokens[field] = row[field];
      }
      const { amount, currency, source } = row;
      const hasCost = amount !== null && currency !== null && source !== null;
      totals = addUsageTotals(totals, {
        ...tokens,
        hasUnpricedTurns: row.unpriced === 1,
        ...(hasCost ? { costs: [{ amount, currency, source }] } : {}),
      });
    }
    return totals;
  });

  const read = Effect.fn("ProjectionStore.readThreadUsageTotals")(function* (threadId: ThreadId) {
    const stored = yield* readStored(threadId);
    if (stored?.hasUnpricedTurns !== undefined) return stored;
    const totals = yield* sumTurns(threadId);
    return totals.hasUnpricedTurns === undefined ? stored : totals;
  });

  const record = Effect.fn("ProjectionStore.recordThreadUsageTotals")(function* (
    threadId: ThreadId,
    current: OrchestrationV2ProviderTurn | undefined,
    next: OrchestrationV2ProviderTurn,
    subscription: boolean,
  ) {
    const before = turnContribution(current, subscription);
    const after = turnContribution(next, subscription);
    const previousCost = before?.costs?.[0];
    const nextCost = after?.costs?.[0];
    if (
      tokenFields.every((field) => before?.[field] === after?.[field]) &&
      before?.hasUnpricedTurns === after?.hasUnpricedTurns &&
      previousCost?.amount === nextCost?.amount &&
      previousCost?.currency === nextCost?.currency &&
      previousCost?.source === nextCost?.source
    ) {
      return undefined;
    }

    const stored = yield* readStored(threadId);
    // Replacement is rare; a scoped sum also handles removing the last observation of a token type.
    const totals =
      stored?.hasUnpricedTurns === undefined || before !== undefined || after === undefined
        ? yield* sumTurns(threadId, subscription ? next.providerThreadId : null)
        : addUsageTotals(stored, after);
    const json = yield* encodeTotals(totals);
    yield* sql`
      UPDATE orchestration_v2_projection_threads SET usage_totals_json = ${json}
      WHERE thread_id = ${threadId}
    `;
    return totals;
  });

  return { read, record };
}
