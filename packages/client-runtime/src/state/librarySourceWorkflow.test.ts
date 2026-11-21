import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts";
import type {
  LibraryGithubSource,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import { LibraryOperationError, type LibraryImportView } from "@t3tools/contracts/libraryRpc";
import type { LibrarySourceInspectionView } from "@t3tools/contracts/librarySource";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createLibraryCommands } from "./library.ts";
import { createLibrarySourceWorkflow } from "./librarySourceWorkflow.ts";

const environmentId = EnvironmentId.make("destination");
const source: LibraryGithubSource = {
  kind: "github",
  owner: "fixture-org",
  repo: "plugins",
  ref: "main",
  commit: "1".repeat(40),
  path: "pstack",
  layout: "package",
};
const summary = {
  packageId: "pstack" as LibraryPackageId,
  revisionId: `sha256:${"a".repeat(64)}` as LibraryRevisionId,
  name: null,
  version: null,
  componentCount: 0,
  fileCount: 0,
  totalBytes: 0,
  importedAt: null,
};
const review: LibrarySourceInspectionView = {
  summary,
  components: [],
  files: [],
  excluded: [],
  alreadyImported: false,
  sameVersionRevisions: [],
  source,
  manifest: "generated",
  notices: [],
  compatibility: [],
};

function harness(importResult: () => Effect.Effect<LibraryImportView, LibraryOperationError>) {
  const registry = AtomRegistry.make();
  const commands = createLibraryCommands(
    Atom.runtime(Layer.empty as Layer.Layer<EnvironmentRegistry>),
  );
  const calls: Array<{ method: string; input: unknown }> = [];
  const imported: Array<LibraryImportView> = [];
  const workflow = createLibrarySourceWorkflow({
    registry,
    environmentId,
    available: () => true,
    onImported: (view) => imported.push(view),
    commands: {
      inspectSource: {
        ...commands.inspectSource,
        run: (_, request) =>
          Effect.suspend(() => {
            calls.push({ method: "inspect", input: request.input });
            return Effect.succeed(review);
          }),
      },
      importSource: {
        ...commands.importSource,
        run: (_, request) =>
          Effect.suspend(() => {
            calls.push({ method: "import", input: request.input });
            return importResult();
          }),
      },
    },
  });
  return { registry, workflow, calls, imported };
}

describe("Library source workflow", () => {
  it("imports only the inspected commit and revision, and drops a preview the server calls stale", async () => {
    const ok = harness(() => Effect.succeed({ summary, components: [], repairedFileCount: 0 }));
    try {
      await ok.workflow.confirm();
      expect(ok.calls).toEqual([]);
      await ok.workflow.inspect(
        "https://github.com/fixture-org/plugins/tree/main/pstack",
        "package",
      );
      await ok.workflow.confirm();
      expect(ok.calls.at(-1)).toEqual({
        method: "import",
        input: { source, expectedRevisionId: summary.revisionId, confirmed: true },
      });
      expect(ok.imported).toHaveLength(1);
      expect(ok.workflow.getSnapshot().review).toBeNull();
    } finally {
      ok.registry.dispose();
    }

    const stale = harness(() =>
      Effect.fail(new LibraryOperationError({ reason: "source-changed" })),
    );
    try {
      await stale.workflow.inspect(
        "https://github.com/fixture-org/plugins/tree/main/pstack",
        "package",
      );
      await stale.workflow.confirm();
      expect(stale.workflow.getSnapshot()).toMatchObject({ error: "source-changed", review: null });
      expect(stale.imported).toEqual([]);
    } finally {
      stale.registry.dispose();
    }
  });
});
