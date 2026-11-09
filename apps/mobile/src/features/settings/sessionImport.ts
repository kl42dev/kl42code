import type { AgentSessionProjectCandidate, ProjectId } from "@t3tools/contracts";

export async function importSessionCandidate(
  candidate: AgentSessionProjectCandidate,
  operations: {
    readonly findProject: (path: string) => ProjectId | undefined;
    readonly createProject: (candidate: AgentSessionProjectCandidate) => Promise<ProjectId>;
    readonly importThreads: (
      projectId: ProjectId,
      expectedWorkspaceRoot: string,
    ) => Promise<{
      readonly importedCount: number;
      readonly skippedCount: number;
    }>;
  },
) {
  const projectId =
    candidate.projectId ??
    operations.findProject(candidate.path) ??
    (await operations.createProject(candidate));
  return operations.importThreads(projectId, candidate.path);
}
