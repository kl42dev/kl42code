import type {
  WsConnectAccount,
  WsConnectAdminUser,
  WsConnectCapabilities,
  WsConnectChangePasswordRequest,
  WsConnectCreateUserRequest,
  WsConnectLoginRequest,
  WsConnectListMyTeamsResponse,
  WsConnectResetPasswordRequest,
  WsConnectSessionLoadResult,
  WsConnectSessionResponse,
  WsConnectSessionSaveResult,
} from "@t3tools/contracts/wsConnectAuth";
import { normalizeWsConnectUrl } from "@t3tools/shared/relayUrl";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { managedRelaySessionAtom, type WsConnectSessionExpiry } from "./managedRelayState.ts";
import type { TeamHostDetachOutcome } from "./teamHostAdmin.ts";
import { createWsConnectAuthClient } from "./wsConnectAuthClient.ts";
import { isWsConnectRequestError, WsConnectRequestError } from "./wsConnectHttp.ts";
import {
  createWsConnectSettingsSession,
  wsConnectSettingsFailed,
  wsConnectSettingsIssue,
  wsConnectSettingsOk,
  wsConnectSettingsStale,
  type WsConnectSettingsIssue,
  type WsConnectSettingsResult,
  type WsConnectSettingsSession,
} from "./wsConnectSettings.ts";
import {
  createWsConnectRelayStore,
  emptyWsConnectMyTeams,
  wsConnectMyTeamsAtom,
  wsConnectSettingsCapabilitiesAtom,
} from "./wsConnectRelayStore.ts";
import { scheduleWsConnectWait, wsConnectWaitSeconds } from "./wsConnectSettingsRules.ts";

type UserId = WsConnectAccount["userId"];
type PendingAction =
  | "signIn"
  | "completeActivation"
  | "signOut"
  | "changePassword"
  | "listUsers"
  | "createUser"
  | "setUserStatus"
  | "resetUserPassword";

type AccountError =
  | "invalidCredentials"
  | "currentPasswordIncorrect"
  | "sessionExpired"
  | "accessDenied"
  | "invalidInput"
  | "usernameTaken"
  | "accountProtected"
  | "rateLimited"
  | "invalidResponse"
  | "unavailable"
  | "logoutFailed";

export interface WsConnectAccountState {
  readonly account: WsConnectAccount | null;
  readonly installationAdminRefused: boolean;
  readonly users: ReadonlyArray<WsConnectAdminUser> | null;
  readonly pending: PendingAction | null;
  readonly error: AccountError | null;
  readonly retryAfterSeconds: number | null;
  readonly notice:
    | "accessChanged"
    | "passwordChanged"
    | "userCreated"
    | "userStatusChanged"
    | "userPasswordReset"
    | null;
  readonly storageIssue: "readFailed" | "launchOnly" | "clearFailed" | null;
  readonly restoreStatus: "checking" | "failed" | null;
}

export interface WsConnectSessionStorage {
  readonly load: (origin: string) => Promise<WsConnectSessionLoadResult>;
  readonly save: (origin: string, token: string) => Promise<WsConnectSessionSaveResult>;
  readonly clear: (origin: string, token: string) => Promise<WsConnectSessionSaveResult>;
  readonly forget?: () => Promise<WsConnectSessionSaveResult>;
}

const emptyState: WsConnectAccountState = {
  account: null,
  installationAdminRefused: false,
  users: null,
  pending: null,
  error: null,
  retryAfterSeconds: null,
  notice: null,
  storageIssue: null,
  restoreStatus: null,
};

export const wsConnectAccountAtom = Atom.make(emptyState).pipe(
  Atom.keepAlive,
  Atom.withLabel("ws-connect:account"),
);

const wsConnectRestorePendingAtom = Atom.make(false).pipe(Atom.keepAlive);
export const wsConnectSessionLoadingAtom = Atom.make((get) => {
  const { pending } = get(wsConnectAccountAtom);
  return (
    get(wsConnectRestorePendingAtom) || pending === "signIn" || pending === "completeActivation"
  );
});

export const wsConnectInstallationAdminAtom = Atom.map(
  wsConnectAccountAtom,
  ({ account, installationAdminRefused }) => account?.role === "admin" && !installationAdminRefused,
);

export const teamHostDetachOutcomeAtom = Atom.make<
  (WsConnectSessionExpiry & { readonly outcome: TeamHostDetachOutcome }) | null
