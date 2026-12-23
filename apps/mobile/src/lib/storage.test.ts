import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { wsConnectOriginAtom } from "@t3tools/client-runtime/relay";

const mocks = vi.hoisted(() => {
  const values = new Map<string, string>();
  let preferencesJson: string | null = null;
  let preferencesUpdatedAt = 0;
  let loadPreferencesFails = false;
  let savePreferencesFails = false;
  return {
    clear: () => {
      values.clear();
      preferencesJson = null;
      preferencesUpdatedAt = 0;
      loadPreferencesFails = false;
      savePreferencesFails = false;
    },
    getStoredValue: (key: string) => values.get(key) ?? null,
    fetchRelay: vi.fn<typeof globalThis.fetch>(),
    getPreferencesJson: () => preferencesJson,
    setPreferencesJson: (value: string, updatedAt: number) => {
      preferencesJson = value;
      preferencesUpdatedAt = updatedAt;
    },
    setDatabaseFailures: (load: boolean, save: boolean) => {
      loadPreferencesFails = load;
      savePreferencesFails = save;
    },
    getItemAsync: vi.fn((key: string) => Promise.resolve(values.get(key) ?? null)),
    setItemAsync: vi.fn((key: string, value: string) => {
      values.set(key, value);
      return Promise.resolve();
    }),
    deleteItemAsync: vi.fn((key: string) => {
      values.delete(key);
      return Promise.resolve();
    }),
    database: {
      closeAsync: vi.fn(() => Promise.resolve()),
      execAsync: vi.fn(() => Promise.resolve()),
      withExclusiveTransactionAsync: vi.fn(
        (run: (transaction: { execAsync: () => Promise<void> }) => Promise<void>) =>
          run({ execAsync: () => Promise.resolve() }),
      ),
      getFirstAsync: vi.fn((sql: string) => {
        if (sql.includes("PRAGMA user_version")) {
          return Promise.resolve({ user_version: 1 });
        }
        if (loadPreferencesFails) {
          return Promise.reject(new Error("database unavailable"));
        }
        return Promise.resolve(
          preferencesJson === null
            ? null
            : { payload: preferencesJson, updatedAt: preferencesUpdatedAt },
        );
      }),
      runAsync: vi.fn((_sql: string, payload?: unknown, updatedAt?: unknown) => {
        if (savePreferencesFails) {
          return Promise.reject(new Error("database unavailable"));
        }
        if (typeof payload === "string") {
          preferencesJson = payload;
        }
        if (typeof updatedAt === "number") {
          preferencesUpdatedAt = updatedAt;
        }
        return Promise.resolve();
      }),
    },
  };
});

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => null,
}));

vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: "fixture",
  deleteItemAsync: mocks.deleteItemAsync,
  getItemAsync: mocks.getItemAsync,
  setItemAsync: mocks.setItemAsync,
}));

vi.mock("expo-sqlite", () => ({
  openDatabaseAsync: vi.fn(() => Promise.resolve(mocks.database)),
}));

vi.mock("expo-crypto", () => ({
  getRandomBytes: vi.fn(() => new Uint8Array(16)),
}));

vi.mock("expo-constants", () => ({
  default: { expoConfig: { extra: { wsConnect: { url: "https://baked.example.test" } } } },
}));

vi.mock("../features/cloud/wsConnectFetch", () => ({ fetchWsConnect: mocks.fetchRelay }));

vi.mock("react-native", () => ({
  AppState: { currentState: "active" },
  Platform: {
    OS: "ios",
  },
}));

import { loadPreferences, savePreferencesPatch } from "../persistence/imperative";
import { appAtomRegistry } from "../state/atom-registry";
import { wsConnectAddressController, wsConnectController } from "../features/cloud/wsConnect";

