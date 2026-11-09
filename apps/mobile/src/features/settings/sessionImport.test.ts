import { describe, expect, it, vi } from "vite-plus/test";
import { ProjectId, type AgentSessionProjectCandidate } from "@t3tools/contracts";
import { importSessionCandidate } from "./sessionImport";

describe("native session import", () => {
  it("reimports existing scanner matches and preserves the root guard", async () => {
    const candidate: AgentSessionProjectCandidate = {
      path: "/work/project",
      title: "project",
      sources: ["omp", "pi", "codex", "claudeAgent"],
      threadCount: 4,
      lastActiveAt: null,
      alreadyImported: true,
      projectId: ProjectId.make("existing"),
    };
    const operations = {
      findProject: () => ProjectId.make("stale-client"),
      createProject: vi.fn(async () => ProjectId.make("new")),
      importThreads: vi.fn(async () => ({ importedCount: 0, skippedCount: 0 })),
    };
    await importSessionCandidate(candidate, operations);
    await importSessionCandidate(candidate, operations);
    expect(operations.createProject).not.toHaveBeenCalled();
    expect(operations.importThreads).toHaveBeenCalledWith(candidate.projectId, candidate.path);
    expect(operations.importThreads).toHaveBeenCalledTimes(2);
    const { projectId: _, ...fresh } = candidate;
    await importSessionCandidate(fresh, operations);
    expect(operations.importThreads).toHaveBeenLastCalledWith(
      ProjectId.make("stale-client"),
      candidate.path,
    );
    await importSessionCandidate(fresh, { ...operations, findProject: () => undefined });
    expect(operations.createProject).toHaveBeenCalledOnce();
    expect(operations.importThreads).toHaveBeenLastCalledWith(
      ProjectId.make("new"),
      candidate.path,
    );
  });
});