>(null).pipe(Atom.keepAlive, Atom.withLabel("ws-connect:team-host-detach-outcome"));

export const wsConnectOriginAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("ws-connect:origin"),
);

export { wsConnectMyTeamsAtom, wsConnectSettingsCapabilitiesAtom } from "./wsConnectRelayStore.ts";

export const wsConnectSettingsSessionAtom = Atom.make<WsConnectSettingsSession | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("ws-connect:settings-session"),
);

interface RelayBinding {
  readonly origin: string;
  readonly client: ReturnType<typeof createWsConnectAuthClient>;
}

export type WsConnectSessionController = ReturnType<typeof createWsConnectSessionController>;

function requestStatus(error: unknown) {
  return isWsConnectRequestError(error) ? error.status : "unavailable";
}

function isInstallationAdminRefusal(error: unknown) {
  return isWsConnectRequestError(error) && error.status === 403 && error.code === "admin_required";
}

function describeError(
  status: ReturnType<typeof requestStatus>,
  action: PendingAction,
): AccountError {
  switch (status) {
    case 400:
    case 413:
      return "invalidInput";
    case 401:
      return action === "signIn" ? "invalidCredentials" : "sessionExpired";
    case 403:
      return "accessDenied";
    case 409:
      return action === "createUser" ? "usernameTaken" : "accountProtected";
    case 429:
      return "rateLimited";
    case "invalidResponse":
      return status;
    default:
      return "unavailable";
  }
}

