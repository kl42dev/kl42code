// @effect-diagnostics nodeBuiltinImport:off -- Receipt integrity tests compute SHA-256 fixtures with node:crypto.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import fixture from "./fixtures/gateway-protocol.json" with { type: "json" };
import { OMP_GATEWAY_PROTOCOL } from "./gatewayProtocol.ts";
import {
  compareWsOmpVersions,
  computeWsOmpReceiptIdentity,
  deriveWsOmpRuntimeStatus,
  inspectWsOmpRuntimeRoot,
  resolveWsOmpOwnerMaintenance,
  wsOmpRuntimePaths,
  type WsOmpActivationReceipt,
} from "./wsMaintenance.ts";

const makeReceiptFixture = Effect.fn("wsMaintenance.test.makeReceiptFixture")(function* (input: {
  readonly baseDir: string;
  readonly version: string;
  readonly binaryContent?: string;
  readonly ompCommit?: string;
  readonly t3Commit?: string;
  readonly revision?: number;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const paths = wsOmpRuntimePaths(path, input.baseDir);
  const distDir = path.join(paths.root, "versions", input.version, "dist");
  yield* fs.makeDirectory(distDir, { recursive: true });
  const binaryPath = path.join(distDir, "omp");
  const content = input.binaryContent ?? `#!/bin/sh\necho ${input.version}\n`;
  yield* fs.writeFileString(binaryPath, content);
  const binarySha256 = NodeCrypto.createHash("sha256").update(content).digest("hex");
  const receipt: WsOmpActivationReceipt = {
    version: input.version,
    releaseTag: `0.1.12-nightly.20261124.ws-900012.${input.revision ?? 1}`,
    ompCommit: input.ompCommit ?? "1".repeat(40),
    t3Commit: input.t3Commit ?? "2".repeat(40),
    sha256: "a".repeat(64),
    binarySha256,
  };
  yield* fs.writeFileString(
    path.join(paths.root, "versions", input.version, "receipt.json"),
    JSON.stringify(receipt),
  );
  return { paths, binaryPath, receipt };
});

it.each([
  ["18.18.3", "18.18.3-ws.900003.1", -1],
  ["18.18.3-ws.900003.1", "18.18.3-ws.900003.1", 0],
  ["18.18.3-ws.900003.1", "18.18.3-ws.900003.2", -1],
  ["18.18.3-ws.900003.2", "18.18.3-ws.900003.1", 1],
] as const)("compares WS ownership and revision: %s -> %s", (current, latest, expected) => {
  expect(Math.sign(compareWsOmpVersions(current, latest))).toBe(expected);
});

it.live(
  "inspects missing, incompatible, ready, rollback-eligible, and tampered WS OMP activation receipts",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Enforces: [R-STATUS-1]
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-omp-inspect-" });
        const paths = wsOmpRuntimePaths(path, baseDir);

        // 1. Missing root reports missing status with canInstall=true.
        const missing = yield* inspectWsOmpRuntimeRoot({ baseDir });
        expect(missing.kind).toBe("missing");
        const missingStatus = deriveWsOmpRuntimeStatus({
          inspection: missing,
          revision: 0,
          hostSupported: true,
          changing: false,
          busy: false,
          sharedWithOmpInstance: false,
        });
        expect(missingStatus).toMatchObject({
          phase: "missing",
          canInstall: true,
          canUpdate: false,
          canRollback: false,
          canDeactivate: false,
          deactivateBlockedReason: "not-installed",
          managedCapabilitySupported: false,
          reason: "missing",
        });

        // 2. First installed version with default pre-C1a verifier reports incompatible and allows deactivate.
        const v1 = yield* makeReceiptFixture({
          baseDir,
          version: "19.1.0-ws.900012.1",
          revision: 1,
        });
        const activeFile =
          paths.channelMajor === "19"
            ? path.join(paths.root, "active-bridge.json")
            : path.join(paths.root, "active.json");
        yield* fs.writeFileString(
          activeFile,
          JSON.stringify(
            paths.channelMajor === "19" ? { active: v1.receipt, previous: null } : v1.receipt,
          ),
        );

        const defaultPreC1a = yield* inspectWsOmpRuntimeRoot({ baseDir });
        expect(defaultPreC1a.kind).toBe("incompatible");
        const incompatibleStatus = deriveWsOmpRuntimeStatus({
          inspection: defaultPreC1a,
          revision: 1,
          hostSupported: true,
          changing: false,
          busy: false,
          sharedWithOmpInstance: false,
        });
        expect(incompatibleStatus).toMatchObject({
          phase: "incompatible",
          activeVersion: "19.1.0-ws.900012.1",
          previousVersion: null,
          canInstall: false,
          canUpdate: true,
          canRollback: false,
          canDeactivate: true,
          deactivateBlockedReason: null,
          managedCapabilitySupported: false,
          reason: "incompatible-runtime",
          message: OMP_GATEWAY_PROTOCOL.incompatibleRuntimeMessage,
        });

        // When shared with an ordinary OMP instance, deactivate is blocked cleanly.
        const sharedStatus = deriveWsOmpRuntimeStatus({
          inspection: defaultPreC1a,
          revision: 1,
          hostSupported: true,
          changing: false,
          busy: false,
          sharedWithOmpInstance: true,
        });
        expect(sharedStatus.canDeactivate).toBe(false);
        expect(sharedStatus.deactivateBlockedReason).toBe("shared-with-omp-instance");

        // 3. When verifier accepts the receipt, inspection reports ready with verified binaryPath.
        const ready = yield* inspectWsOmpRuntimeRoot({
          baseDir,
          verifyManagedReceipt: (receipt) => receipt.ompCommit === "1".repeat(40),
        });
        expect(ready.kind).toBe("ready");
        if (ready.kind === "ready") {
          expect(ready.binaryPath).toBe(v1.binaryPath);
        }

        // 4. With a valid previous receipt, canRollback becomes true and deactivate blocks with has-previous-receipt.
        const v2 = yield* makeReceiptFixture({
          baseDir,
          version: "19.1.0-ws.900012.2",
          ompCommit: "3".repeat(40),
          revision: 2,
        });
        if (paths.channelMajor === "19") {
          yield* fs.writeFileString(
            activeFile,
            JSON.stringify({ active: v2.receipt, previous: v1.receipt }),
          );
        } else {
          yield* fs.writeFileString(activeFile, JSON.stringify(v2.receipt));
          yield* fs.writeFileString(
            path.join(paths.root, "previous.json"),
            JSON.stringify(v1.receipt),
          );
        }
        const withPrevious = yield* inspectWsOmpRuntimeRoot({
          baseDir,
          verifyManagedReceipt: () => true,
        });
        expect(withPrevious.kind).toBe("ready");
        expect(withPrevious.canRollback).toBe(true);
        const withPreviousStatus = deriveWsOmpRuntimeStatus({
          inspection: withPrevious,
          revision: 2,
          hostSupported: true,
          changing: false,
          busy: false,
          sharedWithOmpInstance: false,
        });
        expect(withPreviousStatus.canRollback).toBe(true);
        expect(withPreviousStatus.canDeactivate).toBe(false);
        expect(withPreviousStatus.deactivateBlockedReason).toBe("has-previous-receipt");

        // 5. Tampering with the installed binary fails SHA-256 verification and reports invalid receipt.
        yield* fs.writeFileString(v2.binaryPath, "tampered-binary");
        const tampered = yield* inspectWsOmpRuntimeRoot({
          baseDir,
          verifyManagedReceipt: () => true,
        });
        expect(tampered.kind).toBe("invalid");
        expect(tampered.canRollback).toBe(true);

        // 6. Interrupted deactivation (receipt removed while launcher remains on disk)
        // produces a distinct receiptIdentity and exposes retryable deactivate with reason=deactivation-incomplete.
        yield* fs.remove(activeFile);
        yield* fs.writeFileString(paths.launcherPath, "#!/bin/sh\n");
        const dangling = yield* inspectWsOmpRuntimeRoot({ baseDir });
        expect(dangling.kind).toBe("missing");
        expect(dangling.launcherPresent).toBe(true);
        expect(dangling.receiptIdentity).not.toBe(missing.receiptIdentity);
        const danglingStatus = deriveWsOmpRuntimeStatus({
          inspection: dangling,
          revision: 3,
          hostSupported: true,
          changing: false,
          busy: false,
          sharedWithOmpInstance: false,
        });
        expect(danglingStatus).toMatchObject({
          phase: "missing",
          canInstall: true,
          canDeactivate: true,
          deactivateBlockedReason: null,
          reason: "deactivation-incomplete",
          receiptIdentity: dangling.receiptIdentity,
        });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it("derives safe runtime statuses matching shared fixtures, computes restart-safe receipt identity, and detects interrupted deactivation", () => {
  // Enforces: [R-STATUS-1]
  const receiptV1: WsOmpActivationReceipt = {
    version: "19.1.0-ws.900012.1",
    releaseTag: "0.1.12-nightly.20261124.ws-900012.1",
    ompCommit: "1".repeat(40),
    t3Commit: "2".repeat(40),
    sha256: "a".repeat(64),
    binarySha256: "b".repeat(64),
  };
  const receiptV2: WsOmpActivationReceipt = {
    ...receiptV1,
    version: "19.1.0-ws.900012.2",
  };
  const receiptIncompat: WsOmpActivationReceipt = {
    ...receiptV1,
    version: "19.1.0-ws.900010.1",
  };
  const baseRoot = { root: "/r", channelMajor: "19" as const, launcherPath: "/r/omp-bridge" };
  const idFor = (
    launcherPresent: boolean,
    active: WsOmpActivationReceipt | null,
    previous: WsOmpActivationReceipt | null,
  ) => computeWsOmpReceiptIdentity({ channelMajor: "19", launcherPresent, active, previous });

  expect(
    deriveWsOmpRuntimeStatus({
      inspection: {
        ...baseRoot,
        kind: "missing",
        launcherPresent: false,
        receiptIdentity: idFor(false, null, null),
        active: null,
        previous: null,
        canRollback: false,
      },
      revision: 0,
      hostSupported: true,
      changing: false,
      busy: false,
      sharedWithOmpInstance: false,
    }),
  ).toEqual(fixture.ownerRuntimeStatuses.missing);

  expect(
    deriveWsOmpRuntimeStatus({
      inspection: {
        ...baseRoot,
        kind: "missing",
        launcherPresent: true,
        receiptIdentity: idFor(true, null, null),
        active: null,
        previous: null,
        canRollback: false,
      },
      revision: 0,
      hostSupported: true,
      changing: false,
      busy: false,
      sharedWithOmpInstance: false,
    }),
  ).toEqual(fixture.ownerRuntimeStatuses.deactivationIncomplete);

  expect(
    deriveWsOmpRuntimeStatus({
      inspection: {
        ...baseRoot,
        kind: "ready",
        launcherPresent: true,
        receiptIdentity: idFor(true, receiptV1, null),
        binaryPath: "/r/v1/omp",
        active: receiptV1,
        previous: null,
        canRollback: false,
      },
      revision: 1,
      hostSupported: true,
      changing: false,
      busy: false,
      sharedWithOmpInstance: false,
    }),
  ).toEqual(fixture.ownerRuntimeStatuses.readyFirstInstall);

  expect(
    deriveWsOmpRuntimeStatus({
      inspection: {
        ...baseRoot,
        kind: "ready",
        launcherPresent: true,
        receiptIdentity: idFor(true, receiptV2, receiptV1),
        binaryPath: "/r/v2/omp",
        active: receiptV2,
        previous: receiptV1,
        canRollback: true,
      },
      revision: 2,
      hostSupported: true,
      changing: false,
      busy: false,
      sharedWithOmpInstance: false,
    }),
  ).toEqual(fixture.ownerRuntimeStatuses.readyWithRollback);

  expect(
    deriveWsOmpRuntimeStatus({
      inspection: {
        ...baseRoot,
        kind: "ready",
        launcherPresent: true,
        receiptIdentity: idFor(true, receiptV1, null),
        binaryPath: "/r/v1/omp",
        active: receiptV1,
        previous: null,
        canRollback: false,
      },
      revision: 3,
      hostSupported: true,
      changing: false,
      busy: false,
      sharedWithOmpInstance: true,
    }),
  ).toEqual(fixture.ownerRuntimeStatuses.readySharedDeactivateBlocked);

  expect(
    deriveWsOmpRuntimeStatus({
      inspection: {
        ...baseRoot,
        kind: "incompatible",
        launcherPresent: true,
        receiptIdentity: idFor(true, receiptIncompat, receiptV1),
        binaryPath: "/r/incompat/omp",
        active: receiptIncompat,
        previous: receiptV1,
        canRollback: true,
      },
      revision: 4,
      hostSupported: true,
      changing: false,
      busy: false,
      sharedWithOmpInstance: false,
    }),
  ).toEqual(fixture.ownerRuntimeStatuses.incompatible);

  expect(
    deriveWsOmpRuntimeStatus({
      inspection: {
        ...baseRoot,
        kind: "ready",
        launcherPresent: true,
        receiptIdentity: idFor(true, receiptV1, null),
        binaryPath: "/r/v1/omp",
        active: receiptV1,
        previous: null,
        canRollback: false,
      },
      revision: 5,
      hostSupported: true,
      changing: true,
      busy: false,
      sharedWithOmpInstance: false,
    }),
  ).toEqual(fixture.ownerRuntimeStatuses.changing);

  expect(
    deriveWsOmpRuntimeStatus({
      inspection: {
        ...baseRoot,
        kind: "missing",
        launcherPresent: false,
        receiptIdentity: idFor(false, null, null),
        active: null,
        previous: null,
        canRollback: false,
      },
      revision: 0,
      hostSupported: false,
      changing: false,
      busy: false,
      sharedWithOmpInstance: false,
    }),
  ).toEqual(fixture.ownerRuntimeStatuses.hostUnsupported);
});

it.live(
  "resolves owner-level WS OMP maintenance commands sharing the root lock key and reports unsupported on win32",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-omp-owner-" });
        const paths = wsOmpRuntimePaths(path, baseDir);

        const win32 = yield* resolveWsOmpOwnerMaintenance({
          baseDir,
          env: process.env,
        }).pipe(Effect.provideService(HostProcess.Platform, "win32"));
        expect(win32.supported).toBe(false);
        expect(win32.lockKey).toBe(paths.lockKey);

        const native = yield* resolveWsOmpOwnerMaintenance({
          baseDir,
          env: process.env,
        });
        if (native.supported) {
          for (const op of ["install", "update", "rollback", "deactivate"] as const) {
            const cmd = native.commandFor(op);
            expect(cmd.lockKey).toBe(paths.lockKey);
            expect(cmd.args.at(-1)).toBe(op);
            expect(cmd.root).toBe(paths.root);
            expect(cmd.launcherPath).toBe(paths.launcherPath);
          }
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
