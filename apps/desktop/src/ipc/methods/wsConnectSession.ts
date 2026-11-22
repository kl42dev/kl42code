import {
  WsConnectSessionLoadResult,
  WsConnectSessionSaveResult,
} from "@t3tools/contracts/wsConnectAuth";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopWsConnectSessionStore from "../../app/DesktopWsConnectSessionStore.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

// Keep token validation inside the store so a schema failure can never echo a token value.
const SetWsConnectSessionInputSchema = Schema.Struct({
  origin: Schema.String,
  token: Schema.NullOr(Schema.String),
});

export const getWsConnectSession = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_WS_CONNECT_SESSION_CHANNEL,
  payload: Schema.String,
  result: WsConnectSessionLoadResult,
  handler: Effect.fn("desktop.ipc.wsConnectSession.get")(function* (origin) {
    const store = yield* DesktopWsConnectSessionStore.DesktopWsConnectSessionStore;
    return yield* store.get(origin);
  }),
});

export const setWsConnectSession = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_WS_CONNECT_SESSION_CHANNEL,
  payload: SetWsConnectSessionInputSchema,
  result: WsConnectSessionSaveResult,
  handler: Effect.fn("desktop.ipc.wsConnectSession.set")(function* (input) {
    const store = yield* DesktopWsConnectSessionStore.DesktopWsConnectSessionStore;
    return yield* store.set(input);
  }),
});