export function createWsConnectSessionController({
  registry,
  origin,
  fetch,
  storage,
}: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly origin?: string | null;
  readonly fetch: typeof globalThis.fetch;
  readonly storage?: WsConnectSessionStorage | undefined;
}) {
  let binding: RelayBinding | null = null;
  let initialized = false;
  let active: {
    readonly token: string;
    readonly expiresAtMillis: number;
    readonly lifetime: symbol;
  } | null = null;
  let revision = 0;
  let nextSettingsKey = 0;
  let lastTeamAccessNotice: WsConnectListMyTeamsResponse | null = null;
  let rejectedDuringChange = false;
  let expiry: Fiber.Fiber<void> | undefined;
  let cancelRetryWait: (() => void) | undefined;
  let canRestore = false;
  let startupRestore: Promise<void> | undefined;
  let storageQueue = Promise.resolve();
  let savedSession: {
    readonly revision: number;
    readonly origin: string;
    readonly token: string;
  } | null = null;
  let refreshing:
    | {
        readonly revision: number;
        readonly token: string | undefined;
        readonly request: Promise<void>;
      }
    | undefined;

  const state = () => registry.get(wsConnectAccountAtom);
  const restorePending = (pending: boolean) => registry.set(wsConnectRestorePendingAtom, pending);
  const cancelRestore = () => {
    startupRestore = undefined;
    restorePending(false);
  };
  const capabilities = () => registry.get(wsConnectSettingsCapabilitiesAtom);
  const usesInvitations = () => capabilities().value?.accountAdminV2 === true;

  const relayStore = createWsConnectRelayStore(
    registry,
    () => binding?.client,
    () => active?.token,
    rejectSession,
  );

  async function discoverSettings(
    refresh = true,
    preserveInvitations = false,
  ): Promise<WsConnectSettingsResult<WsConnectCapabilities>> {
    const target = binding;
    if (!target) return wsConnectSettingsStale;
    try {
      const discovered = await relayStore.loadCapabilities(refresh, preserveInvitations);
      return binding === target ? wsConnectSettingsOk(discovered) : wsConnectSettingsStale;
    } catch (error) {
      return binding === target
        ? { status: "error", issue: wsConnectSettingsIssue(error) }
        : wsConnectSettingsStale;
    }
  }
  const update = (patch: Partial<WsConnectAccountState>) =>
    registry.set(wsConnectAccountAtom, { ...state(), ...patch });
  const clearRetryWait = () => {
    cancelRetryWait?.();
    cancelRetryWait = undefined;
  };
  const setStorageIssue = (issue: WsConnectAccountState["storageIssue"]) => {
    if (state().storageIssue !== issue) update({ storageIssue: issue });
  };

  const enqueueStorage = <A>(operation: () => Promise<A>) => {
    const result = storageQueue.then(operation);
    storageQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const persist = (origin: string, token: string) => {
    if (!storage) return Promise.resolve();
    const started = revision;
    return enqueueStorage(async () => {
      const status = await Promise.resolve()
        .then(() => storage.save(origin, token))
        .catch(() => "launchOnly" as const);
      if (status === "saved") savedSession = { revision: started, origin, token };
      if (revision === started) setStorageIssue(status === "saved" ? null : status);
    });
  };

  const clear = (next: Partial<WsConnectAccountState>, forgetSaved = false) => {
    const previous = revision;
    const token = active?.token;
    const origin = binding?.origin;
    const started = ++revision;
    active = null;
    canRestore = false;
    rejectedDuringChange = false;
    expiry?.interruptUnsafe();
    expiry = undefined;
    clearRetryWait();
    registry.set(teamHostDetachOutcomeAtom, null);
    registry.set(managedRelaySessionAtom, null);
    registry.set(wsConnectSettingsSessionAtom, null);
    relayStore.reset(false);
    lastTeamAccessNotice = null;
    registry.set(wsConnectAccountAtom, { ...emptyState, ...next });
    cancelRestore();
    if (!storage) return Promise.resolve();
    return enqueueStorage(async () => {
      // Rotation can leave the prior token on disk if secure storage is temporarily locked.
      const saved =
        savedSession?.revision === previous && savedSession.origin === origin ? savedSession : null;
      const expected = saved?.token ?? token;
      const status = await Promise.resolve()
        .then(async () => {
          if (forgetSaved && storage.forget) return storage.forget();
          if (origin === undefined) return "saved";
          if (expected !== undefined) return storage.clear(origin, expected);
          if (!forgetSaved) return "saved";
          const loaded = await storage.load(origin);
          if (loaded.status !== "ready") return "clearFailed";
          return loaded.token === null ? "saved" : storage.clear(origin, loaded.token);
        })
        .catch(() => "clearFailed" as const);
      if (saved || forgetSaved) savedSession = null;
      if (revision === started) setStorageIssue(status === "saved" ? null : status);
    });
  };

  const setOrigin = (value: string | null) => {
    const next = value === null ? null : normalizeWsConnectUrl(value);
    if (value !== null && next === null) {
      throw new WsConnectRequestError({ status: "invalidResponse" });
    }
    if (initialized && (binding?.origin ?? null) === next) return Promise.resolve();
    const previous = binding;
    const token =
      active?.token ??
      (previous && savedSession?.origin === previous.origin ? savedSession.token : undefined);
    const cleared = initialized ? clear({}, true) : Promise.resolve();
    if (previous && token !== undefined) {
      void previous.client.logout(token).catch(() => undefined);
    }
    const first = !initialized;
    if (first) canRestore = next !== null && storage !== undefined;
    initialized = true;
    binding =
      next === null ? null : { origin: next, client: createWsConnectAuthClient(next, fetch) };
    relayStore.reset(true);
    Atom.batch(() => {
      if (first) {
        if (origin === undefined && canRestore) startupRestore = refreshSession();
        else restorePending(false);
      }
      registry.set(wsConnectOriginAtom, next);
    });
    return cleared;
  };

  if (origin !== undefined) void setOrigin(origin);
  else restorePending(true);

  const expire = () => clear({ error: "sessionExpired" });

  function rejectSession() {
    // The old token can be revoked before the password response delivers its successor.
    if (state().pending === "changePassword") {
      rejectedDuringChange = true;
      return;
    }
    return expire();
  }

  function applySession(
    origin: string,
    token: string,
    { account, expiresAt }: WsConnectSessionResponse,
  ) {
    const expiresAtMillis = Date.parse(expiresAt);
    const now = Effect.runSync(Clock.currentTimeMillis);
    const previousAccount = state().account;
    if (previousAccount && previousAccount.userId !== account.userId) {
      throw new WsConnectRequestError({ status: 401 });
    }
    if (!Number.isFinite(expiresAtMillis)) {
      throw new WsConnectRequestError({ status: "invalidResponse" });
    }
    if (expiresAtMillis <= now) throw new WsConnectRequestError({ status: 401 });

    const changedToken = token !== active?.token;
    const lifetime = active?.lifetime ?? Symbol();
    if (previousAccount === null) {
      registry.set(teamHostDetachOutcomeAtom, null);
      relayStore.reset(false);
    }
    active = { token, expiresAtMillis, lifetime };
    canRestore = false;
    if (changedToken) rejectedDuringChange = false;
    if (changedToken) {
      const issued = revision;
      registry.set(managedRelaySessionAtom, {
        kind: "ws-connect",
        accountId: account.userId,
        registryOrigin: origin,
        registryRole: account.role,
        registryLifetime: lifetime,
        readAccessToken: () =>
          Clock.currentTimeMillis.pipe(
            Effect.map((now) => {
              if (issued !== revision || active?.token !== token || rejectedDuringChange)
                return null;
              if (active.expiresAtMillis > now) return token;
              void expire();
              return null;
            }),
          ),
        onUnauthorized: (rejected, onExpired) => {
          if (issued !== revision || active?.token !== rejected || rejected !== token) return;
          void rejectSession();
          if (revision === issued + 1 && active === null && state().error === "sessionExpired") {
            onExpired?.({ origin, accountId: account.userId, lifetime });
          }
        },
        relayData: {
          capabilities: (refresh) => {
            if (issued !== revision || active?.token !== token) {
              return Promise.reject(new WsConnectRequestError({ status: "unavailable" }));
            }
            return relayStore.loadCapabilities(refresh);
          },
          listMyTeams: (refresh, signal, admit) =>
            issued === revision
              ? relayStore.loadTeams(token, refresh, signal, admit)
              : Promise.reject(new WsConnectRequestError({ status: "unavailable" })),
          invalidateDiscovery: () => {
            if (issued === revision && active?.token === token) relayStore.invalidateDiscovery();
          },
          refreshTeamAccess: () =>
            issued === revision ? refreshAfterAccessChange("team", token) : Promise.resolve(null),
        },
        onInstallationAdminRefused: () => {
          if (issued !== revision || active?.token !== token || rejectedDuringChange) return;
          return refreshAfterAccessChange("installation", token, true);
        },
      });
    } else if (previousAccount?.role !== account.role) {
      const session = registry.get(managedRelaySessionAtom);
      if (session?.kind === "ws-connect") {
        registry.set(managedRelaySessionAtom, { ...session, registryRole: account.role });
      }
    }
    update({
      account,
      installationAdminRefused: false,
      restoreStatus: null,
      ...(previousAccount === null ? { error: null } : {}),
      ...(account.role === "member" ? { users: null } : {}),
      ...(previousAccount?.role === "admin" && account.role === "member"
        ? { notice: "accessChanged" as const }
        : {}),
    });
    restorePending(false);
    if (previousAccount?.role !== account.role && binding) {
      bindSettingsSession(binding.client);
    }
    expiry?.interruptUnsafe();
    expiry = Effect.runFork(
      Effect.sleep(expiresAtMillis - now).pipe(
        Effect.andThen(
          Effect.sync(() => {
            expiry = undefined;
            void expire();
          }),
        ),
      ),
    );
  }

  async function run(action: PendingAction, operation: (current: () => boolean) => Promise<void>) {
    if (state().pending) return;
    const started = revision;
    const current = () => started === revision;
    clearRetryWait();
    update({ pending: action, error: null, retryAfterSeconds: null, notice: null });
    if (action === "signIn") cancelRestore();
    try {
      await operation(current);
    } catch (error) {
      if (!current()) return;
      const status = requestStatus(error);
      if (
        action === "changePassword" &&
        status === 401 &&
        isWsConnectRequestError(error) &&
        error.code === "invalid_credentials"
      ) {
        update({ error: "currentPasswordIncorrect" });
      } else if (status === 401 && action !== "signIn") {
        await expire();
      } else if (isInstallationAdminRefusal(error) && action !== "signIn") {
        await refreshAfterAccessChange("installation", active?.token);
      } else if (isWsConnectRequestError(error) && error.code === "invitation_required") {
        registry.set(wsConnectSettingsCapabilitiesAtom, {
          ...capabilities(),
          value: { ...capabilities().value, accountAdminV2: true },
          legacyWriteBlocked: true,
        });
        await relayStore.pendingCapabilities()?.catch(() => undefined);
        if (current()) await discoverSettings(true, true);
      } else {
        const waitSeconds =
          status === 429 ? wsConnectWaitSeconds(wsConnectSettingsIssue(error)) : undefined;
        update({
          error: describeError(status, action),
          retryAfterSeconds: waitSeconds ?? null,
          ...(status === 403 ? { users: null } : {}),
        });
        cancelRetryWait = scheduleWsConnectWait(waitSeconds, () => {
          cancelRetryWait = undefined;
          if (current()) update({ error: null, retryAfterSeconds: null });
        });
      }
    } finally {
      if (current()) {
        if (rejectedDuringChange) await expire();
        else update({ pending: null });
      }
    }
  }

  const upsertUser = (user: WsConnectAdminUser) => {
    const users = state().users;
    if (!users) return;
    update({
      users: users.some((entry) => entry.userId === user.userId)
        ? users.map((entry) => (entry.userId === user.userId ? user : entry))
        : [...users, user],
    });
  };

  function bindSettingsSession(client: RelayBinding["client"]) {
    const key = ++nextSettingsKey;
    const currentSettings = () => registry.get(wsConnectSettingsSessionAtom)?.key === key;
    const session = createWsConnectSettingsSession(
      key,
      client,
      {
        getSnapshot: () =>
          currentSettings() ? registry.get(wsConnectMyTeamsAtom) : emptyWsConnectMyTeams,
        subscribe: (listener) => registry.subscribe(wsConnectMyTeamsAtom, listener),
        load: relayStore.loadTeams,
        refreshAfterMutation: async () => {
          const token = active?.token;
          if (!token || !currentSettings()) return;
          relayStore.invalidateTeams();
          await relayStore.loadTeams(token).catch(() => undefined);
        },
      },
      async (capability, admin, operation, after) => {
        const token = active?.token;
        const current = () => currentSettings() && active?.token === token && !rejectedDuringChange;
        if (!token || !current()) return wsConnectSettingsStale;
        if (admin && !registry.get(wsConnectInstallationAdminAtom))
          return wsConnectSettingsFailed("accessDenied");
        if (capabilities().value?.[capability] !== true) {
          return wsConnectSettingsFailed("featureUnavailable");
        }
        try {
          const value = await operation(token);
          if (!current()) return wsConnectSettingsStale;
          if (after) await after(value);
          return wsConnectSettingsOk(value);
        } catch (error) {
          if (!current()) return wsConnectSettingsStale;
          const issue = wsConnectSettingsIssue(error);
          if (requestStatus(error) === 401 || issue.code === "sessionExpired") {
            await rejectSession();
          } else if (isInstallationAdminRefusal(error)) {
            await refreshAfterAccessChange("installation", token);
          } else if (
            issue.code === "teamAdminRequired" ||
            issue.code === "teamUnavailable" ||
            issue.code === "libraryAccessDenied"
          ) {
            await refreshAfterAccessChange("team", token);
          }
          return { status: "error", issue };
        }
      },
      (user) => {
        upsertUser(user);
        if (state().account?.userId !== user.userId || !active || !binding) return;
        if (!user.enabled) return clear({ error: "sessionExpired" });
        const { enabled: _enabled, ...account } = user;
        applySession(binding.origin, active.token, {
          account,
          expiresAt: DateTime.formatIso(DateTime.makeUnsafe(active.expiresAtMillis)),
        });
      },
      ({ userId, displayName }) => {
        const { account, users } = state();
        const withDisplayName = <A extends WsConnectAccount>({
          displayName: _previousName,
          ...entry
        }: A) => ({ ...entry, ...(displayName === undefined ? {} : { displayName }) });
        update({
          account: account?.userId === userId ? withDisplayName(account) : account,
          users:
            users?.map((user) => (user.userId === userId ? withDisplayName(user) : user)) ?? null,
        });
      },
      (id) => {
        if (state().account?.userId === id) return clear({});
        const users = state().users;
        if (users) update({ users: users.filter(({ userId }) => userId !== id) });
      },
      () => clear({}),
    );
    registry.set(wsConnectSettingsSessionAtom, session);
  }

  function activationIssue(error: unknown): WsConnectSettingsIssue {
    return requestStatus(error) === 401
      ? { code: "invalidInvitation" }
      : wsConnectSettingsIssue(error);
  }

  function legacyWriteAllowed() {
    if (!usesInvitations()) return true;
    registry.set(wsConnectSettingsCapabilitiesAtom, {
      ...capabilities(),
      legacyWriteBlocked: true,
    });
    return false;
  }

  const runAdmin = (
    action: PendingAction,
    operation: (
      client: RelayBinding["client"],
      token: string,
      current: () => boolean,
    ) => Promise<void>,
  ) => {
    const token = active?.token;
    const client = binding?.client;
    if (!client || token === undefined || !registry.get(wsConnectInstallationAdminAtom))
      return Promise.resolve();
    return run(action, (current) =>
      operation(
        client,
        token,
        () => current() && active?.token === token && registry.get(wsConnectInstallationAdminAtom),
      ),
    );
  };

  async function verifySession(
    { origin, client }: RelayBinding,
    token: string | undefined,
    started: number,
    current: () => boolean,
  ) {
    const restoring = token === undefined;
    if (restoring && storage) {
      try {
        const loaded = await enqueueStorage(async () => {
          const result = await storage.load(origin);
          if (result.status === "ready") {
            savedSession =
              result.token === null ? null : { revision: started, origin, token: result.token };
          }
          return result;
        });
        if (!current()) return;
        setStorageIssue(loaded.status === "ready" ? null : loaded.status);
        if (loaded.status !== "ready") return;
        token = loaded.token ?? undefined;
      } catch {
        if (current()) setStorageIssue("readFailed");
        return;
      }
    }
    if (!current()) return;
    if (token === undefined) {
      canRestore = false;
      if (state().restoreStatus !== null) update({ restoreStatus: null });
      return;
    }
    if (restoring) update({ restoreStatus: "checking" });
    try {
      const session = await client.session(token);
      if (current()) applySession(origin, token, session);
    } catch (error) {
      if (!current()) return;
      if (requestStatus(error) === 401) await rejectSession();
      else if (restoring) update({ restoreStatus: "failed" });
    }
  }

  function refreshSession() {
    if (!binding) return Promise.resolve();
    const token = active?.token;
    if (token === undefined && (!canRestore || state().pending !== null)) {
      return Promise.resolve();
    }
    const started = revision;
    if (refreshing?.revision === started && refreshing.token === token) return refreshing.request;
    const current = () => started === revision && active?.token === token;
    const request = verifySession(binding, token, started, current).finally(() => {
      if (refreshing?.revision === started && refreshing.token === token) {
        refreshing = undefined;
        if (token === undefined && current()) restorePending(false);
      }
    });
    refreshing = { revision: started, token, request };
    if (token === undefined) restorePending(true);
    return request;
  }

  function refreshAfterAccessChange(
    scope: "team",
    token: string,
  ): Promise<WsConnectListMyTeamsResponse | null>;
  function refreshAfterAccessChange(
    scope: "installation",
    token: string | undefined,
    installationAdminRefused?: boolean,
  ): Promise<void>;
  function refreshAfterAccessChange(
    scope: "team" | "installation",
    token: string | undefined,
    installationAdminRefused = false,
  ) {
    const current = token && active?.token === token && !rejectedDuringChange;
    if (scope === "installation") {
      if (!current) return Promise.resolve();
      update({
        users: null,
        ...(installationAdminRefused ? { installationAdminRefused } : {}),
      });
      return refreshSession();
    }
    if (!current) return Promise.resolve(null);
    const previous = registry.get(wsConnectMyTeamsAtom).value?.teams ?? [];
    const started = revision;
    relayStore.invalidateTeams();
    return relayStore
      .loadTeams(token, true)
      .then((result) => {
        if (revision === started && active?.token === token && lastTeamAccessNotice !== result) {
          const roles = new Map(
            result.teams
              .filter(({ archivedAt }) => archivedAt === null)
              .map(({ id, role }) => [id, role]),
          );
          if (
            previous.some(
              ({ id, archivedAt, role }) =>
                archivedAt === null &&
                (!roles.has(id) || (role === "admin" && roles.get(id) !== "admin")),
            )
          ) {
            lastTeamAccessNotice = result;
            update({ notice: "accessChanged" });
          }
        }
        return result;
      })
      .catch(() => null);
  }

  return {
    setOrigin,
    discoverSettings: (scope?: { readonly accountId: string | null }) =>
      scope === undefined || scope.accountId === (state().account?.userId ?? null)
        ? discoverSettings(scope === undefined)
        : Promise.resolve(wsConnectSettingsStale),
    redeemInvitation: async (
      code: string,
      signal?: AbortSignal,
    ): Promise<
      WsConnectSettingsResult<Awaited<ReturnType<RelayBinding["client"]["redeemInvitation"]>>>
    > => {
      if (!binding || active || state().pending || signal?.aborted) return wsConnectSettingsStale;
      if (!usesInvitations()) return wsConnectSettingsFailed("featureUnavailable");
      const started = revision;
      const current = () => started === revision && !active && !signal?.aborted;
      try {
        const redeemed = await binding.client.redeemInvitation(code.trim(), signal);
        return current() ? wsConnectSettingsOk(redeemed) : wsConnectSettingsStale;
      } catch (error) {
        return current()
          ? { status: "error", issue: activationIssue(error) }
          : wsConnectSettingsStale;
      }
    },
    completeActivation: async (
      ticket: string,
      input: Parameters<RelayBinding["client"]["completeActivation"]>[1],
      signal?: AbortSignal,
    ): Promise<WsConnectSettingsResult<void>> => {
      if (!binding || active || state().pending || signal?.aborted) return wsConnectSettingsStale;
      if (!usesInvitations()) return wsConnectSettingsFailed("featureUnavailable");
      const { client, origin } = binding;
      const started = ++revision;
      const current = () => started === revision && !signal?.aborted;
      clearRetryWait();
      update({
        pending: "completeActivation",
        error: null,
        retryAfterSeconds: null,
        notice: null,
        restoreStatus: null,
      });
      cancelRestore();
      try {
        const auth = await client.completeActivation(ticket, input, signal);
        if (!current()) return wsConnectSettingsStale;
        applySession(origin, auth.accessToken, auth);
        await persist(origin, auth.accessToken);
        return started === revision ? wsConnectSettingsOk(undefined) : wsConnectSettingsStale;
      } catch (error) {
        return current()
          ? { status: "error", issue: activationIssue(error) }
          : wsConnectSettingsStale;
      } finally {
        if (started === revision) update({ pending: null });
      }
    },
    refreshSession() {
      // Join startup even when the host awaits other address work before refreshing.
      const request = startupRestore;
      startupRestore = undefined;
      return request ?? refreshSession();
    },
    signIn: (input: WsConnectLoginRequest) => {
      if (!binding || active || state().pending || state().retryAfterSeconds !== null) {
        return Promise.resolve();
      }
      const { client, origin } = binding;
      revision += 1;
      if (state().restoreStatus === "checking") update({ restoreStatus: "failed" });
      return run("signIn", async (current) => {
        const { deviceLabel, ...credentials } = input;
        const auth = await client.login(
          usesInvitations() && deviceLabel !== undefined
            ? { ...credentials, deviceLabel }
            : credentials,
        );
        if (!current()) return;
        applySession(origin, auth.accessToken, auth);
        await persist(origin, auth.accessToken);
      });
    },
    signOut: async () => {
      const client = binding?.client;
      const token = active?.token;
      const cleared = clear({ pending: "signOut" });
      const started = revision;
      try {
        if (client && token !== undefined) await client.logout(token);
      } catch (error) {
        if (started === revision && requestStatus(error) !== 401) {
          update({ error: "logoutFailed" });
        }
      } finally {
        await cleared;
        if (started === revision) update({ pending: null });
      }
    },
    changePassword: (input: WsConnectChangePasswordRequest) => {
      const token = active?.token;
      if (!binding || token === undefined) return Promise.resolve();
      const { client, origin } = binding;
      return run("changePassword", async (current) => {
        const auth = await client.changePassword(token, input);
        if (!current()) return;
        applySession(origin, auth.accessToken, auth);
        update({ notice: "passwordChanged" });
        await persist(origin, auth.accessToken);
      });
    },
    listUsers: () =>
      runAdmin("listUsers", async (client, token, current) => {
        const { users } = await client.listUsers(token);
        if (current()) update({ users });
      }),
    createUser: (input: WsConnectCreateUserRequest) =>
      runAdmin("createUser", async (client, token, current) => {
        if (!legacyWriteAllowed()) return;
        const { user } = await client.createUser(token, input);
        if (!current()) return;
        upsertUser(user);
        update({ notice: "userCreated" });
      }),
    setUserEnabled: (userId: UserId, enabled: boolean) =>
      runAdmin("setUserStatus", async (client, token, current) => {
        const { user } = await client.setUserStatus(token, userId, { enabled });
        if (!current()) return;
        upsertUser(user);
        update({ notice: "userStatusChanged" });
      }),
    resetUserPassword: (userId: UserId, input: WsConnectResetPasswordRequest) =>
      runAdmin("resetUserPassword", async (client, token, current) => {
        if (!legacyWriteAllowed()) return;
        await client.resetPassword(token, userId, input);
        if (current()) update({ notice: "userPasswordReset" });
      }),
  };
}
