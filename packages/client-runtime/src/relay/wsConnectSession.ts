import type {
  WsConnectAccount,
  WsConnectAdminUser,
  WsConnectChangePasswordRequest,
  WsConnectCreateUserRequest,
  WsConnectLoginRequest,
  WsConnectResetPasswordRequest,
  WsConnectSessionLoadResult,
  WsConnectSessionResponse,
  WsConnectSessionSaveResult,
} from "@t3tools/contracts/wsConnectAuth";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { managedRelaySessionAtom } from "./managedRelayState.ts";
import {
  createWsConnectAuthClient,
  isWsConnectRequestError,
  WsConnectRequestError,
} from "./wsConnectAuthClient.ts";

type UserId = WsConnectAccount["userId"];
type PendingAction =
  | "signIn"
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
  readonly users: ReadonlyArray<WsConnectAdminUser> | null;
  readonly pending: PendingAction | null;
  readonly error: AccountError | null;
  readonly notice:
    | "passwordChanged"
    | "userCreated"
    | "userStatusChanged"
    | "userPasswordReset"
    | null;
  readonly storageIssue: "readFailed" | "launchOnly" | "clearFailed" | null;
  readonly restoreStatus: "checking" | "failed" | null;
}

export interface WsConnectSessionStorage {
  readonly load: () => Promise<WsConnectSessionLoadResult>;
  readonly save: (token: string) => Promise<WsConnectSessionSaveResult>;
  readonly clear: (token: string) => Promise<WsConnectSessionSaveResult>;
}

const emptyState: WsConnectAccountState = {
  account: null,
  users: null,
  pending: null,
  error: null,
  notice: null,
  storageIssue: null,
  restoreStatus: null,
};

export const wsConnectAccountAtom = Atom.make(emptyState).pipe(
  Atom.keepAlive,
  Atom.withLabel("ws-connect:account"),
);

export type WsConnectSessionController = ReturnType<typeof createWsConnectSessionController>;

