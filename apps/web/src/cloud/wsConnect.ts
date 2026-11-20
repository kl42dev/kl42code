import { createWsConnectSessionController } from "@t3tools/client-runtime/relay";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { resolveCloudPublicConfig } from "./publicConfig";

const origin = resolveCloudPublicConfig().wsConnect?.url;

export const wsConnectController = origin
  ? createWsConnectSessionController({
      origin,
      registry: appAtomRegistry,
      fetch: (input, init) => globalThis.fetch(input, init),
    })
  : null;
