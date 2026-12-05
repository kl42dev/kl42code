import { RegistryContext } from "@effect/atom-react";
import type { ThreadCheckpointSummary } from "@t3tools/client-runtime/state/thread-checkpoints";
import {
  CHECKPOINT_DIFF_TRUNCATED_MARKER,
  CheckpointRef,
  EnvironmentId,
  type ReviewDiffFileStat,
  type ReviewDiffPreviewSource,
  RunId,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

import { reviewEnvironment } from "../../state/review";
import { useReviewFileVisibility } from "./reviewFileVisibility";
import { buildReviewSectionItems } from "./reviewModel";
import { resolveSelectedReviewFileId } from "./reviewPaneSelection";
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
  patch?: ReviewDiffPreviewSource,
  viewed?: ReadonlyArray<string>,
) {
  vi.mocked(reviewEnvironment.diffFilePatch).mockReturnValue(
    Atom.make(patch ? AsyncResult.success(patch) : AsyncResult.initial()),
  );
  let result:
    | (ReturnType<typeof useReviewDiffData> & { viewedFileIds: ReadonlyArray<string> })
    | undefined;
  function Probe({ report }: { report: (value: NonNullable<typeof result>) => void }) {
    const data = useReviewDiffData({
      threadKey: null,
      environmentId: undefined,
      cwd: null,
      selectedSection: null,
      draftMessage: "",
      draftContext: undefined,
      repositoryFilter: null,
      ...input,
    });
    const { viewedFileIds } = useReviewFileVisibility({
      threadKey: null,
      sectionId: input.selectedSection?.id ?? null,
      files: data.allFiles,
      sectionFiles: data.sectionFiles,
      cachedExpandedFileIds: undefined,
      cachedViewedFileIds: viewed,
    });
    report({ ...data, viewedFileIds });
    return null;
  }
  const registry = AtomRegistry.make();
  try {
    renderToStaticMarkup(
      <RegistryContext value={registry}>
        <Probe report={(value) => (result = value)} />
      </RegistryContext>,
    );
    return result!;
  } finally {
    registry.dispose();
  }
}

function deferredFile(
  stat: ReviewDiffFileStat,
  patch?: { diff: string; truncated: boolean; diffHash?: string },
  viewed?: ReadonlyArray<string>,
) {
  const source = {
    id: "branch-range",
    kind: "branch-range",
    title: "Changes",
    baseRef: "main",
    headRef: "feature",
    diff: "",
    diffHash: "branch",
    truncated: true,
    files: [stat],
  } as const;
  const [selectedSection] = buildReviewSectionItems({
    checkpoints: [],
    gitSections: [source],
    turnDiffById: {},
    gitSectionStates: { "working-tree": null, "branch-range": null },
  });
  return renderDiff(
    { selectedSection: selectedSection!, environmentId: EnvironmentId.make("local"), cwd: "/repo" },
    patch ? { ...source, diffHash: "file", ...patch } : undefined,
    viewed,
  );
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

it("shows the size notice once after the last block of a truncated split file", () => {
  const path = "split-large.txt";
  const header =
    `diff --git a/${path} b/${path}\ndeleted file mode 120000\n--- a/${path}\n+++ /dev/null\n@@ -1 +0,0 @@\n-target\n` +
    `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,5250 @@\n`;
  const budget = 1_048_576;
  const lines = 4_744;
  const line = `+${"x".repeat(Math.floor((budget - header.length) / lines) - 2)}\n`;
  const prefix = header + line.repeat(lines - 1);
  const patch = prefix + "+" + "x".repeat(budget - prefix.length - 1);
  expect(new TextEncoder().encode(patch)).toHaveLength(budget);

  const diff = deferredFile(
    { path, previousPath: null, additions: 5_250, deletions: 1 },
    { diff: patch, truncated: true },
  );
  expect(diff.allFiles).toMatchObject([{ deletions: 1 }, { additions: lines }]);
  expect(diff.headerDiffSummary).toEqual({ additions: "+5,250", deletions: "-1" });
  const notice = "File preview exceeds the size limit. Counts include all changes.";
  expect(diff.allFiles.map((file) => file.notice)).toEqual([undefined, notice]);
  expect(
    diff.nativeReviewDiffData.rows.filter((row) => row.kind === "notice").map((row) => row.text),
  ).toContain(notice);
});

it("keeps a pending file's selection and viewed marker when a split patch arrives", () => {
  const stat = { path: "asset.png", previousPath: null, additions: 0, deletions: 0, binary: true };
  const pending = deferredFile(stat);
  const pendingId = pending.allFiles[0]!.id;
  const reply = { diff: splitBinaryPatch, truncated: false };
  const loaded = deferredFile(stat, reply, [pendingId]);
  const ids = loaded.nativeReviewDiffData.files.map((file) => file.id);
  expect(ids[0]).toBe(pendingId);
  expect(new Set(ids).size).toBe(2);
  expect(
    resolveSelectedReviewFileId({
      selection: { sectionId: "git:branch-range", fileId: pendingId },
      sectionId: "git:branch-range",
      availableFileIds: ids,
    }),
  ).toBe(pendingId);
  expect(loaded.viewedFileIds).toEqual([pendingId]);
  const refreshed = deferredFile(stat, {
    diff: splitBinaryPatch.replace("-old-target", "-other-target"),
    truncated: false,
    diffHash: "new-file",
  });
  expect(refreshed.nativeReviewDiffData.files.map((file) => file.id)).toEqual(ids);
});

it("keeps three split file IDs distinct across UTF-8 C-string conversion", () => {
  const stat = { path: "asset.png", previousPath: null, additions: 0, deletions: 0, binary: true };
  const third =
    "diff --git a/asset.png b/asset.png\nnew file mode 100644\n--- /dev/null\n+++ b/asset.png\n@@ -0,0 +1,2 @@\n+new0\n+new1\n";
  const loaded = deferredFile(stat, { diff: splitBinaryPatch + third, truncated: false });
  const ids = loaded.nativeReviewDiffData.files.map((file) => file.id);
  const roundTrip = ids.map((id) => {
    const bytes = new TextEncoder().encode(id);
    const terminator = bytes.indexOf(0);
    return new TextDecoder().decode(terminator === -1 ? bytes : bytes.subarray(0, terminator));
  });

  expect(ids[0]).toBe(stat.path);
  expect(roundTrip).toEqual(ids);
  expect(new Set(roundTrip).size).toBe(3);
});

it("does not search loaded checkpoint files on visible-file events", () => {
  const patch = Array.from({ length: 300 }, (_, index) => {
    const path = `file-${index}.txt`;
    return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`;
  }).join("");
  const data = renderDiff({ selectedSection: turnSection({ files: [] }, patch) });
  let reads = 0;
  const ids = data.allFiles.map((file) => {
    const id = file.id;
    Object.defineProperty(file, "id", {
      get() {
        reads++;
        return id;
      },
    });
    return id;
  });
  expect(ids).toHaveLength(300);
  for (const id of ids) data.loadVisibleFile(id);
  expect(reads).toBe(0);
});
