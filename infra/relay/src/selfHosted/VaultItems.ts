import {
  fitsVaultEnvelope,
  WS_CONNECT_VAULT_LIMITS,
  type WsConnectVaultCreateItem,
  type WsConnectVaultEditItem,
  type WsConnectVaultItem,
  type WsConnectVaultItemsCursor,
  type WsConnectVaultPurgeItem,
  type WsConnectVaultRevealedField,
  type WsConnectVaultRevealField,
  type WsConnectVaultSetArchive,
} from "@t3tools/contracts/wsConnectVault";
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as RelayDb from "../db.ts";
import { wsVaultItemIds, wsVaultItems as items } from "../persistence/wsConnectVaultSchema.ts";
import { openVaultItem, sealVaultItem } from "./vaultCrypto.ts";
import type { VaultRing } from "./vaultKeyFiles.ts";

export class VaultItemsError extends Schema.TaggedError<
  VaultItemsError,
  { readonly brand: unique symbol }
>()("VaultItemsError", { message: Schema.String }) {}

const coordinates = { spaceId: items.spaceId, itemId: items.itemId, version: items.version };

export const lockRecoveryInventory = Effect.fn("wsConnect.vaultItems.lockRecoveryInventory")(
  function* () {
    const db = yield* RelayDb.RelayDb;
    return yield* db.select(coordinates).from(items).orderBy(items.itemId).for("update");
  },
);

export const discardRecoveryItems = Effect.fn("wsConnect.vaultItems.discardRecoveryItems")(
  function* (itemIds: ReadonlyArray<string>) {
    const db = yield* RelayDb.RelayDb;
    for (const batch of Array.chunksOf(itemIds, 256)) {
      yield* db.delete(items).where(inArray(items.itemId, batch));
    }
  },
);

export const hasRetainedItems = Effect.fn("wsConnect.vaultItems.hasRetainedItems")(function* () {
  const db = yield* RelayDb.RelayDb;
  const rows = yield* db.select({ itemId: items.itemId }).from(items).limit(1);
  return rows.length !== 0;
});

export const authenticateRetainedItems = Effect.fn(
  "wsConnect.vaultItems.authenticateRetainedItems",
)(function* (ring: VaultRing) {
  const db = yield* RelayDb.RelayDb;
  const batchSize = 32;
  let lastItemId: string | undefined;
  while (true) {
    const rows = yield* db
      .select()
      .from(items)
      .where(lastItemId === undefined ? undefined : gt(items.itemId, lastItemId))
      .orderBy(items.itemId)
      .limit(batchSize)
      .for("share");
    for (const row of rows) {
      const key = ring.keys.get(row.kekId);
      if (!key || !openVaultItem(row, key, "full").ok) {
        return yield* new VaultItemsError({
          message:
            "Could not authenticate a retained Vault item. Check the matching escrow and historical rows.",
        });
      }
    }
    if (rows.length < batchSize) return;
    lastItemId = rows.at(-1)!.itemId;
  }
});

type ItemPayload = {
  readonly metadata: Pick<WsConnectVaultItem, "title" | "tags" | "fields">;
  readonly values: ReadonlyArray<{ readonly id: string; readonly value: string }>;
};

export type VaultItemState = {
  readonly itemId: string;
  readonly version: number;
  readonly archived: boolean;
  readonly nextFieldOrdinal: bigint;
  readonly payload: ItemPayload | "unopened" | undefined;
};

export type VaultItemChange =
  | { readonly action: "create"; readonly input: WsConnectVaultCreateItem }
  | { readonly action: "edit"; readonly input: WsConnectVaultEditItem }
  | { readonly action: "set_archive"; readonly input: WsConnectVaultSetArchive }
  | { readonly action: "purge"; readonly input: WsConnectVaultPurgeItem }
  | { readonly action: "reveal"; readonly input: WsConnectVaultRevealField };

