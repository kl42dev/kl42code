import { createWsConnectSessionController } from "@t3tools/client-runtime/relay";
import type { DesktopBridge } from "@t3tools/contracts";
import { WsConnectAccessToken } from "@t3tools/contracts/wsConnectAuth";
import * as Schema from "effect/Schema";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { resolveCloudPublicConfig } from "./publicConfig";

const isAccessToken = Schema.is(WsConnectAccessToken);

export function createDesktopWsConnectSessionStorage(
  origin: string,
  bridge: Pick<DesktopBridge, "getWsConnectSession" | "setWsConnectSession"> | undefined,
) {
  const getSession = bridge?.getWsConnectSession;
  const setSession = bridge?.setWsConnectSession;
  if (!getSession || !setSession) return undefined;
  return {
    load: async () => {
      const token = await getSession(origin);
      return token !== null && isAccessToken(token) ? token : null;
    },
    save: async (token: string | null) => {
      await setSession({ origin, token });
    },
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
