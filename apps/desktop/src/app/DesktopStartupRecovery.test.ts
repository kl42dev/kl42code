import * as NodeServices from "@effect/platform-node/NodeServices";
import type { DesktopUpdateState } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { vi } from "vite-plus/test";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as DesktopAssets from "./DesktopAssets.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopPrimaryPaste from "./DesktopPrimaryPaste.ts";
import * as DesktopState from "./DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as PreviewPasskeys from "../preview/Passkeys.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";

vi.mock("electron", async (importOriginal) => ({
  ...(await importOriginal<typeof import("electron")>()),
  screen: {
    getAllDisplays: vi.fn(() => [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 } }]),
  },
}));

import { createInitialDesktopUpdateState } from "../updates/updateMachine.ts";
import {
  desktopRecoveryReleaseUrl,
  listen,
  resolveStartupRecoveryOffer,
} from "./DesktopStartupRecovery.ts";

const updateState = (patch: Partial<DesktopUpdateState>): DesktopUpdateState => ({
  ...createInitialDesktopUpdateState(
    "0.1.3",
    { hostArch: "arm64", appArch: "arm64", runningUnderArm64Translation: false },
    "latest",
  ),
  enabled: true,
  ...patch,
});

const layerDesktopWindowStub = (activate: Effect.Effect<void> = Effect.void) =>
  Layer.succeed(DesktopWindow.DesktopWindow, {
    activate,
  } as unknown as DesktopWindow.DesktopWindow["Service"]);

describe("resolveStartupRecoveryOffer", () => {
  it("offers a newer version before going back", () => {
    expect(
      resolveStartupRecoveryOffer(
        updateState({ status: "available", availableVersion: "0.1.4" }),
        "0.1.2",
      ),
    ).toEqual({ _tag: "Update", version: "0.1.4" });
  });

  it("offers a retained download after a later check fails", () => {
    expect(
      resolveStartupRecoveryOffer(
        updateState({ status: "error", errorContext: "check", downloadedVersion: "0.1.4" }),
        null,
      ),
    ).toEqual({ _tag: "Update", version: "0.1.4" });
  });

  it("waits for the update check before offering to go back", () => {
    expect(resolveStartupRecoveryOffer(updateState({ status: "checking" }), "0.1.2")).toEqual({
      _tag: "Checking",
    });
  });

  it("offers the last version that started when no update exists", () => {
    expect(resolveStartupRecoveryOffer(updateState({ status: "up-to-date" }), "0.1.2")).toEqual({
      _tag: "Reinstall",
      version: "0.1.2",
    });
  });

  it("does not offer an update that already failed to apply here", () => {
    expect(
      resolveStartupRecoveryOffer(
        updateState({
          status: "downloaded",
          downloadedVersion: "0.1.4",
          notAppliedVersion: "0.1.4",
        }),
        "0.1.2",
      ),
    ).toEqual({ _tag: "Reinstall", version: "0.1.2" });
  });

  it("blames the managed policy unless a newer version can read it", () => {
    expect(
      resolveStartupRecoveryOffer(
        updateState({ status: "available", availableVersion: "0.1.4" }),
        "0.1.2",
        true,
      ),
    ).toEqual({ _tag: "Update", version: "0.1.4" });
    expect(
      resolveStartupRecoveryOffer(updateState({ status: "up-to-date" }), "0.1.2", true),
    ).toEqual({ _tag: "ManagedPolicy" });
  });

  it("offers Retry for secret-store maintenance even when an update is available", () => {
    expect(
      resolveStartupRecoveryOffer(
        updateState({ status: "available", availableVersion: "0.1.4" }),
        "0.1.2",
        false,
        true,
      ),
    ).toEqual({ _tag: "SecretStoreMaintenance" });
  });

  it("falls back to the releases page when this version never started", () => {
    expect(resolveStartupRecoveryOffer(updateState({ status: "disabled" }), "0.1.3")).toEqual({
      _tag: "Releases",
    });
    expect(resolveStartupRecoveryOffer(updateState({ status: "up-to-date" }), null)).toEqual({
      _tag: "Releases",
    });
  });

  it("keeps kl42 recovery separate from WS downloads", () => {
    const currentVersion = "0.1.11-nightly.20261120.kl42-900010.2";
    const ws = "0.1.11-nightly.20261120.ws-900010.1";
    const env = { KL42CODE_RELEASES_REPOSITORY: "example/downloads" };
    const state = updateState({ currentVersion, status: "error", enabled: false });
    expect(resolveStartupRecoveryOffer(state, ws, false, false, env)).toEqual({ _tag: "Releases" });
    expect(resolveStartupRecoveryOffer(state, ws, false, false, {})).toEqual({
      _tag: "NoReleases",
    });
    const previous = currentVersion.replace("900010.2", "900010.1");
    expect(resolveStartupRecoveryOffer(state, previous, false, false, env)).toEqual({
      _tag: "Reinstall",
      version: previous,
    });
    expect(desktopRecoveryReleaseUrl(currentVersion, previous, env)).toBe(
      `https://github.com/example/downloads/releases/tag/${previous}`,
    );
    expect(desktopRecoveryReleaseUrl(currentVersion, ws, env)).toBeUndefined();
    expect(desktopRecoveryReleaseUrl(currentVersion, undefined, {})).toBeUndefined();
    expect(desktopRecoveryReleaseUrl(currentVersion, undefined, env)).toBe(
      "https://github.com/example/downloads/releases",
    );
    expect(desktopRecoveryReleaseUrl(ws, undefined, env)).toBe(
      "https://github.com/klukacin/t3code-ws-releases/releases",
    );
  });

  it("does not offer upstream releases or cached public updates on WS", () => {
    const currentVersion = "0.1.11-nightly.20261120.ws-900010.1";
    const previousVersion = "0.1.11-nightly.20261117.ws-900009.3";
    const state = updateState({
      currentVersion,
      status: "downloaded",
      downloadedVersion: "0.1.12",
    });
    expect(resolveStartupRecoveryOffer(state, "0.1.11")).toEqual({ _tag: "Releases" });
    expect(resolveStartupRecoveryOffer(state, previousVersion)).toEqual({
      _tag: "Reinstall",
      version: previousVersion,
    });
    expect(desktopRecoveryReleaseUrl(currentVersion, previousVersion)).toBe(
      `https://github.com/klukacin/t3code-ws-releases/releases/tag/${previousVersion}`,
    );
    expect(desktopRecoveryReleaseUrl(currentVersion)).toBe(
      "https://github.com/klukacin/t3code-ws-releases/releases",
    );
  });
});