type ItemRefusal =
  | "not_found"
  | "version_conflict"
  | "invalid_state"
  | "invalid_input"
  | "vault_unavailable";

type ItemWrite = {
  readonly kind: "write";
  readonly audit: "create" | "edit" | "archive" | "restore";
  readonly version: number;
  readonly archived: boolean;
  readonly nextFieldOrdinal: bigint;
  readonly payload: ItemPayload;
};

type ItemDecision =
  | { readonly kind: "open_payload" }
  | ItemWrite
  | { readonly kind: "purge"; readonly audit: "delete"; readonly version: number }
  | {
      readonly kind: "reveal";
      readonly audit: "reveal";
      readonly version: number;
      readonly result: WsConnectVaultRevealedField;
    }
  | { readonly kind: "deny"; readonly code: ItemRefusal };

const deny = (code: ItemRefusal): Extract<ItemDecision, { kind: "deny" }> => ({
  kind: "deny",
  code,
});
const maximumOrdinal = BigInt(WS_CONNECT_VAULT_LIMITS.fieldOrdinal);

function validCounter(metadata: ItemPayload["metadata"], nextFieldOrdinal: bigint) {
  return (
    nextFieldOrdinal >= 2n &&
    nextFieldOrdinal <= maximumOrdinal &&
    metadata.fields.every(({ id }) => BigInt(id.slice(2)) < nextFieldOrdinal)
  );
}

function boundedWrite(write: ItemWrite) {
  return fitsVaultEnvelope(write.payload.metadata, write.payload.values)
    ? write
    : deny("invalid_input");
}

function decideEdit(row: VaultItemState, payload: ItemPayload, input: WsConnectVaultEditItem) {
  let nextFieldOrdinal = row.nextFieldOrdinal;
  const fields: Array<WsConnectVaultItem["fields"][number]> = [];
  const values: Array<ItemPayload["values"][number]> = [];
  const used = new Set<string>();
  for (const field of input.fields) {
    if (field.op === "new") {
      if (nextFieldOrdinal >= maximumOrdinal) return deny("invalid_state");
      const id = `f_${nextFieldOrdinal++}`;
      fields.push({ id, label: field.label, type: field.type });
      values.push({ id, value: field.value });
    } else {
      const index = payload.metadata.fields.findIndex(({ id }) => id === field.id);
      if (index < 0 || used.has(field.id)) return deny("invalid_input");
      used.add(field.id);
      fields.push({ id: field.id, label: field.label, type: payload.metadata.fields[index]!.type });
      const value = field.op === "keep" ? payload.values[index]!.value : field.value;
      values.push({ id: field.id, value });
    }
  }
  return boundedWrite({
    kind: "write",
    audit: "edit",
    version: row.version + 1,
    archived: false,
    nextFieldOrdinal,
    payload: { metadata: { title: input.title, tags: input.tags, fields }, values },
  });
}

export function decideVaultItemTransition(
  row: VaultItemState | undefined,
  request: VaultItemChange,
): ItemDecision {
  if (request.action === "create") {
    const { title, tags, fields } = request.input;
    return boundedWrite({
      kind: "write",
      audit: "create",
      version: 1,
      archived: false,
      nextFieldOrdinal: BigInt(fields.length + 1),
      payload: {
        metadata: {
          title,
          tags: tags ?? [],
          fields: fields.map(({ label, type }, index) => ({ id: `f_${index + 1}`, label, type })),
        },
        values: fields.map(({ value }, index) => ({ id: `f_${index + 1}`, value })),
      },
    });
  }
  if (row === undefined) return deny("not_found");
  if (row.version !== request.input.expectedVersion) return deny("version_conflict");

  if (request.action === "purge") {
    return row.archived
      ? { kind: "purge", audit: "delete", version: row.version }
      : deny("invalid_state");
  }

  const restoring = request.action === "set_archive" && request.input.action === "restore";
  if (row.archived !== restoring) return deny("invalid_state");
  if (request.action !== "reveal" && row.version === WS_CONNECT_VAULT_LIMITS.version)
    return deny("invalid_state");
  const { payload } = row;
  if (payload === "unopened") return { kind: "open_payload" };
  if (!payload || !validCounter(payload.metadata, row.nextFieldOrdinal))
    return deny("vault_unavailable");

  if (request.action === "reveal") {
    const field = payload.values.find(({ id }) => id === request.input.fieldId);
    if (!field) return deny("not_found");
    return {
      kind: "reveal",
      version: row.version,
      audit: "reveal",
      result: { itemId: row.itemId, version: row.version, fieldId: field.id, value: field.value },
    };
  }
  if (request.action === "edit") return decideEdit(row, payload, request.input);
  return boundedWrite({
    kind: "write",
    audit: request.input.action,
    version: row.version + 1,
    archived: !restoring,
    nextFieldOrdinal: row.nextFieldOrdinal,
    payload,
  });
}

