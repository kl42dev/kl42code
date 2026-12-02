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
