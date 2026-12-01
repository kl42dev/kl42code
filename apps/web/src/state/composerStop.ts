import {
  createRemoteComposerStop,
  type RouteOptions,
} from "@t3tools/client-runtime/state/remote-composer-stop";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "./server";
import { environmentThreadDetails, threadEnvironment } from "./threads";

export const bindComposerStop = createRemoteComposerStop(connectionAtomRuntime, {
  quietThreadAtom: environmentThreadDetails.quietThreadAtom,
  server: serverEnvironment,
  interruptTurn: threadEnvironment.interruptTurn,
});
const subscribeEmpty = () => () => {};
const getEmptySnapshot = () => null;

export interface ModelStopControl {
  readonly pending: boolean;
  readonly press: (source: "composer" | "background") => Promise<void>;
}

export function useComposerStop(thread: ScopedThreadRef | null, access: RouteOptions["access"]) {
  const controller =
    thread === null ? null : bindComposerStop(appAtomRegistry, thread, { client: "web", access });
  const snapshot = useSyncExternalStore(
    controller?.subscribe ?? subscribeEmpty,
    controller?.getSnapshot ?? getEmptySnapshot,
  );
  return { controller, snapshot };
}