it.effect.each([
  { visible: false, started: false, closeMain: false },
  { visible: true, started: false, closeMain: false },
  { visible: true, started: true, closeMain: false },
  { visible: true, started: false, closeMain: true },
])("closes recovery safely with closeMain=$closeMain", ({ visible, started, closeMain }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const checked = yield* Deferred.make<void>();
      const remembered = yield* Deferred.make<void>();
      const shouldRecover = !visible || !started;
      const closed = Promise.withResolvers<void>();
      const loaded: string[] = [];
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const mainListeners = new Map<string, () => void>();
      let closeCount = 0;
      let mainVisible = visible;
      const main = {
        isDestroyed: () => false,
        isVisible: () => mainVisible,
        on: (event: string, listener: () => void) => mainListeners.set(event, listener),
        once: (event: string, listener: () => void) => mainListeners.set(event, listener),
      } as unknown as Electron.BrowserWindow;
      const mainRef = yield* Ref.make(Option.some(main));
      const recovery = {
        isDestroyed: () => false,
        close: () => {
          closeCount++;
          closed.resolve();
        },
        loadURL: (url: string) => {
          loaded.push(url);
          return Promise.resolve();
        },
        once: () => {},
        webContents: { setWindowOpenHandler: () => {}, on: () => {} },
      } as unknown as Electron.BrowserWindow;
      const state = yield* DesktopState.DesktopState;
      if (started) yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
      yield* listen.pipe(
        Effect.provide(
          Layer.mergeAll(
            FileSystem.layerNoop({
              readFileString: () => Effect.succeed("0.1.2"),
              writeFileString: () => Deferred.succeed(remembered, undefined).pipe(Effect.asVoid),
            }),
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              appVersion: "0.1.3",
              stateDir: "/task/state",
              logDir: "/task/logs",
              path: { join: (...parts: string[]) => parts.join("/") },
            } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
            Layer.succeed(ElectronApp.ElectronApp, {
              on: (event: string, listener: (...args: readonly unknown[]) => void) =>
                Effect.sync(() => {
                  appListeners.set(event, listener);
                }),
            } as unknown as ElectronApp.ElectronApp["Service"]),
            Layer.succeed(
              ElectronShell.ElectronShell,
              {} as ElectronShell.ElectronShell["Service"],
            ),
            Layer.succeed(ElectronTheme.ElectronTheme, {
              shouldUseDarkColors: Effect.succeed(false),
            } as ElectronTheme.ElectronTheme["Service"]),
            Layer.succeed(ElectronWindow.ElectronWindow, {
              main: Ref.get(mainRef),
              create: () => Effect.succeed(recovery),
            } as unknown as ElectronWindow.ElectronWindow["Service"]),
            Layer.succeed(DesktopUpdates.DesktopUpdates, {
              subscribe: Effect.succeed({
                latest: updateState({ status: "disabled" }),
                changes: Stream.empty,
              }),
              check: () => Deferred.succeed(checked, undefined),
            } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
            layerDesktopWindowStub(),
          ),
        ),
      );
      appListeners.get("browser-window-created")?.({}, main);
      if (started) yield* Deferred.await(remembered);
      yield* SubscriptionRef.set(state.primaryBackendStartup, {
        _tag: "Failing",
        reason: "Server failed before readiness",
        managedPolicy: false,
        output: "Failure details",
      });
      yield* Deferred.await(checked);
      expect(loaded.length).toBe(shouldRecover ? 1 : 0);
      if (shouldRecover) {
        expect(decodeURIComponent(loaded[0]!)).toContain("Failure details");
        if (closeMain) yield* Ref.set(mainRef, Option.none());
        yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
        yield* Deferred.await(remembered);
        if (closeMain || !visible) {
          expect(closeCount).toBe(0);
          if (closeMain) {
            yield* Ref.set(mainRef, Option.some(main));
            mainVisible = false;
            appListeners.get("browser-window-created")?.({}, main);
          }
          mainListeners.get("ready-to-show")?.();
          expect(closeCount).toBe(0);
          mainVisible = true;
          const show = mainListeners.get("show");
          expect(show).toBeDefined();
          show!();
        }
        yield* Effect.promise(() => closed.promise);
        expect(closeCount).toBe(1);
      }
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);

it.effect("installs the build the update action downloaded, not the one it offered", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const installed = yield* Deferred.make<string>();
      const shown = yield* Deferred.make<void>();
      let navigate: ((event: { preventDefault: () => void }, url: string) => void) | undefined;
      const recovery = {
        isDestroyed: () => false,
        loadURL: () => Promise.resolve(),
        once: () => {},
        webContents: {
          setWindowOpenHandler: () => {},
          on: (_event: string, listener: typeof navigate) => {
            navigate = listener;
            Deferred.doneUnsafe(shown, Effect.void);
          },
        },
      } as unknown as Electron.BrowserWindow;
      const offered = updateState({ status: "available", availableVersion: "0.1.4" });
      const state = yield* DesktopState.DesktopState;
      yield* listen.pipe(
        Effect.provide(
          Layer.mergeAll(
            FileSystem.layerNoop({ readFileString: () => Effect.succeed("0.1.3") }),
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              appVersion: "0.1.3",
              stateDir: "/task/state",
              logDir: "/task/logs",
              path: { join: (...parts: string[]) => parts.join("/") },
            } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
            Layer.succeed(ElectronApp.ElectronApp, {
              on: () => Effect.void,
            } as unknown as ElectronApp.ElectronApp["Service"]),
            Layer.succeed(
              ElectronShell.ElectronShell,
              {} as ElectronShell.ElectronShell["Service"],
            ),
            Layer.succeed(ElectronTheme.ElectronTheme, {
              shouldUseDarkColors: Effect.succeed(false),
            } as ElectronTheme.ElectronTheme["Service"]),
            Layer.succeed(ElectronWindow.ElectronWindow, {
              main: Effect.succeedNone,
              create: () => Effect.succeed(recovery),
            } as unknown as ElectronWindow.ElectronWindow["Service"]),
            Layer.succeed(DesktopUpdates.DesktopUpdates, {
              subscribe: Effect.succeed({ latest: offered, changes: Stream.empty }),
              check: () => Effect.void,
              getState: Effect.succeed(offered),
              // A release published since the offer: the download fetches it instead.
              download: Effect.succeed({
                accepted: true,
                completed: true,
                state: updateState({ status: "downloaded", downloadedVersion: "0.1.5" }),
              }),
              installPrepared: (version: string) => Deferred.succeed(installed, version),
            } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
            layerDesktopWindowStub(),
          ),
        ),
      );
      yield* SubscriptionRef.set(state.primaryBackendStartup, {
        _tag: "Failing",
        reason: "Server failed before readiness",
        managedPolicy: false,
        output: "Failure details",
      });
      yield* Deferred.await(shown);
      navigate!({ preventDefault: () => {} }, "https://startup-recovery.invalid/update");
      expect(yield* Deferred.await(installed)).toBe("0.1.5");
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);

it.effect(
  "renders the maintenance recovery view with Retry for exit 79 and restarts the primary backend on Retry",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const shown = yield* Deferred.make<void>();
        const retried = yield* Deferred.make<void>();
        const loaded: string[] = [];
        let updateCheckCalls = 0;
        let navigate: ((event: { preventDefault: () => void }, url: string) => void) | undefined;
        const recovery = {
          isDestroyed: () => false,
          loadURL: (url: string) => {
            loaded.push(url);
            Deferred.doneUnsafe(shown, Effect.void);
            return Promise.resolve();
          },
          once: () => {},
          webContents: {
            setWindowOpenHandler: () => {},
            on: (_event: string, listener: typeof navigate) => {
              navigate = listener;
            },
          },
        } as unknown as Electron.BrowserWindow;
        const primaryStub = {
          start: Deferred.succeed(retried, undefined).pipe(Effect.asVoid),
        } as unknown as DesktopBackendPool.DesktopBackendInstance;
        const state = yield* DesktopState.DesktopState;
        yield* listen.pipe(
          Effect.provide(
            Layer.mergeAll(
              FileSystem.layerNoop({ readFileString: () => Effect.succeed("0.1.3") }),
              Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
                appVersion: "0.1.3",
                stateDir: "/task/state",
                logDir: "/task/logs",
                path: { join: (...parts: string[]) => parts.join("/") },
              } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
              Layer.succeed(ElectronApp.ElectronApp, {
                on: () => Effect.void,
              } as unknown as ElectronApp.ElectronApp["Service"]),
              Layer.succeed(
                ElectronShell.ElectronShell,
                {} as ElectronShell.ElectronShell["Service"],
              ),
              Layer.succeed(ElectronTheme.ElectronTheme, {
                shouldUseDarkColors: Effect.succeed(false),
              } as ElectronTheme.ElectronTheme["Service"]),
              Layer.succeed(ElectronWindow.ElectronWindow, {
                main: Effect.succeedNone,
                create: () => Effect.succeed(recovery),
              } as unknown as ElectronWindow.ElectronWindow["Service"]),
              Layer.succeed(DesktopUpdates.DesktopUpdates, {
                subscribe: Effect.succeed({
                  latest: updateState({ status: "available", availableVersion: "0.1.4" }),
                  changes: Stream.empty,
                }),
                check: () =>
                  Effect.sync(() => {
                    updateCheckCalls += 1;
                  }),
              } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
              Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
                primary: Effect.succeed(primaryStub),
              } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]),
              layerDesktopWindowStub(),
            ),
          ),
        );
        yield* SubscriptionRef.set(state.primaryBackendStartup, {
          _tag: "Failing",
          reason: "The server could not start (code=79).",
          managedPolicy: false,
          secretStoreMaintenance: true,
          output: "The T3 home at /home/user/.t3 is busy with maintenance.",
        } as DesktopState.PrimaryBackendStartup);
        yield* Deferred.await(shown);
        expect(loaded.length).toBe(1);
        const html = decodeURIComponent(loaded[0]!);
        expect(html).toContain("This T3 home is being maintained");
        expect(html).toContain("https://startup-recovery.invalid/retry");
        expect(html).toContain("Retry");
        expect(html).toContain("The T3 home at /home/user/.t3 is busy with maintenance.");
        expect(html).toContain("T3 Code will wait until you retry.");
        expect(html).not.toContain("code=79");
        expect(html).not.toContain("tries again in the background");
        expect(updateCheckCalls).toBe(0);

        navigate!({ preventDefault: () => {} }, "https://startup-recovery.invalid/retry");
        yield* Deferred.await(retried);
        expect((yield* SubscriptionRef.get(state.primaryBackendStartup))._tag).toBe("Starting");
      }),
    ).pipe(Effect.provide(DesktopState.layer)),
);

