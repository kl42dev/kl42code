import { RegistryContext } from "@effect/atom-react";
import type { ThreadCheckpointSummary } from "@t3tools/client-runtime/state/thread-checkpoints";
import { CHECKPOINT_DIFF_TRUNCATED_MARKER, CheckpointRef, RunId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

import { buildReviewSectionItems } from "./reviewModel";
import { useReviewDiffData } from "./useReviewDiffData";

vi.mock("../../state/review", () => ({ reviewEnvironment: { diffFilePatch: vi.fn() } }));
vi.mock("../pull-requests/usePullRequestFileFilter", () => ({
  useHideTestFilesPreference: () => ({ hideTestFiles: false }),
}));

const splitBinaryPatch =
  "diff --git a/asset.png b/asset.png\ndeleted file mode 120000\n--- a/asset.png\n+++ /dev/null\n@@ -1 +0,0 @@\n-old-target\n" +
  "diff --git a/asset.png b/asset.png\nnew file mode 100644\nBinary files /dev/null and b/asset.png differ\n";

function renderDiff(
  input: Partial<Parameters<typeof useReviewDiffData>[0]>,
): ReturnType<typeof useReviewDiffData> {
  let result: ReturnType<typeof useReviewDiffData> | undefined;
  function Probe() {
    result = useReviewDiffData({
      threadKey: null,
      environmentId: undefined,
      cwd: null,
      selectedSection: null,
      draftMessage: "",
      draftContext: undefined,
      repositoryFilter: null,
      ...input,
    });
    return null;
  }
  const registry = AtomRegistry.make();
  try {
    renderToStaticMarkup(
      <RegistryContext value={registry}>
        <Probe />
      </RegistryContext>,
    );
    return result!;
  } finally {
    registry.dispose();
  }
}

function turnSection(
  checkpoint: Pick<ThreadCheckpointSummary, "files" | "filesTotal">,
  diff: string,
) {
  return buildReviewSectionItems({
    checkpoints: [
      {
        ...checkpoint,
        runId: RunId.make("run-1"),
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.make("ref-1"),
        status: "ready",
        assistantMessageId: null,
        completedAt: "2026-11-10T00:00:00.000Z",
      },
    ],
    gitSections: [],
    turnDiffById: { "turn:1": diff },
    gitSectionStates: { "working-tree": null, "branch-range": null },
  })[0]!;
}

it("uses the checkpoint stat for the Turn header and keeps the text block's own count", () => {
  const section = turnSection(
    { files: [{ path: "asset.png", kind: "modified", additions: 0, deletions: 0, binary: true }] },
    splitBinaryPatch,
  );
  const diff = renderDiff({ selectedSection: section });
  expect(diff.allFiles).toMatchObject([{ deletions: 1 }, { binary: true }]);
  expect(diff.headerDiffSummary).toEqual({ additions: null, deletions: null });
});

it("retains a measured addition outside a bounded checkpoint patch", () => {
  const paths = Array.from({ length: 201 }, (_, index) => `after/${index}.dat`);
  const renames = paths
    .map(
      (path, index) =>
        `diff --git a/before/${index}.dat b/${path}\nsimilarity index 100%\nrename from before/${index}.dat\nrename to ${path}\n`,
    )
    .join("");
  const section = turnSection(
    {
      files: paths
        .slice(0, 200)
        .map((path) => ({ path, kind: "modified", additions: 0, deletions: 0, binary: true })),
      filesTotal: { count: 202, additions: 1, deletions: 0 },
    },
    renames + CHECKPOINT_DIFF_TRUNCATED_MARKER,
  );
  const diff = renderDiff({ selectedSection: section });
  expect(diff.allFiles).toHaveLength(201);
  expect(diff.headerDiffSummary).toEqual({ additions: "+1", deletions: "-0" });
});

it("uses patch evidence for a legacy checkpoint with an unflagged zero count", () => {
  const patch =
    "diff --git a/asset.png b/asset.png\nBinary files a/asset.png and b/asset.png differ\n";
  const section = turnSection(
    { files: [{ path: "asset.png", kind: "modified", additions: 0, deletions: 0 }] },
    patch,
  );
  expect(renderDiff({ selectedSection: section }).headerDiffSummary).toEqual({
    additions: null,
    deletions: null,
  });
});
