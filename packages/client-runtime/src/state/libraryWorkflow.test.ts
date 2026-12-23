import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { LibraryOperationError } from "@t3tools/contracts/libraryRpc";
import type {
  LibraryBlockedMcpComponent,
  LibraryComponentId,
  LibraryPackageId,
  LibraryProjectSelection,
  LibraryRevisionId,
  LibraryRevisionSummary,
  LibrarySelectionEntry,
} from "@t3tools/contracts/library";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createLibraryCommands } from "./library.ts";
import {
  createLibraryWorkflow,
  mcpDefinitionKindForComponent,
  supportsLibraryManagement,
  createLibraryTransferWorkflow,
} from "./libraryWorkflow.ts";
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

function harness(
  registry: AtomRegistry.AtomRegistry,
  blockedMcp?: readonly LibraryBlockedMcpComponent[],
) {
  const commands = createLibraryCommands(
    Atom.runtime(Layer.empty as Layer.Layer<EnvironmentRegistry>),
  );
  const calls: Array<{ method: string; environmentId: EnvironmentId; input: unknown }> = [];
  let available = true;
  let selected = initial;
  function fake<W extends { environmentId: EnvironmentId; input: unknown }, A, E, Extra>(
    command: AtomCommand<W, A, E> & Extra,
    result: (input: W["input"]) => AtomCommandResult<A, E>,
  ): AtomCommand<W, A, E> & Extra {
    return {
      ...command,
      run: (_, input) =>
        Effect.suspend(() => {
          calls.push({ method: command.label, ...input });
          const outcome = result(input.input);
          return outcome._tag === "Success"
            ? Effect.succeed(outcome.value)
            : Effect.failCause(outcome.cause);
        }),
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
      getSelection: fake(commands.getSelection, () => AsyncResult.success(selected)),
      inspect: fake(commands.inspect, ({ sourcePath }) =>
        sourcePath === "/missing"
          ? AsyncResult.failure(Cause.fail(new LibraryOperationError({ reason: "source-invalid" })))
          : AsyncResult.success({
              summary,
              components: [],
              files: [],
              excluded: [],
              alreadyImported: false,
              sameVersionRevisions: [],
            }),
      ),
      import: fake(commands.import, () =>
        AsyncResult.success({ summary, components: [], repairedFileCount: 0 }),
      ),
      previewSelection: fake(commands.previewSelection, () =>
        AsyncResult.success({
          projectId,
          baseGeneration: selected.generation,
          locked: [],
          changes: [],
          conflicts: [],
          ...(blockedMcp === undefined ? {} : { blockedMcp }),
        }),
      ),
      commitSelection: fake(commands.commitSelection, ({ entries, expectedGeneration }) => {
        if (expectedGeneration !== selected.generation) {
          return AsyncResult.failure(
            Cause.fail(
              new LibraryOperationError({
                reason: "selection-stale",
                actualGeneration: selected.generation,
              }),
            ),
          );
        }
        selected = { ...selected, entries, generation: expectedGeneration + 1 };
        return AsyncResult.success(selected);
      }),
    },
  });
  return {
    workflow,
    calls,
    unavailable: () => {
      available = false;
    },
    changeSelectionElsewhere: (entries: ReadonlyArray<LibrarySelectionEntry>) => {
      selected = { ...selected, entries, generation: selected.generation + 1 };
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
      const { workflow, calls, changeSelectionElsewhere } = harness(registry);
      await workflow.refresh();
      await workflow.preview();
      workflow.add({ packageId: summary.packageId, revisionId: summary.revisionId });
      await workflow.commit();
      expect(calls.some((call) => call.method === "library:commitSelection")).toBe(false);
      await workflow.preview();
      const otherEntry = {
        packageId: summary.packageId,
        revisionId: `sha256:${"b".repeat(64)}` as LibraryRevisionId,
      };
      changeSelectionElsewhere([otherEntry]);
      await workflow.commit();
      expect(workflow.getSnapshot()).toMatchObject({
        error: "selection-stale",
        review: null,
        selection: initial,
      });
      await workflow.preview();
      await workflow.commit();
      workflow.revert();
      expect(workflow.getSnapshot().entries).toEqual([otherEntry]);
    } finally {
      registry.dispose();
    }
  });
  it("leaves a blocked MCP selection in review without sending a commit", async () => {
    const registry = AtomRegistry.make();
    try {
      const blocked = {
        packageId: summary.packageId,
        revisionId: summary.revisionId,
        componentId: "review" as LibraryComponentId,
        reason: "broker-required" as const,
      };
      const { workflow, calls } = harness(registry, [blocked]);
      await workflow.refresh();
      await workflow.preview();
      await workflow.commit();
      expect(workflow.getSnapshot().review?.preview.blockedMcp).toEqual([blocked]);
      expect(calls.some(({ method }) => method === "library:commitSelection")).toBe(false);
    } finally {
      registry.dispose();
    }
  });
  it("retains a valid review when inspecting another directory fails", async () => {
    const registry = AtomRegistry.make();
    try {
      const { workflow } = harness(registry);
      await workflow.refresh();
      workflow.add({ packageId: summary.packageId, revisionId: summary.revisionId });
      await workflow.preview();
      const review = workflow.getSnapshot().review;
      expect(review).not.toBeNull();
      await workflow.inspect("/missing");
      expect(workflow.getSnapshot()).toMatchObject({ error: "source-invalid", review });
      await workflow.commit();
      expect(workflow.getSnapshot().selection?.generation).toBe(8);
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

  it("disables commit when preview reports blockedMcp and surfaces blockedMcp on conflict errors", async () => {
    const registry = AtomRegistry.make();
    try {
      const commands = createLibraryCommands(
        Atom.runtime(Layer.empty as Layer.Layer<EnvironmentRegistry>),
      );
      const blocked = [
        {
          packageId: summary.packageId,
          revisionId: summary.revisionId,
          componentId: "remote" as LibraryComponentId,
          reason: "broker-required" as const,
        },
      ];
      let commitCalls = 0;
      let previewBlocked = true;
      const workflow = createLibraryWorkflow({
        registry,
        environmentId,
        projectId,
        available: () => true,
        commands: {
          ...commands,
          list: {
            ...commands.list,
            run: () => Effect.succeed([{ packageId: summary.packageId, revisions: [summary] }]),
          },
          getSelection: {
            ...commands.getSelection,
            run: () => Effect.succeed(initial),
          },
          previewSelection: {
            ...commands.previewSelection,
            run: () =>
              Effect.sync(() => ({
                projectId,
                baseGeneration: initial.generation,
                locked: [],
                changes: [],
                conflicts: [],
                ...(previewBlocked ? { blockedMcp: blocked } : {}),
              })),
          },
          commitSelection: {
            ...commands.commitSelection,
            run: () =>
              Effect.suspend(() => {
                commitCalls += 1;
                return Effect.fail(
                  new LibraryOperationError({ reason: "conflict", blockedMcp: blocked }),
                );
              }),
          },
        },
      });
      await workflow.refresh();
      workflow.add({ packageId: summary.packageId, revisionId: summary.revisionId });
      await workflow.preview();
      expect(workflow.getSnapshot().review?.preview.blockedMcp).toEqual(blocked);
      // Commit is refused client-side while blockedMcp is present in the reviewed preview.
      await workflow.commit();
      expect(commitCalls).toBe(0);

      // If a server conflict returns blockedMcp during commit, workflow surfaces it and clears review.
      previewBlocked = false;
      await workflow.preview();
      await workflow.commit();
      expect(commitCalls).toBe(1);
      expect(workflow.getSnapshot()).toMatchObject({
        error: "conflict",
        blockedMcp: blocked,
        review: null,
      });
      workflow.clear();
      expect(workflow.getSnapshot().blockedMcp).toEqual([]);
    } finally {
      registry.dispose();
    }
  });
});

it("requires a reviewed destination before sending, discards cancellations and invalidates failed reviews", async () => {
  const registry = AtomRegistry.make();
  const commands = createLibraryCommands(
    Atom.runtime(Layer.empty as Layer.Layer<EnvironmentRegistry>),
  );
  const calls: string[] = [];
  const input = {
    packageId: summary.packageId,
    revisionId: summary.revisionId,
    destinationEnvironmentId: EnvironmentId.make("linked-destination"),
  };
  let fail = false;
  const workflow = createLibraryTransferWorkflow({
    registry,
    commands: {
      ...commands,
      previewTransfer: {
        ...commands.previewTransfer,
        run: () =>
          Effect.sync(() => {
            calls.push("preview");
            return {
              source: {
                summary,
                components: [],
                files: [],
                excluded: [],
                alreadyImported: true,
                sameVersionRevisions: [],
              },
              destination: { ...input, revisions: [], alreadyImported: false },
            };
          }),
      },
      transfer: {
        ...commands.transfer,
        run: (_, request) =>
          Effect.suspend(() => {
            expect(request.environmentId).toBe(environmentId);
            expect(request.input).toEqual({ ...input, confirmed: true });
            calls.push("send");
            return fail
              ? Effect.fail(new LibraryOperationError({ reason: "transfer-denied" }))
              : Effect.succeed({ summary, components: [], repairedFileCount: 0 });
          }),
      },
    },
    environmentId,
    available: () => true,
  });
  try {
    await workflow.confirm();
    expect(calls).toEqual([]);
    await workflow.preview(input);
    expect(calls).toEqual(["preview"]);
    workflow.cancel();
    await workflow.confirm();
    expect(calls).toEqual(["preview"]);
    await workflow.preview(input);
    fail = true;
    await workflow.confirm();
    expect(workflow.getSnapshot()).toMatchObject({ review: null, error: true, result: null });
    await workflow.confirm();
    expect(calls).toEqual(["preview", "preview", "send"]);
    fail = false;
    await workflow.preview(input);
    await workflow.confirm();
    expect(workflow.getSnapshot()).toMatchObject({
      review: null,
      error: false,
      result: { summary },
    });
  } finally {
    registry.dispose();
  }
});

it("resolves verified MCP definition kinds from revision metadata and omits them for older servers", () => {
  const withMetadata = {
    mcpDefinitions: [
      { componentId: "tracker" as LibraryComponentId, kind: "legacy-stdio" as const },
      { componentId: "remote" as LibraryComponentId, kind: "broker-http" as const },
      { componentId: "cli" as LibraryComponentId, kind: "broker-stdio" as const },
      { componentId: "broken" as LibraryComponentId, kind: "invalid" as const },
    ],
  };
  expect(mcpDefinitionKindForComponent(withMetadata, "tracker" as LibraryComponentId)).toBe(
    "legacy-stdio",
  );
  expect(mcpDefinitionKindForComponent(withMetadata, "remote" as LibraryComponentId)).toBe(
    "broker-http",
  );
  expect(mcpDefinitionKindForComponent(withMetadata, "cli" as LibraryComponentId)).toBe(
    "broker-stdio",
  );
  expect(mcpDefinitionKindForComponent(withMetadata, "broken" as LibraryComponentId)).toBe(
    "invalid",
  );
  expect(mcpDefinitionKindForComponent(withMetadata, "review" as LibraryComponentId)).toBeNull();
  expect(mcpDefinitionKindForComponent({}, "tracker" as LibraryComponentId)).toBeNull();
  expect(mcpDefinitionKindForComponent(null, "tracker" as LibraryComponentId)).toBeNull();
});
