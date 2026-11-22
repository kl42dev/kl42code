import { useAtomValue } from "@effect/atom-react";
import {
  createWsConnectAddressController,
  createWsConnectSessionController,
  type WsConnectSessionStorage,
  wsConnectOriginAtom,
} from "@t3tools/client-runtime/relay";
import { WsConnectAccessToken } from "@t3tools/contracts/wsConnectAuth";
import * as Schema from "effect/Schema";
import * as SecureStore from "expo-secure-store";

import { appAtomRegistry } from "../../state/atom-registry";
import { loadPreferences, savePreferencesPatch } from "../../persistence/imperative";
import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig";
import { fetchWsConnect } from "./wsConnectFetch";

const STORAGE_KEY = "t3code.ws-connect.session";
const storageOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const isAccessToken = Schema.is(WsConnectAccessToken);
const removeSavedSession = () => SecureStore.deleteItemAsync(STORAGE_KEY, storageOptions);

function sessionStorage(): WsConnectSessionStorage {
  const load = async (origin: string) => {
    const stored = await SecureStore.getItemAsync(STORAGE_KEY, storageOptions);
    if (stored === null) return null;
    const record: unknown = JSON.parse(stored);
    if (
      record === null ||
      typeof record !== "object" ||
      !("origin" in record) ||
      record.origin !== origin ||
      !("token" in record) ||
      !isAccessToken(record.token)
    ) {
      return null;
    }
    return record.token;
  };
  return {
    load: async (origin) => ({ status: "ready", token: await load(origin) }),
    save: async (origin, token) => {
      await SecureStore.setItemAsync(
        STORAGE_KEY,
        JSON.stringify({ origin, token }),
        storageOptions,
      );
      return "saved";
    },
    clear: async (origin, token) => {
      if ((await load(origin)) === token) await removeSavedSession();
      return "saved";
    },
    forget: async () => {
      await removeSavedSession();
      return "saved";
    },
  };
}

export const wsConnectController = createWsConnectSessionController({
  registry: appAtomRegistry,
  fetch: fetchWsConnect,
  storage: sessionStorage(),
});

export const wsConnectAddressController = createWsConnectAddressController({
  registry: appAtomRegistry,
  session: wsConnectController,
  buildDefault: resolveCloudPublicConfig().wsConnect?.url ?? null,
  storage: {
    load: async () => ({
      override: (await loadPreferences()).wsConnectUrl ?? null,
      runtimeDefault: null,
    }),
    save: async (override) => {
      await savePreferencesPatch({ wsConnectUrl: override });
    },
  },
});

export function useHasConnectRegistryPublicConfig(): boolean {
  const origin = useAtomValue(wsConnectOriginAtom);
  return origin !== null || hasCloudPublicConfig();
}
