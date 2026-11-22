import {
  ThreadContextFilesListError,
  type ThreadContextFilesListResult,
  type ThreadId,
} from "@t3tools/contracts";
import {
  resolveContextFiles,
  UNKNOWN_CONTEXT_FILES_DECLARATION,
} from "@t3tools/provider-core/server/contextFiles";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";

export class ThreadContextFiles extends Context.Service<
  ThreadContextFiles,
  {
    readonly list: (
      threadId: ThreadId,
      options?: { readonly includeHostEntries: boolean },
    ) => Effect.Effect<ThreadContextFilesListResult, ThreadContextFilesListError>;
  }
>()("t3/orchestration-v2/ThreadContextFiles") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const providerInstances = yield* ProviderInstanceRegistry;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;

  const isExistingDirectory = (dir: string) =>
    fileSystem.stat(dir).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );

  const list = Effect.fn("ThreadContextFiles.list")(function* (
    threadId: ThreadId,
    { includeHostEntries = false }: { readonly includeHostEntries?: boolean } = {},
  ) {
    const thread = yield* projections
      .getThread(threadId)
      .pipe(Effect.mapError(() => new ThreadContextFilesListError({ threadId, reason: "thread" })));
    if (thread.deletedAt !== null) {
      return yield* new ThreadContextFilesListError({ threadId, reason: "thread" });
    }

    const instance = yield* providerInstances.getInstance(thread.modelSelection.instanceId);
    if (instance === undefined) {
      return yield* new ThreadContextFilesListError({ threadId, reason: "provider" });
    }

    const project = yield* projects
      .get(thread.projectId)
      .pipe(
        Effect.mapError(() => new ThreadContextFilesListError({ threadId, reason: "workspace" })),
      );
    const projectRoot = Option.getOrUndefined(project)?.workspaceRoot ?? null;

    let cwd: string | null = null;
    if (thread.worktreePath !== null && (yield* isExistingDirectory(thread.worktreePath))) {
      cwd = thread.worktreePath;
    } else if (projectRoot !== null && (yield* isExistingDirectory(projectRoot))) {
      cwd = projectRoot;
    }

    if (cwd === null) {
      return yield* new ThreadContextFilesListError({ threadId, reason: "workspace" });
    }

    const resolved = yield* resolveContextFiles({
      cwd,
      projectRoot,
      homeDirectory,
      platform,
      declaration: instance.contextFiles ?? UNKNOWN_CONTEXT_FILES_DECLARATION,
      userConfigDir: instance.contextFilesConfig?.userConfigDir,
      includeHostEntries,
    }).pipe(Effect.provideService(Path.Path, path));

    return {
      driver: instance.driverKind,
      cwd,
      ...resolved,
    };
  });

  return ThreadContextFiles.of({ list });
});

export const layer = Layer.effect(ThreadContextFiles, make);
