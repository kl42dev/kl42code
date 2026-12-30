import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
  ConnectionTransientError,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  ConnectionCatalogDocument,
  Persistence,
  STAGED_REGISTRATION_LIFETIME_MS,
  makeConnectionRegistrationStore,
} from "@t3tools/client-runtime/platform";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { afterEach, vi } from "vite-plus/test";

import * as ConnectionStorage from "./storage";

const emptyCatalog = {
  schemaVersion: 1,
  targets: [],
  profiles: [],
  credentials: [],
  remoteDpopTokens: [],
  disabledEnvironmentIds: [],
} as const;
const decodeCatalog = Schema.decodeUnknownSync(Schema.fromJsonString(ConnectionCatalogDocument));
const encodeCatalog = Schema.encodeSync(Schema.fromJsonString(ConnectionCatalogDocument));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ConnectionStorage.makeCatalogStore", () => {
  it.effect("quarantines malformed catalogs and starts from an empty document", () =>
    Effect.gen(function* () {
      const writes: string[] = [];
      const quarantined: string[] = [];
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.succeed("{not-json"),
        change: (change) =>
          Effect.sync(() => {
            const { write, quarantine } = change("{not-json");
            if (write !== null) writes.push(write);
            if (quarantine !== null) quarantined.push(quarantine);
          }),
      });

      expect(yield* store.read).toEqual(emptyCatalog);
      expect(quarantined).toEqual(["{not-json"]);
      expect(writes).toHaveLength(1);
      expect(decodeCatalog(writes[0]!)).toEqual(emptyCatalog);
    }),
  );

  it.effect("does not hide catalog read failures", () =>
    Effect.gen(function* () {
      const failure = new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: "permission denied",
      });
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.fail(failure),
        change: () => Effect.void,
      });

      expect(yield* Effect.flip(store.read)).toBe(failure);
    }),
  );
});

const registrationOf = (name: string, environmentId = name) => {
  const base = {
    environmentId: EnvironmentId.make(environmentId),
    connectionId: name,
    label: name,
  };
  return new BearerConnectionRegistration({
    target: new BearerConnectionTarget(base),
    profile: new BearerConnectionProfile({
      ...base,
      httpBaseUrl: `https://${name}.example.test/`,
      wsBaseUrl: `wss://${name}.example.test/`,
    }),
    credential: new BearerConnectionCredential({ token: `token-${name}` }),
  });
};

/** One stored catalog, and tabs that each keep their own copy of it. */
const makeSharedCatalog = () => {
  let raw: string | null = null;
  const damage = (stored: string | null = "{not-json") => {
    raw = stored;
  };
  const openTab = Effect.gen(function* () {
    const catalog = yield* ConnectionStorage.makeCatalogStore({
      read: Effect.sync(() => raw),
      change: (change) =>
        Effect.sync(() => {
          raw = change(raw).write ?? raw;
        }),
    });
    yield* catalog.read;
    return makeConnectionRegistrationStore(
      catalog,
      (operation, error) =>
        new Persistence.ConnectionPersistenceError({ operation, message: error.message }),
    );
  });
  const counts = () => {
    const document = decodeCatalog(raw);
    return {
      targets: document.targets.length,
      profiles: document.profiles.length,
      credentials: document.credentials.length,
      staged: document.unconfirmedRegistrations?.length ?? 0,
    };
  };
  const saved = () => {
    const { targets, profiles, credentials } = decodeCatalog(raw);
    return [
      targets.map((target) => "connectionId" in target && target.connectionId),
      profiles,
      credentials,
    ];
  };
  return { openTab, counts, damage, saved };
};

