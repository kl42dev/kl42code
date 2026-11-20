import { createWsConnectSessionController } from "@t3tools/client-runtime/relay";
import { WsConnectAccessToken } from "@t3tools/contracts/wsConnectAuth";
import * as Schema from "effect/Schema";
import * as SecureStore from "expo-secure-store";

import { appAtomRegistry } from "../../state/atom-registry";
import { resolveCloudPublicConfig } from "./publicConfig";
import { fetchWsConnect } from "./wsConnectFetch";

const STORAGE_KEY = "t3code.ws-connect.session";
const storageOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const isAccessToken = Schema.is(WsConnectAccessToken);

function sessionStorage(origin: string) {
  return {
    load: async () => {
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
    },
    save: (token: string | null) =>
      token === null
        ? SecureStore.deleteItemAsync(STORAGE_KEY, storageOptions)
        : SecureStore.setItemAsync(STORAGE_KEY, JSON.stringify({ origin, token }), storageOptions),
  };
}

const origin = resolveCloudPublicConfig().wsConnect?.url;

export const wsConnectController = origin
  ? createWsConnectSessionController({
      origin,
      registry: appAtomRegistry,
      fetch: fetchWsConnect,
      storage: sessionStorage(origin),
    })
  : null;
