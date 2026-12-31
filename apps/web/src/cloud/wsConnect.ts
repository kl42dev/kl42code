import { useAtomValue } from "@effect/atom-react";
import {
  createWsConnectAddressController,
  createWsConnectSessionController,
  type WsConnectSessionStorage,
  wsConnectOriginAtom,
} from "@t3tools/client-runtime/relay";
import type { DesktopBridge } from "@t3tools/contracts";
import {
  WsConnectAccessToken,
  WS_CONNECT_CLIENT_CONFIG_PATH,
  WsConnectClientConfig,
} from "@t3tools/contracts/wsConnectAuth";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { isHostedStaticApp } from "../hostedPairing";
import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig";

const isAccessToken = Schema.is(WsConnectAccessToken);
const decodeClientConfig = Schema.decodeUnknownOption(WsConnectClientConfig);
const ADDRESS_STORAGE_KEY = "t3code.wsConnectUrl";

export function createDesktopWsConnectSessionStorage(
  bridge:
    | Pick<DesktopBridge, "getWsConnectSession" | "setWsConnectSession" | "forgetWsConnectSession">
    | undefined,
): WsConnectSessionStorage | undefined {
  const getSession = bridge?.getWsConnectSession;
  const setSession = bridge?.setWsConnectSession;
  if (!getSession || !setSession) return undefined;
  return {
    load: async (origin) => {
      const result = await getSession(origin);
      if (result.status !== "ready") return result;
      return { status: "ready", token: isAccessToken(result.token) ? result.token : null };
    },
    save: (origin, token) => setSession({ operation: "save", origin, token }),
    clear: (origin, token) => setSession({ operation: "clear", origin, token }),
    ...(bridge?.forgetWsConnectSession ? { forget: bridge.forgetWsConnectSession } : {}),
  };
}

export function createWebWsConnectAddressStorage(
  page:
    | {
        readonly location: Pick<Location, "origin" | "protocol">;
        readonly localStorage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
        readonly addEventListener: EventTarget["addEventListener"];
        readonly desktopBridge?: Pick<
          DesktopBridge,
          "getWsConnectUrl" | "setWsConnectUrl" | "onWsConnectUrlChanged"
        >;
      }
    | undefined,
  fetch: typeof globalThis.fetch,
) {
  const bridge = page?.desktopBridge;
  const desktop = bridge?.getWsConnectUrl && bridge.setWsConnectUrl ? bridge : undefined;
  const readOverride = (event?: StorageEvent) => {
    try {
      const storage = page?.localStorage;
      if (event && event.storageArea !== storage) return undefined;
      return storage?.getItem(ADDRESS_STORAGE_KEY) ?? null;
    } catch {
      // Some browser profiles block persistence while still allowing sign-in.
      return undefined;
    }
  };
  return {
    async load() {
      if (!page) return { override: null, runtimeDefault: null };
      if (desktop) return desktop.getWsConnectUrl?.() ?? { override: null, runtimeDefault: null };
      const { origin, protocol } = page.location;
      if (
        bridge ||
        (protocol !== "https:" && protocol !== "http:") ||
        isHostedStaticApp(new URL(origin))
      ) {
        return { override: readOverride() ?? null, runtimeDefault: null };
      }
      const runtimeDefault = await fetch(`${origin}${WS_CONNECT_CLIENT_CONFIG_PATH}`, {
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(5_000),
      })
        .then(async (response) =>
          response.ok
            ? (Option.getOrNull(decodeClientConfig(await response.json()))?.wsConnectUrl ?? null)
            : null,
        )
        .catch(() => null);
      return { override: readOverride() ?? null, runtimeDefault };
    },
    async save(override: string | null) {
      if (desktop) {
        if (await desktop.setWsConnectUrl?.(override)) return;
        throw new Error("Could not save the desktop relay address.");
      }
      if (!page) throw new Error("Relay address storage is unavailable.");
      if (override === null) page.localStorage.removeItem(ADDRESS_STORAGE_KEY);
      else page.localStorage.setItem(ADDRESS_STORAGE_KEY, override);
    },
    subscribe(onChange: (override: string | null) => void) {
      if (desktop) {
        desktop.onWsConnectUrlChanged?.(() => {
          const current = desktop.getWsConnectUrl?.();
          if (current) onChange(current.override);
        });
      } else if (page && !bridge) {
        // Other tabs share the override, and each tab owns its own in-memory session.
        page.addEventListener("storage", (event) => {
          const storageEvent = event as StorageEvent;
          if (storageEvent.key !== ADDRESS_STORAGE_KEY && storageEvent.key !== null) return;
          const override = readOverride(storageEvent);
          if (override !== undefined) onChange(override);
        });
      }
    },
  };
}

const page = typeof window === "undefined" ? undefined : window;
const fetchRelay: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init);

const sessionStorage = createDesktopWsConnectSessionStorage(page?.desktopBridge);

export const wsConnectController = createWsConnectSessionController({
  registry: appAtomRegistry,
  fetch: fetchRelay,
  storage: sessionStorage,
});

/** Only the desktop app keeps a Connect session across restarts. */
export const refreshSavedWsConnectSession =
  sessionStorage === undefined ? null : wsConnectController.refreshSession;

export const wsConnectAddressController = createWsConnectAddressController({
  registry: appAtomRegistry,
  session: wsConnectController,
  buildDefault: resolveCloudPublicConfig().wsConnect?.url ?? null,
  storage: createWebWsConnectAddressStorage(page, fetchRelay),
});

export function useHasConnectRegistryPublicConfig(): boolean {
  const origin = useAtomValue(wsConnectOriginAtom);
  return origin !== null || hasCloudPublicConfig();
}