describe("a connection catalog shared by two tabs", () => {
  const first = registrationOf("first");
  const second = registrationOf("second");

  it.effect("keeps a connection removed while another tab refuses a registration", () =>
    Effect.gen(function* () {
      const { openTab, counts } = makeSharedCatalog();
      const one = yield* openTab;
      yield* one.register(first, [first.target]);
      const two = yield* openTab;
      yield* one.remove(first.target.environmentId);
      yield* two.stage("two", second, [second.target], []);
      yield* two.discard("two");
      expect(counts()).toEqual({ targets: 0, profiles: 0, credentials: 0, staged: 0 });
    }),
  );

  it.effect("saves what it knows over a catalog that became unreadable", () =>
    Effect.gen(function* () {
      const { openTab, counts, damage } = makeSharedCatalog();
      const one = yield* openTab;
      yield* one.register(first, [first.target]);
      damage();
      yield* one.register(second, [second.target]);
      expect(counts()).toEqual({ targets: 2, profiles: 2, credentials: 2, staged: 0 });
    }),
  );

  it.effect("keeps a connection confirmed while another tab was starting", () =>
    Effect.gen(function* () {
      const { openTab, counts } = makeSharedCatalog();
      const one = yield* openTab;
      yield* one.stage("one", first, [first.target], []);
      const starting = yield* openTab;
      yield* one.confirm("one", first.target.environmentId, []);
      yield* starting.discardStale;
      expect(counts()).toEqual({ targets: 1, profiles: 1, credentials: 1, staged: 0 });
    }),
  );

  it.effect("leaves a registration that another tab is still saving to that tab", () =>
    Effect.gen(function* () {
      const { openTab, counts } = makeSharedCatalog();
      const one = yield* openTab;
      yield* one.stage("one", first, [first.target], []);
      yield* (yield* openTab).discardStale;
      yield* one.confirm("one", first.target.environmentId, []);
      expect(counts()).toEqual({ targets: 1, profiles: 1, credentials: 1, staged: 0 });
    }),
  );

  it.effect("drops what no running tab can still confirm, and refuses to confirm it", () =>
    Effect.gen(function* () {
      const { openTab, counts } = makeSharedCatalog();
      const one = yield* openTab;
      yield* one.stage("one", first, [first.target], []);
      yield* TestClock.adjust(STAGED_REGISTRATION_LIFETIME_MS);
      yield* (yield* openTab).discardStale;
      expect(yield* Effect.flip(one.confirm("one", first.target.environmentId, []))).toMatchObject({
        _tag: "ConnectionPersistenceError",
        operation: "register-connection",
      });
      expect(counts()).toEqual({ targets: 0, profiles: 0, credentials: 0, staged: 0 });
    }),
  );

  it.effect("refuses to confirm or discard what another tab staged in its place", () =>
    Effect.gen(function* () {
      const { openTab, counts } = makeSharedCatalog();
      const one = yield* openTab;
      const two = yield* openTab;
      yield* one.stage("one", first, [first.target], []);
      yield* two.stage("two", first, [first.target], []);
      expect(yield* Effect.flip(one.confirm("one", first.target.environmentId, []))).toMatchObject({
        _tag: "ConnectionPersistenceError",
        operation: "register-connection",
      });
      yield* one.discard("one");
      expect(counts()).toEqual({ targets: 0, profiles: 0, credentials: 0, staged: 1 });
      yield* two.confirm("two", first.target.environmentId, []);
      expect(counts()).toEqual({ targets: 1, profiles: 1, credentials: 1, staged: 0 });
    }),
  );

  const manual = registrationOf("manual", "first");

  it.effect.each(["before", "during"])(
    "keeps the connection another tab saved %s this tab's own save of that environment",
    (when) =>
      Effect.gen(function* () {
        const { openTab, counts, saved } = makeSharedCatalog();
        const one = yield* openTab;
        const two = yield* openTab;
        const win = one.register(manual, [manual.target]);
        if (when === "before") yield* win;
        const lost = yield* Effect.gen(function* () {
          yield* two.stage("two", first, [first.target], []);
          if (when === "during") yield* win;
          yield* two.confirm("two", first.target.environmentId, []);
        }).pipe(Effect.result);
        yield* two.discard("two");
        expect(saved()).toEqual([
          [manual.target.connectionId],
          [manual.profile],
          [{ connectionId: manual.target.connectionId, credential: manual.credential }],
        ]);
        expect(counts().staged).toBe(0);
        expect(lost).toMatchObject({ failure: { operation: "saved-connection-changed" } });
      }),
  );

  it.effect.each([
    { stored: "missing", value: null },
    { stored: "unreadable", value: "{not-json" },
  ])("confirms nothing from memory once the stored catalog is $stored", ({ value }) =>
    Effect.gen(function* () {
      const { openTab, counts, damage } = makeSharedCatalog();
      const one = yield* openTab;
      yield* one.register(first, [first.target]);
      yield* one.stage("one", second, [second.target], []);
      damage(value);
      const result = yield* Effect.result(one.confirm("one", second.target.environmentId, []));
      yield* one.setEnabled(first.target.environmentId, false);
      expect(counts()).toEqual({ targets: 1, profiles: 1, credentials: 1, staged: 0 });
      expect(result).toMatchObject({ failure: { operation: "register-connection" } });
    }),
  );
});

const fixedHandle = (database: IDBDatabase) => ({
  get: Effect.succeed(database),
  invalidate: () => Effect.void,
});