it.effect(
  "replaces an earlier generic recovery view with maintenance Retry on exit 79 and refreshes on a second exit 79",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const firstRendered = yield* Deferred.make<void>();
        const retryableRendered = yield* Deferred.make<void>();
        const retried = yield* Deferred.make<void>();
        const readyObserved = yield* Deferred.make<void>();
        const loaded: string[] = [];
        const titles: string[] = [];
        let revealCount = 0;
        let navigate: ((event: { preventDefault: () => void }, url: string) => void) | undefined;
        const recovery = {
          isDestroyed: () => false,
          close: () => {},
          setTitle: (title: string) => {
            titles.push(title);
          },
          loadURL: (url: string) => {
            loaded.push(url);
            const html = decodeURIComponent(url);
            if (loaded.length === 1) {
              Deferred.doneUnsafe(firstRendered, Effect.void);
            } else if (html.includes("retryable second maintenance reason")) {
              Deferred.doneUnsafe(retryableRendered, Effect.void);
            }
            return Promise.resolve();
          },
          once: () => {},
          webContents: {
            setWindowOpenHandler: () => {},
            on: (_event: string, listener: typeof navigate) => {
              navigate = listener;
            },
          },
        } as unknown as Electron.BrowserWindow;
        const primaryStub = {
          start: Deferred.succeed(retried, undefined).pipe(Effect.asVoid),
        } as unknown as DesktopBackendPool.DesktopBackendInstance;
        const state = yield* DesktopState.DesktopState;
        yield* listen.pipe(
          Effect.provide(
            Layer.mergeAll(
              FileSystem.layerNoop({
                readFileString: () => Effect.succeed("0.1.2"),
                writeFileString: () =>
                  Deferred.succeed(readyObserved, undefined).pipe(Effect.asVoid),
              }),
              Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
                appVersion: "0.1.3",
                stateDir: "/task/state",
                logDir: "/task/logs",
                path: { join: (...parts: string[]) => parts.join("/") },
              } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
              Layer.succeed(ElectronApp.ElectronApp, {
                on: () => Effect.void,
              } as unknown as ElectronApp.ElectronApp["Service"]),
              Layer.succeed(
                ElectronShell.ElectronShell,
                {} as ElectronShell.ElectronShell["Service"],
              ),
              Layer.succeed(ElectronTheme.ElectronTheme, {
                shouldUseDarkColors: Effect.succeed(false),
              } as ElectronTheme.ElectronTheme["Service"]),
              Layer.succeed(ElectronWindow.ElectronWindow, {
                main: Effect.succeedNone,
                create: () => Effect.succeed(recovery),
                reveal: () =>
                  Effect.sync(() => {
                    revealCount += 1;
                  }),
              } as unknown as ElectronWindow.ElectronWindow["Service"]),
              Layer.succeed(DesktopUpdates.DesktopUpdates, {
                subscribe: Effect.succeed({
                  latest: updateState({ status: "available", availableVersion: "0.1.4" }),
                  changes: Stream.empty,
                }),
                check: () => Effect.void,
              } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
              Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
                primary: Effect.succeed(primaryStub),
              } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]),
              layerDesktopWindowStub(),
            ),
          ),
        );

        yield* SubscriptionRef.set(state.primaryBackendStartup, {
          _tag: "Failing",
          reason: "first transient failure",
          managedPolicy: false,
          output: "old details",
        });
        yield* Deferred.await(firstRendered);
        expect(decodeURIComponent(loaded[0]!)).not.toContain("startup-recovery.invalid/retry");

        yield* SubscriptionRef.set(state.primaryBackendStartup, {
          _tag: "Failing",
          reason: "The server could not start (code=79).",
          managedPolicy: false,
          secretStoreMaintenance: true,
          output: "first maintenance reason",
        });
        yield* SubscriptionRef.set(state.primaryBackendStartup, {
          _tag: "Failing",
          reason: "The server could not start (code=79).",
          managedPolicy: false,
          secretStoreMaintenance: true,
          output: "second maintenance reason",
        });
        // Use Ready as an ordering barrier so a broken handler fails immediately instead of hanging.
        yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
        yield* Deferred.await(readyObserved);

        const renderedPages = loaded.map(decodeURIComponent);
        expect(
          renderedPages.some(
            (html) =>
              html.includes("startup-recovery.invalid/retry") &&
              html.includes("first maintenance reason"),
          ),
        ).toBe(true);
        expect(
          renderedPages.some(
            (html) =>
              html.includes("startup-recovery.invalid/retry") &&
              html.includes("second maintenance reason"),
          ),
        ).toBe(true);
        expect(revealCount).toBeGreaterThanOrEqual(2);
        expect(titles).toContain("This T3 home is being maintained");

        yield* SubscriptionRef.set(state.primaryBackendStartup, {
          _tag: "Failing",
          reason: "The server could not start (code=79).",
          managedPolicy: false,
          secretStoreMaintenance: true,
          output: "retryable first maintenance reason",
        });
        yield* SubscriptionRef.set(state.primaryBackendStartup, {
          _tag: "Failing",
          reason: "The server could not start (code=79).",
          managedPolicy: false,
          secretStoreMaintenance: true,
          output: "retryable second maintenance reason",
        });
        yield* Deferred.await(retryableRendered);
        navigate!({ preventDefault: () => {} }, "https://startup-recovery.invalid/retry");
        yield* Deferred.await(retried);
        expect((yield* SubscriptionRef.get(state.primaryBackendStartup))._tag).toBe("Starting");
      }),
    ).pipe(Effect.provide(DesktopState.layer)),
);

