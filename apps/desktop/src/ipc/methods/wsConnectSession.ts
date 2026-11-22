import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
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
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.wsConnectSession.get")(function* (origin) {
    const store = yield* DesktopWsConnectSessionStore.DesktopWsConnectSessionStore;
    return Option.getOrNull(yield* store.get(origin));
  }),
});

export const setWsConnectSession = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_WS_CONNECT_SESSION_CHANNEL,
  payload: SetWsConnectSessionInputSchema,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.wsConnectSession.set")(function* (input) {
    const store = yield* DesktopWsConnectSessionStore.DesktopWsConnectSessionStore;
    return yield* store.set(input);
  }),
});