describe("ConnectionStorage.makeCatalogBackend", () => {
  it.effect("fails IndexedDB writes whose commit aborts", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const transaction = Object.assign(new EventTarget(), {
        error: null as DOMException | null,
        objectStore: () => ({
          get: () => {
            const request = Object.assign(new EventTarget(), { result: undefined });
            queueMicrotask(() => request.dispatchEvent(new Event("success")));
            return request;
          },
          put: () => {
            // A failed commit aborts the transaction without an "error" event.
            queueMicrotask(() => {
              transaction.error = new DOMException("Quota exceeded", "QuotaExceededError");
              transaction.dispatchEvent(new Event("abort"));
            });
          },
        }),
      });
      const backend = ConnectionStorage.makeCatalogBackend(
        fixedHandle({ transaction: () => transaction } as unknown as IDBDatabase),
      );

      const error = yield* backend
        .change(() => ({ write: "{}", quarantine: null }))
        .pipe(Effect.flip);

      expect(error.message).toContain("QuotaExceededError");
    }),
  );
});

describe("the desktop connection catalog", () => {
  const first = registrationOf("first");
  const second = registrationOf("second");
  const makeDesktop = () => {
    let raw: string | null = null;
    /** Whether secure storage answers, asked before each read and write. */
    const available = { next: () => true };
    vi.stubGlobal("window", {
      desktopBridge: {
        getConnectionCatalog: async () =>
          raw !== null && !available.next() ? { _tag: "Unavailable" } : raw,
        setConnectionCatalog: async (next: string) => {
          if (!available.next()) return false;
          raw = next;
          return true;
        },
      },
    });
    const open = Effect.gen(function* () {
      const catalog = yield* ConnectionStorage.makeCatalogStore(
        ConnectionStorage.makeCatalogBackend({} as never),
      );
      return {
        catalog,
        store: makeConnectionRegistrationStore(
          catalog,
          (operation, error) =>
            new Persistence.ConnectionPersistenceError({ operation, message: error.message }),
        ),
      };
    });
    return { available, open, stored: () => decodeCatalog(raw) };
  };

  it.effect("reports what it could not settle while secure storage is unavailable", () =>
    Effect.gen(function* () {
      const { available, open, stored } = makeDesktop();
      const { store } = yield* open;
      yield* store.register(first, [first.target]);
      yield* store.stage("second", second, [second.target], []);
      const before = stored();
      available.next = () => false;
      expect(
        yield* Effect.flip(store.confirm("second", second.target.environmentId, [])),
      ).toMatchObject({
        operation: "register-connection",
      });
      expect(yield* Effect.flip(store.discard("second"))).toMatchObject({
        operation: "discard-connection",
      });
      expect(stored()).toEqual(before);
    }),
  );

  it.effect("saves nothing when secure storage only answers again after the read", () =>
    Effect.gen(function* () {
      const { available, open, stored } = makeDesktop();
      const { store } = yield* open;
      yield* store.register(first, [first.target]);
      const before = stored();
      let asked = 0;
      available.next = () => ++asked > 1;
      expect(yield* Effect.flip(store.stage("second", second, [second.target], []))).toMatchObject({
        operation: "register-connection",
      });
      expect(stored()).toEqual(before);
    }),
  );

  it.effect("starts without saved connections while secure storage is unavailable", () =>
    Effect.gen(function* () {
      const { available, open, stored } = makeDesktop();
      yield* (yield* open).store.register(first, [first.target]);
      available.next = () => false;
      const { catalog, store } = yield* open;
      expect(yield* catalog.read).toEqual(emptyCatalog);
      available.next = () => true;
      yield* store.register(second, [second.target]);
      expect(stored().targets).toHaveLength(2);
    }),
  );
});

describe("IndexedDB connection recovery", () => {
  it.effect("reopens after a forced close and finalizes the current connection", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const makeDatabase = () =>
        Object.assign(new EventTarget(), {
          close: vi.fn(),
          transaction: () => ({
            objectStore: () => ({
              get: () => {
                const request = Object.assign(new EventTarget(), {
                  result: undefined,
                  error: null,
                });
                queueMicrotask(() => request.dispatchEvent(new Event("success")));
                return request;
              },
            }),
          }),
        }) as unknown as IDBDatabase;
      const first = makeDatabase();
      const second = makeDatabase();
      const databases = [first, second];
      let openCount = 0;
      const open = vi.fn(() => {
        const request = Object.assign(new EventTarget(), {
          result: databases[openCount++],
          error: null,
        });
        queueMicrotask(() => request.dispatchEvent(new Event("success")));
        return request;
      });
      vi.stubGlobal("indexedDB", { open });

      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        const environmentId = EnvironmentId.make("env");
        const threadId = ThreadId.make("thread");
        expect(Option.isNone(yield* cache.loadThread(environmentId, threadId))).toBe(true);
        expect(open).toHaveBeenCalledTimes(1);

        first.dispatchEvent(new Event("close"));
        const recovered = yield* Effect.all(
          [cache.loadThread(environmentId, threadId), cache.loadThread(environmentId, threadId)],
          { concurrency: 2 },
        );
        expect(recovered.every(Option.isNone)).toBe(true);
        expect(open).toHaveBeenCalledTimes(2);
      }).pipe(Effect.provide(ConnectionStorage.layer));

      expect(first.close).not.toHaveBeenCalled();
      expect(second.close).toHaveBeenCalledOnce();
    }),
  );
});

