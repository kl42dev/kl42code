import {
  DesktopWsConnectUrlSettings,
  WsConnectSessionLoadResult,
  WsConnectSessionSaveResult,
  WsConnectSessionStorageUpdate,
} from "@t3tools/contracts/wsConnectAuth";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopWsConnectSessionStore from "../../app/DesktopWsConnectSessionStore.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const getWsConnectUrl = DesktopIpc.makeSyncIpcMethod({
  channel: IpcChannels.GET_WS_CONNECT_URL_CHANNEL,
  result: DesktopWsConnectUrlSettings,
  handler: Effect.fn("desktop.ipc.wsConnectUrl.get")(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    return {
      override: (yield* settings.get).wsConnectUrl,
      runtimeDefault: environment.wsConnectDefaultUrl,
    };
  }),
});

export const setWsConnectUrl = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_WS_CONNECT_URL_CHANNEL,
  payload: Schema.NullOr(Schema.String),
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.wsConnectUrl.set")(function* (url) {
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    return yield* settings.setWsConnectUrl(url).pipe(
      Effect.withTracerEnabled(false),
      Effect.orElseSucceed(() => false),
    );
  }),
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
  payload: WsConnectSessionStorageUpdate,
  result: WsConnectSessionSaveResult,
  handler: Effect.fn("desktop.ipc.wsConnectSession.set")(function* (input) {
    const store = yield* DesktopWsConnectSessionStore.DesktopWsConnectSessionStore;
    return yield* store.set(input);
  }),
});

export const forgetWsConnectSession = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.FORGET_WS_CONNECT_SESSION_CHANNEL,
  payload: Schema.Void,
  result: WsConnectSessionSaveResult,
  handler: Effect.fn("desktop.ipc.wsConnectSession.forget")(function* () {
    const store = yield* DesktopWsConnectSessionStore.DesktopWsConnectSessionStore;
    return yield* store.forget;
  }),
});
