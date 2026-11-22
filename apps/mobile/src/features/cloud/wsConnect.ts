import {
  createWsConnectSessionController,
  type WsConnectSessionStorage,
} from "@t3tools/client-runtime/relay";
import { WsConnectAccessToken } from "@t3tools/contracts/wsConnectAuth";
import * as Schema from "effect/Schema";
import * as SecureStore from "expo-secure-store";

import { appAtomRegistry } from "../../state/atom-registry";
import { resolveCloudPublicConfig } from "./publicConfig";
import { fetchWsConnect } from "./wsConnectFetch";

const STORAGE_KEY = "t3code.ws-connect.session";
const storageOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const isAccessToken = Schema.is(WsConnectAccessToken);

function sessionStorage(origin: string): WsConnectSessionStorage {
  return {
    load: async () => {
      const stored = await SecureStore.getItemAsync(STORAGE_KEY, storageOptions);
      if (stored === null) return { status: "ready", token: null };
      const record: unknown = JSON.parse(stored);
      if (
        record === null ||
        typeof record !== "object" ||
        !("origin" in record) ||
        record.origin !== origin ||
        !("token" in record) ||
        !isAccessToken(record.token)
      ) {
        return { status: "ready", token: null };
      }
      return { status: "ready", token: record.token };
    },
    save: async (token) => {
      if (token === null) {
        await SecureStore.deleteItemAsync(STORAGE_KEY, storageOptions);
      } else {
        await SecureStore.setItemAsync(
          STORAGE_KEY,
          JSON.stringify({ origin, token }),
          storageOptions,
        );
      }
      return "saved";
    },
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