const metadataColumns = {
  ...coordinates,
  kind: items.kind,
  fieldCount: items.fieldCount,
  nextFieldOrdinal: items.nextFieldOrdinal,
  kekId: items.kekId,
  dekNonce: items.dekNonce,
  wrappedDek: items.wrappedDek,
  metaNonce: items.metaNonce,
  metaCiphertext: items.metaCiphertext,
  updatedAt: sql<string>`to_char(${items.updatedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
  archivedAt: sql<
    string | null
  >`to_char(${items.archivedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
};
const fullColumns = {
  ...metadataColumns,
  valueNonce: items.valueNonce,
  valueCiphertext: items.valueCiphertext,
};

const itemScope = (spaceId: string, itemId: string) =>
  and(eq(items.spaceId, spaceId), eq(items.itemId, itemId));

type MetadataRow = Pick<
  typeof items.$inferSelect,
  Exclude<keyof typeof metadataColumns, "archivedAt" | "updatedAt">
> & { readonly archivedAt: string | null; readonly updatedAt: string };
type FullRow = MetadataRow & Pick<typeof items.$inferSelect, "valueNonce" | "valueCiphertext">;

function itemView(row: MetadataRow, metadata: ItemPayload["metadata"]): WsConnectVaultItem {
  return {
    itemId: row.itemId,
    kind: row.kind,
    version: row.version,
    ...metadata,
    archivedAt: row.archivedAt,
    updatedAt: row.updatedAt,
  };
}

function readMetadata(row: MetadataRow, ring: VaultRing) {
  const key = ring.keys.get(row.kekId);
  const opened = key && openVaultItem(row, key, "metadata");
  return opened?.ok && validCounter(opened.metadata, row.nextFieldOrdinal)
    ? Effect.succeed(itemView(row, opened.metadata))
    : Effect.fail(
        new VaultItemsError({ message: "Vault item metadata could not be authenticated." }),
      );
}

function readPayload(row: FullRow, ring: VaultRing): ItemPayload | undefined {
  const key = ring.keys.get(row.kekId);
  const opened = key && openVaultItem(row, key, "full");
  return opened?.ok && opened.mode === "full"
    ? { metadata: opened.metadata, values: opened.values }
    : undefined;
}

export const readVaultItem = Effect.fn("wsConnect.vaultItems.read")(function* (
  spaceId: string,
  itemId: string,
  ring: VaultRing,
) {
  const db = yield* RelayDb.RelayDb;
  const [row] = yield* db
    .select(metadataColumns)
    .from(items)
    .where(itemScope(spaceId, itemId))
    .for("share");
  return row ? yield* readMetadata(row, ring) : undefined;
});

export const listVaultItems = Effect.fn("wsConnect.vaultItems.list")(function* (
  spaceId: string,
  archived: boolean,
  limit: number,
  cursor: WsConnectVaultItemsCursor | undefined,
  ring: VaultRing,
) {
  const db = yield* RelayDb.RelayDb;
  const rows = yield* db
    .select(metadataColumns)
    .from(items)
    .where(
      and(
        eq(items.spaceId, spaceId),
        archived ? sql`${items.archivedAt} IS NOT NULL` : sql`${items.archivedAt} IS NULL`,
        cursor &&
          sql`(${items.updatedAt}, ${items.itemId}) < (${cursor[3]}::timestamptz, ${cursor[4]}::uuid)`,
      ),
    )
    .orderBy(desc(items.updatedAt), desc(items.itemId))
    .limit(limit + 1);
  const page = yield* Effect.forEach(rows.slice(0, limit), (row) => readMetadata(row, ring));
  return { items: page, hasMore: rows.length > limit };
});

type ExistingChange = Exclude<VaultItemChange, { action: "create" }>;
type ScopedChange =
  | Extract<VaultItemChange, { action: "create" }>
  | (ExistingChange & { readonly itemId: string });

export const applyVaultItemChange = Effect.fn("wsConnect.vaultItems.applyChange")(function* (
  spaceId: string,
  ring: VaultRing,
  change: ScopedChange,
) {
  const db = yield* RelayDb.RelayDb;
  const itemId = change.action === "create" ? change.input.itemId : change.itemId;

  const [row] =
    change.action === "create"
      ? []
      : yield* db
          .select(fullColumns)
          .from(items)
          .where(itemScope(spaceId, itemId))
          .for(change.action === "reveal" ? "share" : "update");
  const current: VaultItemState | undefined = row && {
    itemId,
    version: row.version,
    archived: row.archivedAt !== null,
    nextFieldOrdinal: row.nextFieldOrdinal,
    payload: "unopened",
  };
  const preliminary = decideVaultItemTransition(current, change);
  const decision =
    preliminary.kind === "open_payload" && row && current
      ? decideVaultItemTransition({ ...current, payload: readPayload(row, ring) }, change)
      : preliminary;
  if (decision.kind === "open_payload") return yield* Effect.die("Missing locked Vault payload.");
  if (decision.kind === "deny") return decision;
  const { audit, version } = decision;
  if (decision.kind === "reveal")
    return { kind: "changed", audit, version, itemId, result: decision.result } as const;

  const versionedScope = and(itemScope(spaceId, itemId), eq(items.version, current?.version ?? 0));
  if (decision.kind === "purge") {
    const deleted = yield* db
      .delete(items)
      .where(versionedScope)
      .returning({ itemId: items.itemId });
    if (deleted.length !== 1) return yield* Effect.die("Vault purge lost its locked row.");
    return { kind: "changed", audit, version, itemId, result: undefined } as const;
  }

  if (change.action === "create") {
    const allocated = yield* db
      .insert(wsVaultItemIds)
      .values({ itemId })
      .onConflictDoNothing()
      .returning({ itemId: wsVaultItemIds.itemId });
    if (allocated.length === 0) return { kind: "deny", code: "item_exists" } as const;
  }

  const kekId = ring.activeKeyId;
  const key = ring.keys.get(kekId);
  const { metadata, values } = decision.payload;
  const keyCoordinates = { spaceId, itemId, version, fieldCount: metadata.fields.length, kekId };
  const sealed = key && sealVaultItem(keyCoordinates, key, metadata, values);
  if (!sealed?.ok) return deny("vault_unavailable");
  const fields = {
    ...sealed.envelope,
    nextFieldOrdinal: decision.nextFieldOrdinal,
    archivedAt: decision.archived ? sql`statement_timestamp()` : null,
    updatedAt: sql`statement_timestamp()`,
  };
  const [written] =
    change.action === "create"
      ? yield* db
          .insert(items)
          .values({ ...fields, kind: change.input.kind })
          .returning(metadataColumns)
      : yield* db.update(items).set(fields).where(versionedScope).returning(metadataColumns);
  if (!written) return yield* Effect.die("Vault write lost its locked row.");
  return { kind: "changed", audit, version, itemId, result: itemView(written, metadata) } as const;
});
