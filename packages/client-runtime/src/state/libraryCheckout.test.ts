import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { LibraryOperationError, type LibraryCheckoutPin } from "@t3tools/contracts/libraryRpc";
import type {
  LibraryBlockedMcpComponent,
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createLibraryCommands } from "./library.ts";
import { checkoutLockAction, createLibraryCheckoutWorkflow } from "./libraryCheckout.ts";

const environmentId = EnvironmentId.make("destination");
const projectId = ProjectId.make("destination-project");
const declaredA = `sha256:${"a".repeat(64)}`;
const declaredB = `sha256:${"b".repeat(64)}`;
const pin = (patch: Partial<LibraryCheckoutPin>): LibraryCheckoutPin => ({
  applies: "repository",
  status: "missing",
  selection: [],
  selectionDigest: declaredA,
  lockGeneration: 0,
  lockDigest: null,
  locked: [],
  environmentGeneration: 0,
  ...patch,
});

const blockedEntry: LibraryBlockedMcpComponent = {
  packageId: "acme.remote" as LibraryPackageId,
  revisionId: declaredA as LibraryRevisionId,
  componentId: "remote" as LibraryComponentId,
  reason: "broker-required",
};

describe("checkoutLockAction", () => {
  it.each([
    [pin({ applies: "environment", status: "absent" }), null],
    [pin({ applies: "none", status: "absent" }), null],
    [pin({ status: "missing" }), "generate"],
    [pin({ status: "missing", checkoutState: "worktree-missing" }), null],
    [pin({ status: "stale", lockGeneration: 2 }), "regenerate"],
    [pin({ status: "invalid", lockGeneration: 2 }), "regenerate"],
    // An unreadable lock is repaired or removed by hand; the writer refuses it.
    [pin({ status: "invalid", lockGeneration: null }), null],
    [pin({ status: "valid", lockGeneration: 2 }), null],
    [pin({ status: "unavailable", lockGeneration: 2 }), null],
    [pin({ status: "conflict", lockGeneration: 2 }), null],
    [pin({ status: "missing", blockedMcp: [blockedEntry] }), null],
    [pin({ status: "stale", lockGeneration: 2, blockedMcp: [blockedEntry] }), null],
    [pin({ status: "conflict", lockGeneration: 2, blockedMcp: [blockedEntry] }), null],
    [pin({ status: "declaration-invalid" }), null],
  ] as const)("%o offers %s", (input, expected) => {
    expect(checkoutLockAction(input)).toBe(expected);
  });
});

describe("Library checkout workflow", () => {
  it("writes the inspected declaration and generation, showing what changed after a conflict", async () => {
    const registry = AtomRegistry.make();
    try {
      const commands = createLibraryCommands(
        Atom.runtime(Layer.empty as Layer.Layer<EnvironmentRegistry>),
      );
      let onDisk = pin({ status: "stale", lockGeneration: 1 });
      const writes: Array<unknown> = [];
      const workflow = createLibraryCheckoutWorkflow({
        registry,
        environmentId,
        projectId,
        available: () => true,
        commands: {
          inspectCheckout: {
            ...commands.inspectCheckout,
            run: (_, request) =>
              Effect.suspend(() => {
                expect(request).toEqual({ environmentId, input: { projectId } });
                return Effect.succeed(onDisk);
              }),
          },
          writeCheckoutLock: {
            ...commands.writeCheckoutLock,
            run: (_, request) =>
              Effect.suspend(() => {
                writes.push(request);
                if (
                  request.input.expectedGeneration !== onDisk.lockGeneration ||
                  request.input.expectedSelectionDigest !== onDisk.selectionDigest
                ) {
                  return Effect.fail(
                    new LibraryOperationError({
                      reason: "lock-changed",
                      actualGeneration: onDisk.lockGeneration ?? 0,
                    }),
                  );
                }
                onDisk = pin({
                  status: "valid",
                  selectionDigest: onDisk.selectionDigest,
                  lockGeneration: onDisk.lockGeneration + 1,
                });
                return Effect.succeed(onDisk);
              }),
          },
        },
      });
      await workflow.refresh();
      onDisk = pin({ status: "stale", lockGeneration: 2 });
      await workflow.writeLock();
      expect(workflow.getSnapshot()).toMatchObject({
        error: "lock-changed",
        actualGeneration: 2,
        pin: { lockGeneration: 2 },
      });
      // t3.json changed at the same generation: the server refuses, the client re-inspects.
      onDisk = pin({ status: "stale", selectionDigest: declaredB, lockGeneration: 2 });
      await workflow.writeLock();
      expect(workflow.getSnapshot()).toMatchObject({
        error: "lock-changed",
        pin: { selectionDigest: declaredB, lockGeneration: 2 },
      });
      await workflow.writeLock();
      const write = (expectedGeneration: number, expectedSelectionDigest: string) => ({
        environmentId,
        input: { projectId, expectedGeneration, expectedSelectionDigest },
      });
      expect(writes).toEqual([write(1, declaredA), write(2, declaredA), write(2, declaredB)]);
      expect(workflow.getSnapshot()).toMatchObject({
        error: null,
        pin: { status: "valid", selectionDigest: declaredB, lockGeneration: 3 },
      });
      // A valid lock offers nothing to write.
      await workflow.writeLock();
      expect(writes).toHaveLength(3);
    } finally {
      registry.dispose();
    }
  });

  it("surfaces blockedMcp from inspected pins and write conflict errors without offering a lock write", async () => {
    const registry = AtomRegistry.make();
    try {
      const commands = createLibraryCommands(
        Atom.runtime(Layer.empty as Layer.Layer<EnvironmentRegistry>),
      );
      let currentPin = pin({
        applies: "environment",
        status: "conflict",
        blockedMcp: [blockedEntry],
      });
      let writes = 0;
      const workflow = createLibraryCheckoutWorkflow({
        registry,
        environmentId,
        projectId,
        available: () => true,
        commands: {
          inspectCheckout: {
            ...commands.inspectCheckout,
            run: () => Effect.sync(() => currentPin),
          },
          writeCheckoutLock: {
            ...commands.writeCheckoutLock,
            run: () =>
              Effect.suspend(() => {
                writes += 1;
                return Effect.fail(
                  new LibraryOperationError({
                    reason: "conflict",
                    blockedMcp: [blockedEntry],
                  }),
                );
              }),
          },
        },
      });
      await workflow.refresh();
      expect(workflow.getSnapshot().blockedMcp).toEqual([blockedEntry]);
      await workflow.writeLock();
      expect(writes).toBe(0);

      // Even if a stale pin briefly lacked blockedMcp, writeLock conflict surfaces it.
      currentPin = pin({ applies: "repository", status: "missing", lockGeneration: 0 });
      await workflow.refresh();
      expect(workflow.getSnapshot().blockedMcp).toEqual([]);
      await workflow.writeLock();
      expect(writes).toBe(1);
      expect(workflow.getSnapshot()).toMatchObject({
        error: "conflict",
        blockedMcp: [blockedEntry],
      });
    } finally {
      registry.dispose();
    }
  });
});