it.effect(
  "shows the maintenance recovery view with Retry even when a previously ready main window is visible",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const readyObserved = yield* Deferred.make<void>();
        const retryableRendered = yield* Deferred.make<void>();
        const retried = yield* Deferred.make<void>();
        const loaded: string[] = [];
        let navigate: ((event: { preventDefault: () => void }, url: string) => void) | undefined;
        const main = {
          isDestroyed: () => false,
          isVisible: () => true,
          on: () => {},
          once: () => {},
        } as unknown as Electron.BrowserWindow;
        const recovery = {
          isDestroyed: () => false,
          close: () => {},
          loadURL: (url: string) => {
            loaded.push(url);
            if (decodeURIComponent(url).includes("retry after visible main")) {
              Deferred.doneUnsafe(retryableRendered, Effect.void);
            }
            return Promise.resolve();
          },
          once: () => {},
          webContents: {
            setWindowOpenHandler: () => {},
            on: (_event: string, listener: typeof navigate) => {
              navigate = listener;
            },
          },
        } as unknown as Electron.BrowserWindow;
        const primaryStub = {
          start: Deferred.succeed(retried, undefined).pipe(Effect.asVoid),
        } as unknown as DesktopBackendPool.DesktopBackendInstance;
        const state = yield* DesktopState.DesktopState;
        let readyCount = 0;
        const secondReadyObserved = yield* Deferred.make<void>();
        yield* listen.pipe(
          Effect.provide(
            Layer.mergeAll(
              FileSystem.layerNoop({
                readFileString: () => Effect.succeed("0.1.2"),
                writeFileString: () =>
                  Effect.sync(() => {
                    readyCount += 1;
                    if (readyCount === 1) Deferred.doneUnsafe(readyObserved, Effect.void);
                    else Deferred.doneUnsafe(secondReadyObserved, Effect.void);
                  }),
              }),
              Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
                appVersion: "0.1.3",
                stateDir: "/task/state",
                logDir: "/task/logs",
                path: { join: (...parts: string[]) => parts.join("/") },
              } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
              Layer.succeed(ElectronApp.ElectronApp, {
                on: () => Effect.void,
              } as unknown as ElectronApp.ElectronApp["Service"]),
              Layer.succeed(
                ElectronShell.ElectronShell,
                {} as ElectronShell.ElectronShell["Service"],
              ),
              Layer.succeed(ElectronTheme.ElectronTheme, {
                shouldUseDarkColors: Effect.succeed(false),
              } as ElectronTheme.ElectronTheme["Service"]),
              Layer.succeed(ElectronWindow.ElectronWindow, {
                main: Effect.succeedSome(main),
                create: () => Effect.succeed(recovery),
                reveal: () => Effect.void,
              } as unknown as ElectronWindow.ElectronWindow["Service"]),
              Layer.succeed(DesktopUpdates.DesktopUpdates, {
                subscribe: Effect.succeed({
                  latest: updateState({ status: "disabled" }),
                  changes: Stream.empty,
                }),
                check: () => Effect.void,
              } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
              Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
                primary: Effect.succeed(primaryStub),
              } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]),
              layerDesktopWindowStub(),
            ),
          ),
        );

        yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
        yield* Deferred.await(readyObserved);

        yield* SubscriptionRef.set(state.primaryBackendStartup, {
          _tag: "Failing",
          reason: "The server could not start (code=79).",
          managedPolicy: false,
          secretStoreMaintenance: true,
          output: "maintenance started while desktop was running",
        });
        // Use a second Ready transition as an ordering barrier in case show() suppressed the window.
        yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
        yield* Deferred.await(secondReadyObserved);

        expect(loaded.length).toBe(1);
        const html = decodeURIComponent(loaded[0]!);
        expect(html).toContain("This T3 home is being maintained");
        expect(html).toContain("https://startup-recovery.invalid/retry");
        expect(html).toContain("maintenance started while desktop was running");

        yield* SubscriptionRef.set(state.primaryBackendStartup, {
          _tag: "Failing",
          reason: "The server could not start (code=79).",
          managedPolicy: false,
          secretStoreMaintenance: true,
          output: "retry after visible main",
        });
        yield* Deferred.await(retryableRendered);
        navigate!({ preventDefault: () => {} }, "https://startup-recovery.invalid/retry");
        yield* Deferred.await(retried);
        expect((yield* SubscriptionRef.get(state.primaryBackendStartup))._tag).toBe("Starting");
      }),
    ).pipe(Effect.provide(DesktopState.layer)),
);

