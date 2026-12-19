import { describe, expect, it, vi } from "vite-plus/test";

import {
  createDeviceScreenshotPreview,
  type DeviceScreenshotPreviewState,
  isScreenshotOnlyDevice,
} from "./screenshot.ts";

const deferred = () => {
  let resolve!: (png: Uint8Array<ArrayBuffer>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Uint8Array<ArrayBuffer>>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

function setup(toImage?: () => string) {
  let created = 0;
  const release = vi.fn<(image: string) => void>();
  const states: Array<DeviceScreenshotPreviewState<string>> = [];
  const preview = createDeviceScreenshotPreview<string>({
    toImage: toImage ?? (() => `image-${++created}`),
    release,
    onChange: (state) => states.push(state),
  });
  const latest = () => states.at(-1);
  return { preview, release, states, latest };
}

const png = new Uint8Array([1]);

describe("isScreenshotOnlyDevice", () => {
  it("is true only for a physical iPhone", () => {
    expect(isScreenshotOnlyDevice({ platform: "ios", physical: true })).toBe(true);
    expect(isScreenshotOnlyDevice({ platform: "ios", physical: false })).toBe(false);
    expect(isScreenshotOnlyDevice({ platform: "android", physical: true })).toBe(false);
  });
});

describe("createDeviceScreenshotPreview", () => {
  it("ignores a second capture while one is in flight, then replaces and releases the old image", async () => {
    const { preview, release, latest } = setup();
    const first = deferred();
    const load = vi.fn(() => first.promise);
    preview.capture(load);
    preview.capture(load);
    expect(load).toHaveBeenCalledTimes(1);
    expect(latest()).toEqual({ image: null, pending: true, error: null });

    first.resolve(png);
    await first.promise;
    expect(latest()).toEqual({ image: "image-1", pending: false, error: null });

    const second = deferred();
    preview.capture(() => second.promise);
    expect(latest()).toMatchObject({ image: "image-1", pending: true });
    second.resolve(png);
    await second.promise;
    expect(latest()).toEqual({ image: "image-2", pending: false, error: null });
    expect(release.mock.calls).toEqual([["image-1"]]);
  });

  it("drops the previous image when a refresh fails", async () => {
    const { preview, release, latest } = setup();
    const first = deferred();
    preview.capture(() => first.promise);
    first.resolve(png);
    await first.promise;

    const failure = new Error("unplugged");
    const second = deferred();
    preview.capture(() => second.promise);
    second.reject(failure);
    await second.promise.catch(() => undefined);
    expect(latest()).toEqual({ image: null, pending: false, error: failure });
    expect(release.mock.calls).toEqual([["image-1"]]);
  });

  it("reports an image conversion failure and lets the user retry", async () => {
    const failure = new Error("Cannot display this screenshot");
    const { preview, latest } = setup(
      vi
        .fn()
        .mockImplementationOnce(() => {
          throw failure;
        })
        .mockReturnValue("image"),
    );
    const first = deferred();
    preview.capture(() => first.promise);
    first.resolve(png);
    await first.promise;
    expect(latest()).toEqual({ image: null, pending: false, error: failure });
    const retry = deferred();
    preview.capture(() => retry.promise);
    retry.resolve(png);
    await retry.promise;
    expect(latest()).toEqual({ image: "image", pending: false, error: null });
  });

  it("aborts the capture in flight on dispose and never shows or creates its image", async () => {
    const { preview, release, states } = setup();
    const shown = deferred();
    preview.capture(() => shown.promise);
    shown.resolve(png);
    await shown.promise;

    const late = deferred();
    let signal: AbortSignal | undefined;
    preview.capture((captureSignal) => {
      signal = captureSignal;
      return late.promise;
    });
    const before = states.length;
    preview.dispose();
    expect(signal?.aborted).toBe(true);
    expect(release.mock.calls).toEqual([["image-1"]]);

    late.resolve(png);
    await late.promise;
    preview.capture(() => Promise.resolve(png));
    expect(states).toHaveLength(before);
    expect(release).toHaveBeenCalledTimes(1);
  });
});
