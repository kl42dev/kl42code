import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { LibraryOperationError } from "@t3tools/contracts/libraryRpc";
import type {
  LibraryComponentId,
  LibraryPackageId,
  LibraryProjectSelection,
  LibraryRevisionId,
  LibraryRevisionSummary,
} from "@t3tools/contracts/library";
import * as Cause from "effect/Cause";
import * as Layer from "effect/Layer";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createLibraryCommands } from "./library.ts";
import { createLibraryWorkflow, supportsLibraryManagement } from "./libraryWorkflow.ts";
import type { AtomCommand, AtomCommandResult } from "./runtime.ts";

const environmentId = EnvironmentId.make("destination");
const projectId = ProjectId.make("destination-project");
const summary: LibraryRevisionSummary = {
  packageId: "acme.review" as LibraryPackageId,
  revisionId: `sha256:${"a".repeat(64)}` as LibraryRevisionId,
  name: "Review",
  version: "1.0",
  componentCount: 1,
  fileCount: 1,
  totalBytes: 12,
  importedAt: null,
};
const initial: LibraryProjectSelection = {
  schemaVersion: 1,
  projectId,
  generation: 7,
  entries: [],
  locked: [],
  updatedAt: null,
};

function harness(registry: AtomRegistry.AtomRegistry) {
  const commands = createLibraryCommands(
    Atom.runtime(Layer.empty as Layer.Layer<EnvironmentRegistry>),
  );
  const calls: Array<{ method: string; environmentId: EnvironmentId; input: unknown }> = [];
  let available = true;
  let stale = false;
  function fake<W extends { environmentId: EnvironmentId; input: unknown }, A, E, Extra>(
    command: AtomCommand<W, A, E> & Extra,
    result: (input: W["input"]) => AtomCommandResult<A, E>,
  ): AtomCommand<W, A, E> & Extra {
    return {
      ...command,
      run: async (_, input) => {
        calls.push({ method: command.label, ...input });
        return result(input.input);
      },
    };
  }
  const workflow = createLibraryWorkflow({
    registry,
    environmentId,
    projectId,
    available: () => available,
    commands: {
      ...commands,
      list: fake(commands.list, () =>
        AsyncResult.success([{ packageId: summary.packageId, revisions: [summary] }]),
      ),
      getSelection: fake(commands.getSelection, () => AsyncResult.success(initial)),
      inspect: fake(commands.inspect, () =>
        AsyncResult.success({
          summary,
          components: [],
          files: [],
          excluded: [],
          alreadyImported: false,
          sameVersionRevisions: [],
        }),
      ),
      import: fake(commands.import, () => AsyncResult.success({ summary, components: [] })),
      previewSelection: fake(commands.previewSelection, () =>
        AsyncResult.success({
          projectId,
          baseGeneration: 7,
          locked: [],
          changes: [],
          conflicts: [],
        }),
      ),
      commitSelection: fake(commands.commitSelection, (input) =>
        stale
          ? AsyncResult.failure(
              Cause.fail(
                new LibraryOperationError({ reason: "selection-stale", actualGeneration: 8 }),
              ),
            )
          : AsyncResult.success({ ...initial, entries: input.entries, generation: 8 }),
      ),
    },
  });
  return {
    workflow,
    calls,
    unavailable: () => {
      available = false;
    },
    stale: () => {
      stale = true;
    },
  };
}

describe("Library workflow", () => {
  it("routes explicit inspection and confirmation to the destination, never imports from selection preview", async () => {
    const registry = AtomRegistry.make();
    try {
      const { workflow, calls } = harness(registry);
      await workflow.refresh();
      await workflow.inspect("/synthetic/source");
      workflow.add({
        packageId: summary.packageId,
        revisionId: summary.revisionId,
        componentIds: ["review" as LibraryComponentId],
      });
      await workflow.preview();
      expect(calls.some((call) => call.method === "library:import")).toBe(false);
      await workflow.confirmImport();
      expect(calls.find((call) => call.method === "library:import")).toEqual({
        method: "library:import",
        environmentId,
        input: { sourcePath: "/synthetic/source", expectedRevisionId: summary.revisionId },
      });
      await workflow.commit();
      expect(calls.find((call) => call.method === "library:commitSelection")).toMatchObject({
        environmentId,
        input: {
          projectId,
          expectedGeneration: 7,
          entries: [{ packageId: summary.packageId, revisionId: summary.revisionId }],
        },
      });
      expect(calls.every((call) => call.environmentId === environmentId)).toBe(true);
      expect(workflow.getSnapshot().selection?.generation).toBe(8);
      workflow.revert();
      expect(workflow.getSnapshot().entries).toEqual([]);
    } finally {
      registry.dispose();
    }
  });
  it("invalidates previews after edits or stale selection rejection", async () => {
    const registry = AtomRegistry.make();
    try {
      const { workflow, calls, stale } = harness(registry);
      await workflow.refresh();
      await workflow.preview();
      workflow.add({ packageId: summary.packageId, revisionId: summary.revisionId });
      await workflow.commit();
      expect(calls.some((call) => call.method === "library:commitSelection")).toBe(false);
      await workflow.preview();
      stale();
      await workflow.commit();
      expect(workflow.getSnapshot()).toMatchObject({
        error: "selection-stale",
        review: null,
        selection: initial,
      });
    } finally {
      registry.dispose();
    }
  });
  it("makes no calls for older, unadvertised or disconnected destinations", async () => {
    expect(supportsLibraryManagement(undefined)).toBe(false);
    expect(supportsLibraryManagement({})).toBe(false);
    expect(supportsLibraryManagement({ libraryManagement: 1 })).toBe(true);
    const registry = AtomRegistry.make();
    try {
      const { workflow, calls, unavailable } = harness(registry);
      unavailable();
      await workflow.refresh();
      await workflow.inspect("/synthetic/source");
      await workflow.confirmImport();
      await workflow.preview();
      await workflow.commit();
      expect(calls).toEqual([]);
    } finally {
      registry.dispose();
    }
  });
});