it.effect(
  "closes maintenance recovery and reveals a hidden main window after a successful Retry while preserving the hidden-main rule for generic recovery",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const maintenanceRendered = yield* Deferred.make<void>();
        const genericRendered = yield* Deferred.make<void>();
        const retried = yield* Deferred.make<void>();
        const readyBarriers = [
          yield* Deferred.make<void>(),
          yield* Deferred.make<void>(),
          yield* Deferred.make<void>(),
        ] as const;
        let readyIndex = 0;
        let mainVisible = true;
        let closeCount = 0;
        let activateCount = 0;
        const revealed: Array<Electron.BrowserWindow> = [];
        let navigate: ((event: { preventDefault: () => void }, url: string) => void) | undefined;
        const main = {
          isDestroyed: () => false,
          isVisible: () => mainVisible,
          on: () => {},
          once: () => {},
        } as unknown as Electron.BrowserWindow;
        const recovery = {
          isDestroyed: () => false,
          close: () => {
            closeCount += 1;
          },
          loadURL: (url: string) => {
            const html = decodeURIComponent(url);
            if (html.includes("retry with hidden main")) {
              Deferred.doneUnsafe(maintenanceRendered, Effect.void);
            } else if (html.includes("generic failure with hidden main")) {
              Deferred.doneUnsafe(genericRendered, Effect.void);
            }
            return Promise.resolve();
          },
          once: () => {},
          webContents: {
            setWindowOpenHandler: () => {},
            on: (_event: string, listener: typeof navigate) => {
              navigate = listener;
            },
          },
        } as unknown as Electron.BrowserWindow;
        const primaryStub = {
          start: Deferred.succeed(retried, undefined).pipe(Effect.asVoid),
        } as unknown as DesktopBackendPool.DesktopBackendInstance;
        const state = yield* DesktopState.DesktopState;
        yield* listen.pipe(
          Effect.provide(
            Layer.mergeAll(
              FileSystem.layerNoop({
                readFileString: () => Effect.succeed("0.1.2"),
                writeFileString: () =>
                  Effect.sync(() => {
                    const barrier = readyBarriers[readyIndex];
                    readyIndex += 1;
                    if (barrier !== undefined) Deferred.doneUnsafe(barrier, Effect.void);
                  }),
              }),
              Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
                appVersion: "0.1.3",
                stateDir: "/task/state",
                logDir: "/task/logs",
                path: { join: (...parts: string[]) => parts.join("/") },
              } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
              Layer.succeed(ElectronApp.ElectronApp, {
                on: () => Effect.void,
              } as unknown as ElectronApp.ElectronApp["Service"]),
              Layer.succeed(
                ElectronShell.ElectronShell,
                {} as ElectronShell.ElectronShell["Service"],
              ),
              Layer.succeed(ElectronTheme.ElectronTheme, {
                shouldUseDarkColors: Effect.succeed(false),
              } as ElectronTheme.ElectronTheme["Service"]),
              Layer.succeed(ElectronWindow.ElectronWindow, {
                main: Effect.succeedSome(main),
                create: () => Effect.succeed(recovery),
                reveal: (window: Electron.BrowserWindow) =>
                  Effect.sync(() => {
                    revealed.push(window);
                  }),
              } as unknown as ElectronWindow.ElectronWindow["Service"]),
              Layer.succeed(DesktopUpdates.DesktopUpdates, {
                subscribe: Effect.succeed({
                  latest: updateState({ status: "disabled" }),
                  changes: Stream.empty,
                }),
                check: () => Effect.void,
              } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
              Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
                primary: Effect.succeed(primaryStub),
              } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]),
              layerDesktopWindowStub(
                Effect.sync(() => {
                  activateCount += 1;
                  mainVisible = true;
                  revealed.push(main);
                }),
              ),
            ),
          ),
        );

        yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
        yield* Deferred.await(readyBarriers[0]);

        yield* SubscriptionRef.set(state.primaryBackendStartup, {
          _tag: "Failing",
          reason: "The server could not start (code=79).",
          managedPolicy: false,
          secretStoreMaintenance: true,
          output: "retry with hidden main",
        });
        yield* Deferred.await(maintenanceRendered);

        navigate!({ preventDefault: () => {} }, "https://startup-recovery.invalid/retry");
        yield* Deferred.await(retried);
        expect((yield* SubscriptionRef.get(state.primaryBackendStartup))._tag).toBe("Starting");

        mainVisible = false;
        yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
        yield* Deferred.await(readyBarriers[1]);
        expect(activateCount).toBe(1);
        expect(closeCount).toBe(1);
        expect(revealed).toEqual([main]);

        revealed.length = 0;
        mainVisible = false;
        yield* SubscriptionRef.set(state.primaryBackendStartup, {
          _tag: "Failing",
          reason: "generic boot failure",
          managedPolicy: false,
          output: "generic failure with hidden main",
        });
        yield* Deferred.await(genericRendered);
        yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
        yield* Deferred.await(readyBarriers[2]);
        expect(activateCount).toBe(1);
        expect(closeCount).toBe(1);
        expect(revealed).toEqual([]);
      }),
    ).pipe(Effect.provide(DesktopState.layer)),
);

function makeFakeMainBrowserWindow() {
  const windowListeners = new Map<string, Array<(...args: readonly unknown[]) => void>>();
  const webContentsListeners = new Map<string, Array<(...args: readonly unknown[]) => void>>();
  let visible = false;
  let destroyed = false;
  let zoomLevel = 0;

  const addListener = (
    map: Map<string, Array<(...args: readonly unknown[]) => void>>,
    event: string,
    listener: (...args: readonly unknown[]) => void,
    once: boolean,
  ) => {
    const list = map.get(event) ?? [];
    const wrapped = (...args: readonly unknown[]) => {
      if (once) {
        const current = map.get(event);
        if (current !== undefined) {
          const index = current.indexOf(wrapped);
          if (index >= 0) current.splice(index, 1);
        }
      }
      listener(...args);
    };
    list.push(wrapped);
    map.set(event, list);
  };

  const emit = (
    map: Map<string, Array<(...args: readonly unknown[]) => void>>,
    event: string,
    ...args: readonly unknown[]
  ) => {
    const listeners = Array.from(map.get(event) ?? []);
    for (const listener of listeners) {
      listener(...args);
    }
  };

  const webContents = {
    copyImageAt: () => {},
    focus: () => {},
    isDestroyed: () => destroyed,
    getURL: () => "t3code-dev://app/",
    getZoomLevel: () => zoomLevel,
    getZoomFactor: () => 1.2 ** zoomLevel,
    setZoomLevel: (level: number) => {
      zoomLevel = level;
    },
    isLoadingMainFrame: () => false,
    navigationHistory: {
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: () => {},
      goForward: () => {},
    },
    on: (event: string, listener: (...args: readonly unknown[]) => void) =>
      addListener(webContentsListeners, event, listener, false),
    once: (event: string, listener: (...args: readonly unknown[]) => void) =>
      addListener(webContentsListeners, event, listener, true),
    openDevTools: () => {},
    reload: () => {},
    reloadIgnoringCache: () => {},
    replaceMisspelling: () => {},
    send: () => {},
    setBackgroundThrottling: () => {},
    setIgnoreMenuShortcuts: () => {},
    setWindowOpenHandler: () => {},
    toggleDevTools: () => {},
  };

  const window = {
    close: () => {
      destroyed = true;
      visible = false;
      emit(windowListeners, "closed");
    },
    focus: () => {},
    getBounds: () => ({ x: 0, y: 0, width: 1100, height: 780 }),
    getNormalBounds: () => ({ x: 0, y: 0, width: 1100, height: 780 }),
    isDestroyed: () => destroyed,
    isFullScreen: () => false,
    isMaximized: () => false,
    isMinimized: () => false,
    isVisible: () => visible,
    loadURL: () => Promise.resolve(),
    maximize: () => {},
    on: (event: string, listener: (...args: readonly unknown[]) => void) =>
      addListener(windowListeners, event, listener, false),
    once: (event: string, listener: (...args: readonly unknown[]) => void) =>
      addListener(windowListeners, event, listener, true),
    restore: () => {},
    setAutoHideCursor: () => {},
    setBackgroundColor: () => {},
    setFullScreen: () => {},
    setOpacity: () => {},
    setTitle: () => {},
    setTitleBarOverlay: () => {},
    setWindowButtonPosition: () => {},
    show: () => {
      if (destroyed) return;
      visible = true;
      emit(windowListeners, "show");
    },
    webContents,
  } as unknown as Electron.BrowserWindow;

  return {
    window,
    emitWindow: (event: string, ...args: readonly unknown[]) =>
      emit(windowListeners, event, ...args),
  };
}

