import { describe, expect, it } from "@effect/vitest";
import {
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { Persistence, makeConnectionRegistrationStore } from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));

vi.mock("expo-secure-store", () => ({
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

import { CONNECTION_CATALOG_KEY, LEGACY_CONNECTIONS_KEY, make } from "./catalog-store";
import * as MobileSecureStorage from "../persistence/mobile-secure-storage";

function makeStorage(initial: Readonly<Record<string, string>>) {
  const values = new Map(Object.entries(initial));
  const deleted: Array<string> = [];
  const storage = MobileSecureStorage.MobileSecureStorage.of({
    getItem: (key) => Effect.sync(() => values.get(key) ?? null),
    setItem: (key, value) =>
      Effect.sync(() => {
        values.set(key, value);
      }),
    removeItem: (key) =>
      Effect.sync(() => {
        deleted.push(key);
        values.delete(key);
      }),
  });
  return { deleted, storage, values };
}

describe("mobile connection catalog storage", () => {
  it.effect("recovers from a corrupt current catalog", () =>
    Effect.gen(function* () {
      const memory = makeStorage({
        [CONNECTION_CATALOG_KEY]: "{not-json",
      });
      const catalog = yield* make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
      );

      expect((yield* catalog.read).targets).toEqual([]);
      expect(memory.deleted).toEqual([CONNECTION_CATALOG_KEY]);
    }),
  );

  it.effect("replaces and removes a corrupt legacy catalog", () =>
    Effect.gen(function* () {
      const memory = makeStorage({
        [LEGACY_CONNECTIONS_KEY]: JSON.stringify({ connections: [{ invalid: true }] }),
      });
      const catalog = yield* make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
      );

      expect((yield* catalog.read).targets).toEqual([]);
      expect(memory.deleted).toEqual([LEGACY_CONNECTIONS_KEY]);
      expect(memory.values.has(CONNECTION_CATALOG_KEY)).toBe(true);
    }),
  );

  it.effect("falls back to valid legacy data when the current catalog is corrupt", () =>
    Effect.gen(function* () {
      const memory = makeStorage({
        [CONNECTION_CATALOG_KEY]: "{not-json",
        [LEGACY_CONNECTIONS_KEY]: JSON.stringify({
          connections: [
            {
              environmentId: "legacy-environment",
              environmentLabel: "Legacy",
              pairingUrl: "https://legacy.example.test/pair",
              displayUrl: "https://legacy.example.test",
              httpBaseUrl: "https://legacy.example.test",
              wsBaseUrl: "wss://legacy.example.test",
              bearerToken: "legacy-token",
              authenticationMethod: "bearer",
            },
          ],
        }),
      });
      const catalog = yield* make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
      );

      expect((yield* catalog.read).targets).toHaveLength(1);
      expect(memory.deleted).toEqual([CONNECTION_CATALOG_KEY, LEGACY_CONNECTIONS_KEY]);

      yield* catalog.update((document) => document);
      expect(memory.values.has(CONNECTION_CATALOG_KEY)).toBe(true);
      expect(memory.values.has(LEGACY_CONNECTIONS_KEY)).toBe(false);
    }),
  );

  it.effect("changes the latest stored catalog, not the copy it read first", () =>
    Effect.gen(function* () {
      const memory = makeStorage({});
      const open = make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
      );
      const [first, second] = [yield* open, yield* open];
      yield* first.read;
      yield* second.read;
      const disabled = (name: string) => [EnvironmentId.make(name)];
      yield* first.update((document) => ({ ...document, disabledEnvironmentIds: disabled("a") }));
      yield* second.update((document) => ({
        ...document,
        disabledEnvironmentIds: [...document.disabledEnvironmentIds, ...disabled("b")],
      }));
      expect((yield* (yield* open).read).disabledEnvironmentIds).toEqual(["a", "b"]);

      memory.values.delete(CONNECTION_CATALOG_KEY);
      yield* second.update((document) => ({ ...document, accountId: "still saved" }));
      expect((yield* (yield* open).read).disabledEnvironmentIds).toEqual(["a", "b"]);
    }),
  );

  const relay = (name: string) =>
    new RelayConnectionRegistration({
      target: new RelayConnectionTarget({ environmentId: EnvironmentId.make(name), label: name }),
    });
  const [saved, pending] = [relay("saved"), relay("pending")];
  /** One saved connection, and a store that has already read it. */
  const warmStore = Effect.fnUntraced(function* () {
    const memory = makeStorage({});
    const catalog = yield* make().pipe(
      Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
    );
    const store = makeConnectionRegistrationStore(
      catalog,
      (operation, error) =>
        new Persistence.ConnectionPersistenceError({ operation, message: error.message }),
    );
    yield* store.register(saved, [saved.target]);
    return { memory, catalog, store };
  });

  it.effect("confirms nothing from memory once the stored catalog is missing", () =>
    Effect.gen(function* () {
      const { memory, catalog, store } = yield* warmStore();
      yield* store.stage("pending", pending, [pending.target], []);
      memory.values.delete(CONNECTION_CATALOG_KEY);
      const result = yield* Effect.result(
        store.confirm("pending", pending.target.environmentId, []),
      );
      yield* store.setEnabled(saved.target.environmentId, false);
      const { targets, unconfirmedRegistrations } = yield* catalog.read;
      expect(targets).toEqual([saved.target]);
      expect(unconfirmedRegistrations).toBeUndefined();
      expect(result).toMatchObject({ failure: { operation: "register-connection" } });
    }),
  );

  it.effect("leaves an unreadable stored catalog alone once connections are loaded", () =>
    Effect.gen(function* () {
      const { memory, catalog, store } = yield* warmStore();
      yield* store.stage("pending", pending, [pending.target], []);
      memory.values.set(CONNECTION_CATALOG_KEY, "{not-json");
      const outcomes = [
        yield* Effect.result(store.discardStale),
        yield* Effect.result(store.stage("again", pending, [pending.target], [])),
        yield* Effect.result(store.confirm("pending", pending.target.environmentId, [])),
      ];
      expect(memory.deleted).toEqual([]);
      expect(memory.values.get(CONNECTION_CATALOG_KEY)).toBe("{not-json");
      expect((yield* catalog.read).targets).toEqual([saved.target]);
      expect(outcomes).toMatchObject([
        { failure: { _tag: "ConnectionPersistenceError", operation: "discard-connection" } },
        { failure: { _tag: "ConnectionPersistenceError", operation: "register-connection" } },
        { failure: { _tag: "ConnectionPersistenceError", operation: "register-connection" } },
      ]);
    }),
  );
});