describe("mobile connection storage", () => {
  beforeEach(() => {
    mocks.clear();
    vi.clearAllMocks();
  });

  it("persists tab order and team host choices locally and retains it when another preference changes", async () => {
    const navigationTabOrder = ["usage", "threads", "pullRequests"];
    const hiddenNavigationTabs = ["issues", "home"];
    const teamHostIntents = [
      {
        relayOrigin: "https://relay.example.test",
        accountId: "user",
        teamId: "team",
        enrollmentId: "host",
        approvalId: "approval",
      },
    ];
    await savePreferencesPatch({ navigationTabOrder, hiddenNavigationTabs, teamHostIntents });
    await savePreferencesPatch({ baseFontSize: 19 });
    await expect(loadPreferences()).resolves.toEqual({
      navigationTabOrder,
      hiddenNavigationTabs,
      teamHostIntents,
      baseFontSize: 19,
    });
  });

  it("ignores invalid tab-order entries and relay addresses without dropping other saved preferences", async () => {
    mocks.setPreferencesJson(
      JSON.stringify({
        navigationTabOrder: ["usage", null, 4, "threads"],
        hiddenNavigationTabs: ["home", null],
        wsConnectUrl: "https://relay.example.test/unexpected-path",
        baseFontSize: 18,
      }),
      1,
    );
    await expect(loadPreferences()).resolves.toEqual({
      navigationTabOrder: ["usage", "threads"],
      hiddenNavigationTabs: ["home"],
      baseFontSize: 18,
    });
  });

  it("restores the relay override and removes its SecureStore sign-in when cleared", async () => {
    const key = "t3code.ws-connect.session";
    const origin = "https://override.example.test";
    mocks.setPreferencesJson(
      JSON.stringify({ wsConnectUrl: " https://OVERRIDE.example.test:443/ ", baseFontSize: 18 }),
      1,
    );
    await mocks.setItemAsync(key, JSON.stringify({ origin, token: "a".repeat(43) }));
    mocks.fetchRelay
      .mockReset()
      .mockResolvedValueOnce(
        Response.json({
          account: {
            userId: "de77443d-b1c9-49a7-80cd-60a18e01c351",
            username: "admin",
            role: "admin",
          },
          expiresAt: "2099-01-01T00:00:00.000Z",
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    await wsConnectAddressController.load();
    expect(appAtomRegistry.get(wsConnectOriginAtom)).toBe(origin);
    expect((await loadPreferences()).wsConnectUrl).toBe(origin);
    await wsConnectController.refreshSession();
    expect(await wsConnectAddressController.change("", async () => true)).toBe("saved");
    expect(appAtomRegistry.get(wsConnectOriginAtom)).toBe("https://baked.example.test");
    expect(mocks.getStoredValue(key) === null).toBe(true);
    expect(await loadPreferences()).toEqual({ wsConnectUrl: null, baseFontSize: 18 });
    await wsConnectController.refreshSession();
    expect(mocks.fetchRelay.mock.calls.map(([url]) => String(url))).toEqual([
      `${origin}/v1/ws-connect/auth/session`,
      `${origin}/v1/ws-connect/auth/logout`,
    ]);
  });

  it("loads legacy preferences when SQLite is unavailable", async () => {
    mocks.setDatabaseFailures(true, true);
    const legacy = { baseFontSize: 17, followUpBehavior: "steer" };
    await mocks.setItemAsync("t3code.preferences", JSON.stringify(legacy));

    await expect(loadPreferences()).resolves.toEqual(legacy);
  });

  it.each(["sqlite", "secure storage"] as const)(
    "stores Restart in %s with a follow-up value older clients can read",
    async (storage) => {
      if (storage === "secure storage") mocks.setDatabaseFailures(true, true);
      const preferences = { baseFontSize: 19, followUpBehavior: "restart" } as const;
      await expect(savePreferencesPatch(preferences)).resolves.toEqual(preferences);
      const payload =
        storage === "sqlite"
          ? mocks.getPreferencesJson()
          : (
              JSON.parse(mocks.getStoredValue("t3code.preferences.fallback") ?? "") as {
                readonly payload: string;
              }
            ).payload;
      const stored = JSON.parse(payload ?? "");
      const legacyFollowUpBehavior =
        stored.followUpBehavior === "queue" || stored.followUpBehavior === "steer"
          ? stored.followUpBehavior
          : undefined;
      expect(legacyFollowUpBehavior).toBe("queue");
      await expect(loadPreferences()).resolves.toEqual(preferences);
      await savePreferencesPatch({ followUpBehavior: "queue" });
      await expect(loadPreferences()).resolves.toEqual({
        ...preferences,
        followUpBehavior: "queue",
      });
    },
  );

  it("falls back to secure storage when SQLite cannot save preferences", async () => {
    mocks.setDatabaseFailures(true, true);
    await expect(savePreferencesPatch({ baseFontSize: 19 })).resolves.toEqual({ baseFontSize: 19 });
    const fallback = JSON.parse(mocks.getStoredValue("t3code.preferences.fallback") ?? "") as {
      readonly payload: string;
      readonly updatedAt: number;
    };
    expect(JSON.parse(fallback.payload)).toEqual({ baseFontSize: 19 });
    expect(fallback.updatedAt).toEqual(expect.any(Number));
  });

  it("discards malformed saved PR and issue views without discarding other preferences", async () => {
    const validView = {
      id: "reviewing",
      name: "Review queue",
      environmentId: null,
      query: "bug",
      controls: { state: "open", involvement: "reviewing", filters: {}, sort: "updated" },
    } as const;
    const validIssueView = {
      id: "assigned",
      name: "Assigned",
      query: "",
      state: "open",
      involvement: "assigned",
      sort: "updated",
      labels: ["bug"],
      assignee: { login: "octocat", name: null },
    } as const;
    mocks.setPreferencesJson(
      JSON.stringify({
        baseFontSize: 17,
        pullRequestSavedViews: [
          validView,
          {
            ...validView,
            id: "invalid",
            name: "Broken",
            controls: { ...validView.controls, sort: "unknown" },
          },
        ],
        issueSavedViews: [validIssueView, { ...validIssueView, id: "invalid", involvement: "x" }],
      }),
      10,
    );
    expect(await loadPreferences()).toEqual({
      baseFontSize: 17,
      pullRequestSavedViews: [validView],
      issueSavedViews: [validIssueView],
    });
  });

  it("reconciles fallback preferences after SQLite recovers", async () => {
    mocks.setPreferencesJson(JSON.stringify({ baseFontSize: 15 }), 10);
    await mocks.setItemAsync(
      "t3code.preferences.fallback",
      JSON.stringify({
        payload: JSON.stringify({ baseFontSize: 19 }),
        updatedAt: 20,
      }),
    );

    await expect(loadPreferences()).resolves.toEqual({ baseFontSize: 19 });
    expect(JSON.parse(mocks.getPreferencesJson() ?? "")).toEqual({ baseFontSize: 19 });
    expect(mocks.getStoredValue("t3code.preferences.fallback")).toBeNull();
  });

  it("ignores a stale fallback when its previous deletion failed", async () => {
    mocks.setPreferencesJson(JSON.stringify({ baseFontSize: 21 }), 30);
    await mocks.setItemAsync(
      "t3code.preferences.fallback",
      JSON.stringify({
        payload: JSON.stringify({ baseFontSize: 19 }),
        updatedAt: 20,
      }),
    );

    await expect(loadPreferences()).resolves.toEqual({ baseFontSize: 21 });
    expect(JSON.parse(mocks.getPreferencesJson() ?? "")).toEqual({ baseFontSize: 21 });
    expect(mocks.getStoredValue("t3code.preferences.fallback")).toBeNull();
  });

  it("keeps SQLite authoritative when stale legacy preferences remain", async () => {
    mocks.setPreferencesJson(JSON.stringify({ baseFontSize: 21 }), 30);
    await mocks.setItemAsync("t3code.preferences", JSON.stringify({ baseFontSize: 19 }));

    await expect(loadPreferences()).resolves.toEqual({ baseFontSize: 21 });
    expect(JSON.parse(mocks.getPreferencesJson() ?? "")).toEqual({ baseFontSize: 21 });
  });
});