it.effect.each(["closed-before-first-ready", "closed-after-earlier-ready"] as const)(
  "hands off maintenance Retry Ready through DesktopWindow when %s",
  (scenario) =>
    Effect.scoped(
      Effect.gen(function* () {
        const maintenanceRendered = yield* Deferred.make<void>();
        const retried = yield* Deferred.make<void>();
        const recoveryClosed = yield* Deferred.make<void>();
        const mainCleared = yield* Deferred.make<void>();
        const firstMainRevealed = yield* Deferred.make<void>();
        const readyBarriers = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const;
        let readyIndex = 0;
        let recoveryCloseCount = 0;
        let navigate: ((event: { preventDefault: () => void }, url: string) => void) | undefined;
        const appListeners = new Map<string, Array<(...args: readonly unknown[]) => void>>();
        const mainWindows: Array<ReturnType<typeof makeFakeMainBrowserWindow>> = [];
        const revealed: Array<Electron.BrowserWindow> = [];
        const mainWindowRef = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());

        const recovery = {
          isDestroyed: () => false,
          close: () => {
            recoveryCloseCount += 1;
            Deferred.doneUnsafe(recoveryClosed, Effect.void);
          },
          loadURL: (url: string) => {
            if (decodeURIComponent(url).includes("maintenance handoff")) {
              Deferred.doneUnsafe(maintenanceRendered, Effect.void);
            }
            return Promise.resolve();
          },
          once: () => {},
          webContents: {
            setWindowOpenHandler: () => {},
            on: (_event: string, listener: typeof navigate) => {
              navigate = listener;
            },
          },
        } as unknown as Electron.BrowserWindow;

        const primaryStub = {
          start: Deferred.succeed(retried, undefined).pipe(Effect.asVoid),
        } as unknown as DesktopBackendPool.DesktopBackendInstance;

        const electronAppLayer = Layer.succeed(ElectronApp.ElectronApp, {
          on: (event: string, listener: (...args: readonly unknown[]) => void) =>
            Effect.sync(() => {
              const list = appListeners.get(event) ?? [];
              list.push(listener);
              appListeners.set(event, list);
            }),
          quit: Effect.void,
        } as unknown as ElectronApp.ElectronApp["Service"]);

        const electronWindowLayer = Layer.succeed(ElectronWindow.ElectronWindow, {
          create: (_options, behavior) =>
            Effect.sync(() => {
              if (behavior?.auxiliary === true) {
                return recovery;
              }
              const created = makeFakeMainBrowserWindow();
              mainWindows.push(created);
              for (const listener of appListeners.get("browser-window-created") ?? []) {
                listener({}, created.window);
              }
              return created.window;
            }),
          main: Ref.get(mainWindowRef),
          currentMainOrFirst: Ref.get(mainWindowRef),
          focusedMainOrFirst: Ref.get(mainWindowRef),
          setMain: (window) => Ref.set(mainWindowRef, Option.some(window)),
          clearMain: (window) =>
            Ref.update(mainWindowRef, (current) => {
              if (Option.isNone(current)) return current;
              if (Option.isSome(window) && current.value !== window.value) return current;
              return Option.none();
            }).pipe(Effect.andThen(Deferred.succeed(mainCleared, undefined)), Effect.asVoid),
          prepareReveal: () => Effect.succeed(false),
          reveal: (window) =>
            Effect.sync(() => {
              revealed.push(window);
              if (mainWindows[0]?.window === window) {
                Deferred.doneUnsafe(firstMainRevealed, Effect.void);
              }
              if (!window.isDestroyed() && !window.isVisible()) {
                window.show();
              }
            }),
          sendAll: () => Effect.void,
          destroyAll: Effect.void,
          syncAllAppearance: () => Effect.void,
        } satisfies ElectronWindow.ElectronWindow["Service"]);

        const sharedBaseLayer = Layer.mergeAll(
          DesktopState.layer,
          DesktopEnvironment.layer({
            dirname: "/repo/apps/desktop/dist-electron",
            homeDirectory: "/Users/alice",
            platform: "darwin",
            processArch: "arm64",
            appVersion: "1.2.3",
            appPath: "/repo",
            isPackaged: false,
            resourcesPath: "/repo/resources",
            runningUnderArm64Translation: false,
          }).pipe(
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                DesktopConfig.layerTest({
                  T3CODE_PORT: "3773",
                  VITE_DEV_SERVER_URL: "http://127.0.0.1:5733",
                }),
              ),
            ),
          ),
          FileSystem.layerNoop({
            readFileString: () => Effect.succeed("1.2.2"),
            writeFileString: () =>
              Effect.sync(() => {
                const barrier = readyBarriers[readyIndex];
                readyIndex += 1;
                if (barrier !== undefined) Deferred.doneUnsafe(barrier, Effect.void);
              }),
          }),
          electronAppLayer,
          electronWindowLayer,
          Layer.succeed(ElectronShell.ElectronShell, {
            openExternal: () => Effect.succeed(true),
            openSystemSettings: () => Effect.succeed(true),
            copyText: () => Effect.void,
          } satisfies ElectronShell.ElectronShell["Service"]),
          Layer.succeed(ElectronTheme.ElectronTheme, {
            shouldUseDarkColors: Effect.succeed(false),
            setSource: () => Effect.void,
            onUpdated: () => Effect.void,
          } satisfies ElectronTheme.ElectronTheme["Service"]),
          Layer.mock(ElectronPowerMonitor.ElectronPowerMonitor)({
            onSimpleEvent: () => Effect.void,
          }),
          Layer.succeed(ElectronMenu.ElectronMenu, {
            setApplicationMenu: () => Effect.void,
            popupTemplate: () => Effect.void,
            showContextMenu: () => Effect.succeedNone,
          } satisfies ElectronMenu.ElectronMenu["Service"]),
          Layer.succeed(DesktopAssets.DesktopAssets, {
            iconPaths: Effect.succeed({
              ico: Option.none<string>(),
              icns: Option.none<string>(),
              png: Option.none<string>(),
            }),
            resolveResourcePath: () => Effect.succeed(Option.none<string>()),
          } satisfies DesktopAssets.DesktopAssets["Service"]),
          Layer.succeed(DesktopAppSettings.DesktopAppSettings, {
            get: Effect.succeed(DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS),
            load: Effect.succeed(DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS),
            savesChanges: Effect.succeed(true),
            setMainWindowBounds: () =>
              Effect.succeed({
                settings: DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
                changed: false,
              }),
            setServerExposureMode: () => Effect.die("unexpected"),
            setTailscaleServe: () => Effect.die("unexpected"),
            setUpdateChannel: () => Effect.die("unexpected"),
            setAppIcon: () => Effect.die("unexpected"),
            setWslBackendEnabled: () => Effect.die("unexpected"),
            setWsConnectUrl: () => Effect.die("unexpected"),
            wsConnectUrlChanges: Stream.empty,
            setWslDistro: () => Effect.die("unexpected"),
            setWslOnly: () => Effect.die("unexpected"),
            setLocalEnvironmentEnabled: () => Effect.die("unexpected"),
            applyWslWindowsFallback: Effect.die("unexpected"),
            applyWslWindowsFallbackInMemory: Effect.die("unexpected"),
          } satisfies DesktopAppSettings.DesktopAppSettings["Service"]),
          Layer.mock(DesktopClientSettings.DesktopClientSettings)({
            get: Effect.succeedNone,
          }),
          Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
            getState: Effect.die("unexpected"),
            backendConfig: Effect.succeed({
              port: 3773,
              bindHost: "127.0.0.1",
              httpBaseUrl: new URL("http://127.0.0.1:3773"),
              tailscaleServeEnabled: false,
              tailscaleServePort: 443,
            }),
            configureFromSettings: () => Effect.die("unexpected"),
            setMode: () => Effect.die("unexpected"),
            setTailscaleServeEnabled: () => Effect.die("unexpected"),
            getAdvertisedEndpoints: Effect.die("unexpected"),
          } satisfies DesktopServerExposure.DesktopServerExposure["Service"]),
          Layer.succeed(DesktopRendererHistory.DesktopRendererHistory, {
            register: () => Effect.void,
            recordMetrics: () => Effect.void,
            shutdown: Effect.void,
          }),
          Layer.succeed(DesktopPrimaryPaste.DesktopPrimaryPaste, {
            enabled: true,
          }),
          Layer.mock(PreviewPasskeys.PreviewPasskeys)({
            bridgeEnabled: false,
            installSessionHandlers: () => {},
            attachGuest: () => () => {},
          }),
          Layer.mock(PreviewManager.PreviewManager)({
            getBrowserSession: () => Effect.succeed({} as Electron.Session),
            setMainWindow: () => Effect.void,
            prepareWebview: () => Effect.void,
            isBrowserPartition: () => false,
            getBrowserPartition: () => Effect.succeed("persist:t3code-preview-test"),
            reapplyZoom: () => Effect.void,
          }),
          Layer.succeed(DesktopUpdates.DesktopUpdates, {
            subscribe: Effect.succeed({
              latest: updateState({ status: "disabled" }),
              changes: Stream.empty,
            }),
            check: () => Effect.void,
          } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
          Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
            primary: Effect.succeed(primaryStub),
          } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]),
        );

        const fullLayer = DesktopWindow.layer.pipe(Layer.provideMerge(sharedBaseLayer));

        yield* Effect.gen(function* () {
          const state = yield* DesktopState.DesktopState;
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          const electronWindow = yield* ElectronWindow.ElectronWindow;

          yield* listen;

          if (scenario === "closed-before-first-ready") {
            yield* desktopWindow.ensureMain;
            mainWindows[0]!.window.close();
            yield* Deferred.await(mainCleared);
          } else {
            yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
            yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
            yield* Deferred.await(readyBarriers[0]);
            mainWindows[0]!.emitWindow("ready-to-show");
            yield* Deferred.await(firstMainRevealed);
            mainWindows[0]!.window.close();
            yield* Deferred.await(mainCleared);
          }

          yield* SubscriptionRef.set(state.primaryBackendStartup, {
            _tag: "Failing",
            reason: "The server could not start (code=79).",
            managedPolicy: false,
            secretStoreMaintenance: true,
            output: "maintenance handoff",
          });
          yield* Deferred.await(maintenanceRendered);

          navigate!({ preventDefault: () => {} }, "https://startup-recovery.invalid/retry");
          yield* Deferred.await(retried);

          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
          yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
          yield* Deferred.await(
            scenario === "closed-before-first-ready" ? readyBarriers[0] : readyBarriers[1],
          );

          const currentMain = yield* electronWindow.main;
          expect(Option.isSome(currentMain)).toBe(true);
          const replacement = mainWindows[1];
          expect(replacement).toBeDefined();
          expect(Option.getOrThrow(currentMain)).toBe(replacement!.window);
          expect(revealed).not.toContain(replacement!.window);
          expect(recoveryCloseCount).toBe(0);

          replacement!.emitWindow("ready-to-show");
          yield* Deferred.await(recoveryClosed);
          expect(revealed).toContain(replacement!.window);
          expect(replacement!.window.isVisible()).toBe(true);
          expect(recoveryCloseCount).toBe(1);
        }).pipe(Effect.provide(fullLayer));
      }),
    ),
);

