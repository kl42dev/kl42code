import { DesktopAppIconSchema, DesktopAppIconStateSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopAppIcon from "../../app/DesktopAppIcon.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

export const getAppIconState = makeIpcMethod({
  channel: IpcChannels.GET_APP_ICON_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopAppIconStateSchema,
  handler: Effect.fn("desktop.ipc.appIcon.getState")(function* () {
    return yield* (yield* DesktopAppIcon.DesktopAppIcon).getState;
  }),
});

export const setAppIcon = makeIpcMethod({
  channel: IpcChannels.SET_APP_ICON_CHANNEL,
  payload: DesktopAppIconSchema,
  result: DesktopAppIconStateSchema,
  handler: Effect.fn("desktop.ipc.appIcon.set")(function* (icon) {
    return yield* (yield* DesktopAppIcon.DesktopAppIcon).set(icon);
  }),
});
