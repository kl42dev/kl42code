import {
  fitsVaultEnvelope,
  WS_CONNECT_VAULT_LIMITS,
  type WsConnectVaultCreateItem,
  type WsConnectVaultEditItem,
  type WsConnectVaultItem,
  type WsConnectVaultPurgeItem,
  type WsConnectVaultRevealedField,
  type WsConnectVaultRevealField,
  type WsConnectVaultSetArchive,
} from "@t3tools/contracts/wsConnectVault";
import { gt, inArray } from "drizzle-orm";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as RelayDb from "../db.ts";
import { wsVaultItems as items } from "../persistence/wsConnectVaultSchema.ts";
import { openVaultItem } from "./vaultCrypto.ts";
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
  readonly payload: ItemPayload | undefined;
};

export type VaultItemChange =
  | { readonly kind: "create"; readonly input: WsConnectVaultCreateItem }
  | { readonly kind: "edit"; readonly input: WsConnectVaultEditItem }
  | { readonly kind: "set_archive"; readonly input: WsConnectVaultSetArchive }
  | { readonly kind: "purge"; readonly input: WsConnectVaultPurgeItem }
  | { readonly kind: "reveal"; readonly input: WsConnectVaultRevealField };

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
  if (request.kind === "create") {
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

  if (request.kind === "purge") {
    return row.archived
      ? { kind: "purge", audit: "delete", version: row.version }
      : deny("invalid_state");
  }

  const restoring = request.kind === "set_archive" && request.input.action === "restore";
  if (row.archived !== restoring) return deny("invalid_state");
  const { payload } = row;
  if (!payload || !validCounter(payload.metadata, row.nextFieldOrdinal))
    return deny("vault_unavailable");

  if (request.kind === "reveal") {
    const field = payload.values.find(({ id }) => id === request.input.fieldId);
    if (!field) return deny("not_found");
    return {
      kind: "reveal",
      version: row.version,
      audit: "reveal",
      result: { itemId: row.itemId, version: row.version, fieldId: field.id, value: field.value },
    };
  }
  if (row.version === WS_CONNECT_VAULT_LIMITS.version) return deny("invalid_state");
  if (request.kind === "edit") return decideEdit(row, payload, request.input);
  return boundedWrite({
    kind: "write",
    audit: request.input.action,
    version: row.version + 1,
    archived: !restoring,
    nextFieldOrdinal: row.nextFieldOrdinal,
    payload,
  });
}
