import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { LibraryOperationError, type LibraryCheckoutPin } from "@t3tools/contracts/libraryRpc";
import * as Cause from "effect/Cause";
import * as Layer from "effect/Layer";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createLibraryCommands } from "./library.ts";
import { checkoutLockAction, createLibraryCheckoutWorkflow } from "./libraryCheckout.ts";

const environmentId = EnvironmentId.make("destination");
const projectId = ProjectId.make("destination-project");
const pin = (patch: Partial<LibraryCheckoutPin>): LibraryCheckoutPin => ({
  applies: "repository",
  status: "missing",
  selection: [],
  lockGeneration: 0,
  lockDigest: null,
  locked: [],
  environmentGeneration: 0,
  ...patch,
});

describe("checkoutLockAction", () => {
  it.each([
    [pin({ applies: "environment", status: "absent" }), null],
    [pin({ applies: "none", status: "absent" }), null],
    [pin({ status: "missing" }), "generate"],
    [pin({ status: "stale", lockGeneration: 2 }), "regenerate"],
    [pin({ status: "invalid", lockGeneration: 2 }), "regenerate"],
    // An unreadable lock is repaired or removed by hand; the writer refuses it.
    [pin({ status: "invalid", lockGeneration: null }), null],
    [pin({ status: "valid", lockGeneration: 2 }), null],
    [pin({ status: "unavailable", lockGeneration: 2 }), null],
    [pin({ status: "conflict", lockGeneration: 2 }), null],
    [pin({ status: "declaration-invalid" }), null],
  ] as const)("%o offers %s", (input, expected) => {
    expect(checkoutLockAction(input)).toBe(expected);
  });
});

describe("Library checkout workflow", () => {
  it("writes at the inspected generation and shows the newer lock after a conflict", async () => {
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
            run: async (_, request) => {
              expect(request).toEqual({ environmentId, input: { projectId } });
              return AsyncResult.success(onDisk);
            },
          },
          writeCheckoutLock: {
            ...commands.writeCheckoutLock,
            run: async (_, request) => {
              writes.push(request);
              if (request.input.expectedGeneration !== onDisk.lockGeneration) {
                return AsyncResult.failure(
                  Cause.fail(
                    new LibraryOperationError({
                      reason: "lock-changed",
                      actualGeneration: onDisk.lockGeneration ?? 0,
                    }),
                  ),
                );
              }
              onDisk = pin({ status: "valid", lockGeneration: onDisk.lockGeneration + 1 });
              return AsyncResult.success(onDisk);
            },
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
      await workflow.writeLock();
      expect(writes).toEqual([
        { environmentId, input: { projectId, expectedGeneration: 1 } },
        { environmentId, input: { projectId, expectedGeneration: 2 } },
      ]);
      expect(workflow.getSnapshot()).toMatchObject({
        error: null,
        pin: { status: "valid", lockGeneration: 3 },
      });
      // A valid lock offers nothing to write.
      await workflow.writeLock();
      expect(writes).toHaveLength(2);
    } finally {
      registry.dispose();
    }
  });
});