function requestStatus(error: unknown) {
  return isWsConnectRequestError(error) ? error.status : "unavailable";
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
  readonly origin: string;
  readonly fetch: typeof globalThis.fetch;
  readonly storage?: WsConnectSessionStorage | undefined;
}) {
  const client = createWsConnectAuthClient(origin, fetch);
  let active: {
    readonly token: string;
    readonly expiresAtMillis: number;
    readonly lifetime: symbol;
  } | null = null;
  let revision = 0;
  let rejectedDuringChange = false;
  let expiry: Fiber.Fiber<void> | undefined;
  let canRestore = storage !== undefined;
  let storageQueue = Promise.resolve();
  let savedSession: { readonly revision: number; readonly token: string } | null = null;
  let refreshing:
    | {
        readonly revision: number;
        readonly token: string | undefined;
        readonly request: Promise<void>;
      }
    | undefined;

  const state = () => registry.get(wsConnectAccountAtom);
  const update = (patch: Partial<WsConnectAccountState>) =>
    registry.set(wsConnectAccountAtom, { ...state(), ...patch });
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

  const persist = (token: string) => {
    if (!storage) return Promise.resolve();
    const started = revision;
    return enqueueStorage(async () => {
      const status = await Promise.resolve()
        .then(() => storage.save(token))
        .catch(() => "launchOnly" as const);
      if (status === "saved") savedSession = { revision: started, token };
      if (revision === started) setStorageIssue(status === "saved" ? null : status);
    });
  };

  const clear = (next: Partial<WsConnectAccountState>) => {
    const previous = revision;
    const token = active?.token;
    const started = ++revision;
    active = null;
    canRestore = false;
    rejectedDuringChange = false;
    expiry?.interruptUnsafe();
    expiry = undefined;
    registry.set(managedRelaySessionAtom, null);
    registry.set(wsConnectAccountAtom, { ...emptyState, ...next });
    if (!storage) return Promise.resolve();
    return enqueueStorage(async () => {
      // Rotation can leave the prior token on disk if secure storage is temporarily locked.
      const saved = savedSession?.revision === previous ? savedSession : null;
      const expected = saved?.token ?? token;
      if (expected === undefined) return;
      const status = await Promise.resolve()
        .then(() => storage.clear(expected))
        .catch(() => "clearFailed" as const);
      if (saved) savedSession = null;
      if (revision === started) setStorageIssue(status === "saved" ? null : status);
    });
  };

  const expire = () => clear({ error: "sessionExpired" });

  function rejectSession() {
    // The old token can be revoked before the password response delivers its successor.
    if (state().pending === "changePassword") {
      rejectedDuringChange = true;
      return;
    }
    return expire();
  }

  function applySession(token: string, { account, expiresAt }: WsConnectSessionResponse) {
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
    active = { token, expiresAtMillis, lifetime };
    canRestore = false;
    if (changedToken) rejectedDuringChange = false;
    if (changedToken || previousAccount?.role !== account.role) {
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
        onUnauthorized: (rejected) => {
          if (issued !== revision || active?.token !== rejected || rejected !== token) return;
          void rejectSession();
        },
      });
    }
    update({
      account,
      restoreStatus: null,
      ...(previousAccount === null ? { error: null } : {}),
      ...(account.role === "member" ? { users: null } : {}),
    });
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
    update({ pending: action, error: null, notice: null });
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
      } else {
        update({
          error: describeError(status, action),
          ...(status === 403 ? { users: null } : {}),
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

  const runAdmin = (
    action: PendingAction,
    operation: (token: string, current: () => boolean) => Promise<void>,
  ) => {
    const token = active?.token;
    if (token === undefined || state().account?.role !== "admin") return Promise.resolve();
    return run(action, (current) =>
      operation(
        token,
        () => current() && active?.token === token && state().account?.role === "admin",
      ),
    );
  };

  async function verifySession(token: string | undefined, started: number, current: () => boolean) {
    const restoring = token === undefined;
    if (restoring && storage) {
      try {
        const loaded = await enqueueStorage(async () => {
          const result = await storage.load();
          if (result.status === "ready") {
            savedSession =
              result.token === null ? null : { revision: started, token: result.token };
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
      if (current()) applySession(token, session);
    } catch (error) {
      if (!current()) return;
      if (requestStatus(error) === 401) await rejectSession();
      else if (restoring) update({ restoreStatus: "failed" });
    }
  }

  return {
    refreshSession: () => {
      const token = active?.token;
      if (token === undefined && (!canRestore || state().pending === "signIn")) {
        return Promise.resolve();
      }
      const started = revision;
      if (refreshing?.revision === started && refreshing.token === token) return refreshing.request;
      const current = () => started === revision && active?.token === token;
      const request = verifySession(token, started, current).finally(() => {
        if (refreshing?.revision === started && refreshing.token === token) {
          refreshing = undefined;
        }
      });
      refreshing = { revision: started, token, request };
      return request;
    },
    signIn: (input: WsConnectLoginRequest) => {
      if (active || state().pending) return Promise.resolve();
      revision += 1;
      if (state().restoreStatus === "checking") update({ restoreStatus: "failed" });
      return run("signIn", async (current) => {
        const auth = await client.login(input);
        if (!current()) return;
        applySession(auth.accessToken, auth);
        await persist(auth.accessToken);
      });
    },
    signOut: async () => {
      const token = active?.token;
      const cleared = clear({ pending: "signOut" });
      const started = revision;
      try {
        if (token !== undefined) await client.logout(token);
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
      if (token === undefined) return Promise.resolve();
      return run("changePassword", async (current) => {
        const auth = await client.changePassword(token, input);
        if (!current()) return;
        applySession(auth.accessToken, auth);
        update({ notice: "passwordChanged" });
        await persist(auth.accessToken);
      });
    },
    listUsers: () =>
      runAdmin("listUsers", async (token, current) => {
        const { users } = await client.listUsers(token);
        if (current()) update({ users });
      }),
    createUser: (input: WsConnectCreateUserRequest) =>
      runAdmin("createUser", async (token, current) => {
        const { user } = await client.createUser(token, input);
        if (!current()) return;
        upsertUser(user);
        update({ notice: "userCreated" });
      }),
    setUserEnabled: (userId: UserId, enabled: boolean) =>
      runAdmin("setUserStatus", async (token, current) => {
        const { user } = await client.setUserStatus(token, userId, { enabled });
        if (!current()) return;
        upsertUser(user);
        update({ notice: "userStatusChanged" });
      }),
    resetUserPassword: (userId: UserId, input: WsConnectResetPasswordRequest) =>
      runAdmin("resetUserPassword", async (token, current) => {
        await client.resetPassword(token, userId, input);
        if (current()) update({ notice: "userPasswordReset" });
      }),
  };
}