it.effect.each([true, false] as const)(
  "handles a generic failure after maintenance Retry when mainVisible=%s",
  (mainVisible) =>
    Effect.scoped(
      Effect.gen(function* () {
        const readyObserved = yield* Deferred.make<void>();
        const maintenanceRendered = yield* Deferred.make<void>();
        const retried = yield* Deferred.make<void>();
        const genericChecked = yield* Deferred.make<void>();
        let closeCount = 0;
        let visible = true;
        const loaded: string[] = [];
        const titles: string[] = [];
        let navigate: ((event: { preventDefault: () => void }, url: string) => void) | undefined;
        const main = {
          isDestroyed: () => false,
          isVisible: () => visible,
          on: () => {},
          once: () => {},
        } as unknown as Electron.BrowserWindow;
        const recovery = {
          isDestroyed: () => false,
          close: () => {
            closeCount += 1;
          },
          setTitle: (title: string) => {
            titles.push(title);
          },
          loadURL: (url: string) => {
            loaded.push(url);
            if (decodeURIComponent(url).includes("maintenance before generic")) {
              Deferred.doneUnsafe(maintenanceRendered, Effect.void);
            }
            return Promise.resolve();
          },
          once: () => {},
          webContents: {
            setWindowOpenHandler: () => {},
            on: (_event: string, listener: typeof navigate) => {
              navigate = listener;
            },
          },
        } as unknown as Electron.BrowserWindow;
        const primaryStub = {
          start: Deferred.succeed(retried, undefined).pipe(Effect.asVoid),
        } as unknown as DesktopBackendPool.DesktopBackendInstance;
        const state = yield* DesktopState.DesktopState;
        yield* listen.pipe(
          Effect.provide(
            Layer.mergeAll(
              FileSystem.layerNoop({
                readFileString: () => Effect.succeed("0.1.2"),
                writeFileString: () =>
                  Deferred.succeed(readyObserved, undefined).pipe(Effect.asVoid),
              }),
              Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
                appVersion: "0.1.3",
                stateDir: "/task/state",
                logDir: "/task/logs",
                path: { join: (...parts: string[]) => parts.join("/") },
              } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
              Layer.succeed(ElectronApp.ElectronApp, {
                on: () => Effect.void,
              } as unknown as ElectronApp.ElectronApp["Service"]),
              Layer.succeed(
                ElectronShell.ElectronShell,
                {} as ElectronShell.ElectronShell["Service"],
              ),
              Layer.succeed(ElectronTheme.ElectronTheme, {
                shouldUseDarkColors: Effect.succeed(false),
              } as ElectronTheme.ElectronTheme["Service"]),
              Layer.succeed(ElectronWindow.ElectronWindow, {
                main: Effect.succeedSome(main),
                create: () => Effect.succeed(recovery),
                reveal: () => Effect.void,
              } as unknown as ElectronWindow.ElectronWindow["Service"]),
              Layer.succeed(DesktopUpdates.DesktopUpdates, {
                subscribe: Effect.succeed({
                  latest: updateState({ status: "disabled" }),
                  changes: Stream.empty,
                }),
                check: () => Deferred.succeed(genericChecked, undefined),
              } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
              Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
                primary: Effect.succeed(primaryStub),
              } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]),
              layerDesktopWindowStub(),
            ),
          ),
        );

        yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
        yield* Deferred.await(readyObserved);

        yield* SubscriptionRef.set(state.primaryBackendStartup, {
          _tag: "Failing",
          reason: "The server could not start (code=79).",
          managedPolicy: false,
          secretStoreMaintenance: true,
          output: "maintenance before generic",
        });
        yield* Deferred.await(maintenanceRendered);

        navigate!({ preventDefault: () => {} }, "https://startup-recovery.invalid/retry");
        yield* Deferred.await(retried);

        visible = mainVisible;
        yield* SubscriptionRef.set(state.primaryBackendStartup, {
          _tag: "Failing",
          reason: "Server failed after retry",
          managedPolicy: false,
          output: "generic failure after retry",
        });
        yield* Deferred.await(genericChecked);

        if (mainVisible) {
          expect(closeCount).toBe(1);
        } else {
          expect(closeCount).toBe(0);
          const lastHtml = decodeURIComponent(loaded.at(-1)!);
          expect(lastHtml).toContain("generic failure after retry");
          expect(lastHtml).not.toContain("startup-recovery.invalid/retry");
          expect(titles).toContain("T3 Code could not start");
        }
      }),
    ).pipe(Effect.provide(DesktopState.layer)),
);

