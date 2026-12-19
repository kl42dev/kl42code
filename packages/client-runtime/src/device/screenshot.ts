// @effect-diagnostics globalFetch:off globalTimers:off - This browser and native transport runs without an Effect runtime, like the live stream.
import type { DeviceSummary } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { type MarkedText, markedTextEnglish } from "../errors/translatable.ts";
import * as Schema from "effect/Schema";
import { extractPng } from "@t3tools/shared/png";
import { withDeviceHubQuery } from "./hubAccess.ts";
import type { DeviceStreamTarget } from "./stream.ts";

const SCREENSHOT_TIMEOUT_MS = 20_000;

export class DeviceScreenshotError extends Schema.TaggedError<DeviceScreenshotError>()(
  "DeviceScreenshotError",
  { status: Schema.Number },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg("Screenshot capture failed ({status}). Try again.", { status: String(this.status) }),
    ];
  }
}

/** A wired iPhone has no stream or simulator controls; clients see it only through screenshots. */
export const isScreenshotOnlyDevice = (device: Pick<DeviceSummary, "platform" | "physical">) =>
  device.platform === "ios" && device.physical;

/** Without `AbortSignal.any` or `AbortSignal.timeout`, which React Native lacks. */
export async function fetchDeviceScreenshotPng(
  target: Pick<DeviceStreamTarget, "access" | "platform" | "deviceId">,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  const vendor = target.platform === "ios" ? "serve-sim" : "serve-emu";
  const url = withDeviceHubQuery(
    `${target.access.httpBase}/vendor/${vendor}/api/screenshot?device=${encodeURIComponent(target.deviceId)}`,
    target.access,
  );
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(() => controller.abort(), SCREENSHOT_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "POST",
      credentials: target.access.credentials ? "include" : "omit",
      signal: controller.signal,
    });
    if (!response.ok) throw new DeviceScreenshotError({ status: response.status });
    const png = extractPng(new Uint8Array(await response.arrayBuffer()));
    if (!png) throw new Error("The device returned an incomplete screenshot. Try again.");
    return png;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
  }
}

export async function captureDeviceScreenshot(target: DeviceStreamTarget, signal: AbortSignal) {
  return new Blob([await fetchDeviceScreenshotPng(target, signal)], { type: "image/png" });
}

export interface DeviceScreenshotPreviewState<Image> {
  readonly image: Image | null;
  readonly pending: boolean;
  readonly error: unknown;
}

/**
 * One panel's on-demand screenshot of a device. Captures run only when asked;
 * a failure drops the previous image so a stale screen never passes as current,
 * and `dispose` aborts the capture in flight and releases the image it holds.
 */
export function createDeviceScreenshotPreview<Image>(options: {
  readonly toImage: (png: Uint8Array<ArrayBuffer>) => Image;
  readonly release: (image: Image) => void;
  readonly onChange: (state: DeviceScreenshotPreviewState<Image>) => void;
}) {
  let state: DeviceScreenshotPreviewState<Image> = { image: null, pending: false, error: null };
  let inFlight: AbortController | null = null;
  let disposed = false;
  const update = (next: DeviceScreenshotPreviewState<Image>) => {
    if (state.image !== null && state.image !== next.image) options.release(state.image);
    state = next;
    options.onChange(state);
  };
  return {
    async capture(load: (signal: AbortSignal) => Promise<Uint8Array<ArrayBuffer>>) {
      if (disposed || inFlight) return;
      const controller = new AbortController();
      inFlight = controller;
      update({ ...state, pending: true, error: null });
      let image: Image;
      try {
        const png = await load(controller.signal);
        if (controller.signal.aborted) return;
        image = options.toImage(png);
      } catch (error) {
        if (controller.signal.aborted) return;
        inFlight = null;
        update({ image: null, pending: false, error });
        return;
      }
      inFlight = null;
      update({ image, pending: false, error: null });
    },
    dispose(): void {
      disposed = true;
      inFlight?.abort();
      inFlight = null;
      if (state.image !== null) options.release(state.image);
      state = { image: null, pending: false, error: null };
    },
  };
}
