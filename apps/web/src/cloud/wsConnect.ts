import {
  createWsConnectSessionController,
  type WsConnectSessionStorage,
} from "@t3tools/client-runtime/relay";
import type { DesktopBridge } from "@t3tools/contracts";
import { WsConnectAccessToken } from "@t3tools/contracts/wsConnectAuth";
import * as Schema from "effect/Schema";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { resolveCloudPublicConfig } from "./publicConfig";

const isAccessToken = Schema.is(WsConnectAccessToken);

export function createDesktopWsConnectSessionStorage(
  origin: string,
  bridge: Pick<DesktopBridge, "getWsConnectSession" | "setWsConnectSession"> | undefined,
): WsConnectSessionStorage | undefined {
  const getSession = bridge?.getWsConnectSession;
  const setSession = bridge?.setWsConnectSession;
  if (!getSession || !setSession) return undefined;
  return {
    load: async () => {
      const result = await getSession(origin);
      if (result.status !== "ready") return result;
      return { status: "ready", token: isAccessToken(result.token) ? result.token : null };
    },
    save: (token) => setSession({ operation: "save", origin, token }),
    clear: (token) => setSession({ operation: "clear", origin, token }),
  };
}

const origin = resolveCloudPublicConfig().wsConnect?.url;
const desktopBridge = typeof window === "undefined" ? undefined : window.desktopBridge;

export const wsConnectController = origin
  ? createWsConnectSessionController({
      origin,
      registry: appAtomRegistry,
      fetch: (input, init) => globalThis.fetch(input, init),
      storage: createDesktopWsConnectSessionStorage(origin, desktopBridge),
    })
  : null;