it.effect.each(["quitting-ref", "quit-action"] as const)(
  "does not activate or reveal a main window when Ready arrives during %s after Retry",
  (quitPath) =>
    Effect.scoped(
      Effect.gen(function* () {
        const maintenanceRendered = yield* Deferred.make<void>();
        const retried = yield* Deferred.make<void>();
        const quitCalled = yield* Deferred.make<void>();
        const readyObserved = yield* Deferred.make<void>();
        const revealed: Array<Electron.BrowserWindow> = [];
        let activateCount = 0;
        let navigate: ((event: { preventDefault: () => void }, url: string) => void) | undefined;
        const main = {
          isDestroyed: () => false,
          isVisible: () => false,
          on: () => {},
          once: () => {},
        } as unknown as Electron.BrowserWindow;
        const recovery = {
          isDestroyed: () => false,
          close: () => {},
          loadURL: (url: string) => {
            if (decodeURIComponent(url).includes("maintenance before quit")) {
              Deferred.doneUnsafe(maintenanceRendered, Effect.void);
            }
            return Promise.resolve();
          },
          once: () => {},
          webContents: {
            setWindowOpenHandler: () => {},
            on: (_event: string, listener: typeof navigate) => {
              navigate = listener;
            },
          },
        } as unknown as Electron.BrowserWindow;
        const primaryStub = {
          start: Deferred.succeed(retried, undefined).pipe(Effect.asVoid),
        } as unknown as DesktopBackendPool.DesktopBackendInstance;
        const state = yield* DesktopState.DesktopState;
        yield* listen.pipe(
          Effect.provide(
            Layer.mergeAll(
              FileSystem.layerNoop({
                readFileString: () => Effect.succeed("0.1.2"),
                writeFileString: () =>
                  Deferred.succeed(readyObserved, undefined).pipe(Effect.asVoid),
              }),
              Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
                appVersion: "0.1.3",
                stateDir: "/task/state",
                logDir: "/task/logs",
                path: { join: (...parts: string[]) => parts.join("/") },
              } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
              Layer.succeed(ElectronApp.ElectronApp, {
                on: () => Effect.void,
                quit: Deferred.succeed(quitCalled, undefined).pipe(Effect.asVoid),
              } as unknown as ElectronApp.ElectronApp["Service"]),
              Layer.succeed(
                ElectronShell.ElectronShell,
                {} as ElectronShell.ElectronShell["Service"],
              ),
              Layer.succeed(ElectronTheme.ElectronTheme, {
                shouldUseDarkColors: Effect.succeed(false),
              } as ElectronTheme.ElectronTheme["Service"]),
              Layer.succeed(ElectronWindow.ElectronWindow, {
                main: Effect.succeedSome(main),
                create: () => Effect.succeed(recovery),
                reveal: (window: Electron.BrowserWindow) =>
                  Effect.sync(() => {
                    revealed.push(window);
                  }),
              } as unknown as ElectronWindow.ElectronWindow["Service"]),
              Layer.succeed(DesktopUpdates.DesktopUpdates, {
                subscribe: Effect.succeed({
                  latest: updateState({ status: "disabled" }),
                  changes: Stream.empty,
                }),
                check: () => Effect.void,
              } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
              Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
                primary: Effect.succeed(primaryStub),
              } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]),
              layerDesktopWindowStub(
                Effect.sync(() => {
                  activateCount += 1;
                  revealed.push(main);
                }),
              ),
            ),
          ),
        );

        yield* SubscriptionRef.set(state.primaryBackendStartup, {
          _tag: "Failing",
          reason: "The server could not start (code=79).",
          managedPolicy: false,
          secretStoreMaintenance: true,
          output: "maintenance before quit",
        });
        yield* Deferred.await(maintenanceRendered);

        navigate!({ preventDefault: () => {} }, "https://startup-recovery.invalid/retry");
        yield* Deferred.await(retried);

        if (quitPath === "quitting-ref") {
          yield* Ref.set(state.quitting, true);
        } else {
          navigate!({ preventDefault: () => {} }, "https://startup-recovery.invalid/quit");
          yield* Deferred.await(quitCalled);
        }

        yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
        yield* Deferred.await(readyObserved);

        expect(activateCount).toBe(0);
        expect(revealed).toEqual([]);
      }),
    ).pipe(Effect.provide(DesktopState.layer)),
);