describe("IndexedDB connection closed without a close event", () => {
  it.effect("reopens and retries the failing operation once", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const closing = Object.assign(new EventTarget(), {
        close: vi.fn(),
        transaction: () => {
          // Chromium force-closed this connection; this tab never saw "close".
          throw new DOMException("The database connection is closing.", "InvalidStateError");
        },
      }) as unknown as IDBDatabase;
      const fresh = Object.assign(new EventTarget(), {
        close: vi.fn(),
        transaction: () => ({
          objectStore: () => ({
            get: () => {
              const request = Object.assign(new EventTarget(), { result: undefined, error: null });
              queueMicrotask(() => request.dispatchEvent(new Event("success")));
              return request;
            },
          }),
        }),
      }) as unknown as IDBDatabase;
      const databases = [closing, fresh];
      let openCount = 0;
      const open = vi.fn(() => {
        const request = Object.assign(new EventTarget(), {
          result: databases[openCount++],
          error: null,
        });
        queueMicrotask(() => request.dispatchEvent(new Event("success")));
        return request;
      });
      vi.stubGlobal("indexedDB", { open });

      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        const loaded = yield* cache.loadThread(EnvironmentId.make("env"), ThreadId.make("thread"));
        expect(Option.isNone(loaded)).toBe(true);
        expect(open).toHaveBeenCalledTimes(2);
      }).pipe(Effect.provide(ConnectionStorage.layer));
    }),
  );
});

describe("browser GitHub routing permissions", () => {
  it.effect("revokes across runtimes before storage events and resists stale catalog writes", () =>
    Effect.gen(function* () {
      const values = new Map<string, string>();
      const localStorage: Storage = {
        get length() {
          return values.size;
        },
        key: (index) => [...values.keys()][index] ?? null,
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => {
          values.set(key, value);
        },
        removeItem: (key) => {
          values.delete(key);
        },
        clear: () => {
          values.clear();
        },
      };
      const firstBrowser = Object.assign(new EventTarget(), { localStorage });
      const secondBrowser = Object.assign(new EventTarget(), { localStorage });
      const first = ConnectionStorage.makeBrowserPullRequestRoutingPermissions(firstBrowser);
      const second = ConnectionStorage.makeBrowserPullRequestRoutingPermissions(secondBrowser);
      const entry = {
        target: new PrimaryConnectionTarget({
          environmentId: EnvironmentId.make("first"),
          label: "First",
          httpBaseUrl: "http://localhost:3000",
          wsBaseUrl: "ws://localhost:3000",
        }),
        profile: Option.none(),
        enabled: true,
      };
      const other = {
        ...entry,
        target: new PrimaryConnectionTarget({
          ...entry.target,
          environmentId: EnvironmentId.make("second"),
        }),
      };
      expect(yield* first.get(entry)).toBe("off");
      yield* first.set(entry, "read-write");
      expect(yield* second.get(entry)).toBe("read-write");
      const oldPermissions = Option.getOrThrow(yield* Stream.runHead(first.changes));
      const staleCatalog = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.succeed(
          encodeCatalog({ ...emptyCatalog, githubRoutingPermissions: oldPermissions }),
        ),
        change: () => Effect.void,
      });
      yield* staleCatalog.read;
      const listening = yield* Deferred.make<void>();
      const revoked = yield* Deferred.make<void>();
      yield* second.changes.pipe(
        Stream.runForEach((permissions) =>
          Deferred.succeed(permissions.length > 0 ? listening : revoked, undefined),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(listening);

      yield* first.set(entry, "off");
      expect(yield* second.get(entry)).toBe("off");
      secondBrowser.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
      yield* Deferred.await(revoked);
      yield* second.set(other, "read");
      yield* staleCatalog.update((document) => ({ ...document, accountId: "updated" }));
      expect(yield* second.get(entry)).toBe("off");
      expect(yield* first.get(other)).toBe("read");
      expect(
        yield* ConnectionStorage.makeBrowserPullRequestRoutingPermissions(firstBrowser).get(entry),
      ).toBe("off");

      yield* first.set(entry, "read-write");
      yield* second.forget(entry.target.environmentId);
      expect(yield* first.get(entry)).toBe("off");
      expect(yield* first.get(other)).toBe("read");
      vi.spyOn(localStorage, "setItem").mockImplementation(() => {
        throw new Error("Storage unavailable");
      });
      expect(yield* first.set(entry, "read-write").pipe(Effect.flip)).toBeInstanceOf(
        ConnectionTransientError,
      );
      expect(yield* second.get(entry)).toBe("off");
    }),
  );
});
