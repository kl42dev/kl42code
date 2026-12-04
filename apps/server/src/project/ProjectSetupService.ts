import { projectWorktreesDirectoryRelativePath } from "../projectWorktreesDirectory.ts";
import * as GitProcess from "../vcs/GitProcess.ts";
import { makeReadGitEntry, resolveMainCheckout } from "../vcs/mainCheckout.ts";
import { createPatch } from "diff";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import { projectSetupPrompt } from "./projectSetupPrompt.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import {
  ProjectSetupError,
  ProjectSetupAdvice,
  type ProjectSetupInventory,
  type ProjectSetupPreview,
  type ProjectSetupPreviewInput,
  type ProjectSetupInspectInput,
  type ProjectSetupApplyInput,
  type ProjectSetupApplyResult,
  type ProjectSetupAdviseInput,
  type ProjectScript,
} from "@t3tools/contracts";
import * as ProjectService from "./ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerConfig from "../config.ts";
import { makeServerInternalPathGuardForConfig } from "../auth/serverInternalPaths.ts";
import {
  readAllNativeFd,
  withCheckedDirectoryTail,
  writeAllNativeFd,
} from "../assets/CheckedDirectory.ts";
import { isSkillTreeNativeError, type SkillTreeNative } from "../skills/skillTreeNative.ts";
import { isWithinExactRoot, nativeRealPath } from "../workspace/resolvedPaths.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { generateProjectSetupScript } from "./projectSetupScript.ts";
import { appendSetupConfig, suggestSetupCommand } from "./projectSetupPlan.ts";

const fingerprint = (value: unknown) => JSON.stringify(value);
const stringify = (value: unknown) => JSON.stringify(value);
const COMMIT_WARNING =
  "Commit the generated setup script and t3.json to the branch used for new worktrees before setup can run there. Saving and activation do not commit files.";
const SCRIPT_PATH = "scripts/t3-worktree-setup.mjs";
const lockNames = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
];
const manifestNames = ["package.json", "pyproject.toml", "Cargo.toml", "go.mod"];
const envName = /^\.env(?:\.[a-zA-Z0-9_-]+)*$/;
const isSetupError = Schema.is(ProjectSetupError);
const decodeManifest = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeSetupMetadata = Schema.decodeUnknownOption(
  Schema.Struct({
    packageManager: Schema.optionalKey(Schema.String),
    engines: Schema.optionalKey(Schema.Struct({ node: Schema.optionalKey(Schema.String) })),
    workspaces: Schema.optionalKey(
      Schema.Union([
        Schema.Array(Schema.String),
        Schema.Struct({ packages: Schema.Array(Schema.String) }),
      ]),
    ),
  }),
);
const failure = (cause: unknown) =>
  isSetupError(cause)
    ? cause
    : new ProjectSetupError({
        reason: "io",
        message: "Setup inspection or saving failed. Inspect again before retrying.",
        cause,
      });

export class ProjectSetupService extends Context.Service<
  ProjectSetupService,
  {
    readonly inspect: (
      input: typeof ProjectSetupInspectInput.Type,
    ) => Effect.Effect<ProjectSetupInventory, ProjectSetupError>;
    readonly preview: (
      input: ProjectSetupPreviewInput,
    ) => Effect.Effect<ProjectSetupPreview, ProjectSetupError>;
    readonly apply: (
      input: typeof ProjectSetupApplyInput.Type,
    ) => Effect.Effect<typeof ProjectSetupApplyResult.Type, ProjectSetupError>;
    readonly advise: (
      input: typeof ProjectSetupAdviseInput.Type,
    ) => Effect.Effect<typeof ProjectSetupAdvice.Type, ProjectSetupError>;
  }
>()("t3/project/ProjectSetupService") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const gitProcess = yield* GitProcess.resolveOrMake;
  const readGitEntry = yield* makeReadGitEntry;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;
  const projects = yield* ProjectService.ProjectService;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const generators = yield* TextGeneration.TextGeneration;
  const serverConfigOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const internalPathGuard = Option.isSome(serverConfigOption)
    ? yield* makeServerInternalPathGuardForConfig(serverConfigOption.value)
    : undefined;
  const locks = yield* KeyedLock.make<string>();
  const previews = new Map<
    string,
    { input: ProjectSetupPreviewInput; preview: ProjectSetupPreview; root: string; expires: number }
  >();

  const read = Effect.fn("ProjectSetupService.read")(function* (root: string, relative: string) {
    const target = path.join(root, relative);
    if (!(yield* fs.exists(target))) return null;
    if ((yield* fs.realPath(target)) !== target)
      return yield* new ProjectSetupError({
        reason: "unsafe",
        message: `Refusing symlinked setup input: ${relative}.`,
      });
    const stat = yield* fs.stat(target);
    if (stat.type !== "File" || stat.size > 131072n)
      return yield* new ProjectSetupError({
        reason: "invalid",
        message: `Setup input must be a regular file smaller than 128 KiB: ${relative}.`,
      });
    return yield* fs.readFileString(target);
  });
  const inspectState = Effect.fn("ProjectSetupService.inspectState")(function* (
    projectId: typeof ProjectSetupInspectInput.Type.projectId,
  ) {
    const project = yield* projects.getById(projectId);
    if (Option.isNone(project))
      return yield* new ProjectSetupError({
        reason: "unavailable",
        message: "Project no longer exists.",
      });
    const root = yield* nativeRealPath(project.value.workspaceRoot);
    const settings = yield* settingsService.getSettings;
    const actionsBefore = resolveProjectScripts(settings, project.value);
    const names = yield* fs.readDirectory(root);
    if (names.length > 4096)
      return yield* new ProjectSetupError({
        reason: "invalid",
        message: "Project root has too many entries to inspect safely.",
      });
    const lockfiles = lockNames.filter((name) => names.includes(name));
    const manifests: Array<{ path: string; summary: string }> = [];
    const sources: Record<string, string | null> = {};
    let packageManager: string | undefined;
    for (const name of manifestNames.filter((name) => names.includes(name))) {
      if (name !== "package.json") {
        manifests.push({
          path: name,
          summary: "Manifest present. Automatic commands for this ecosystem require manual review.",
        });
        continue;
      }
      const raw = yield* read(root, name);
      sources[name] = raw;
      const manifest = yield* decodeManifest(raw ?? "{}");
      const safe = decodeSetupMetadata(manifest);
      if (Option.isNone(safe))
        return yield* new ProjectSetupError({
          reason: "invalid",
          message: "package.json has unsupported setup metadata.",
        });
      packageManager = safe.value.packageManager;
      manifests.push({ path: name, summary: stringify(safe.value) });
    }
    const envCandidates: Array<{ path: string }> = [];
    const envMetadata: unknown[] = [];
    const queue = [{ directory: "", depth: 0 }];
    const skipped = new Set([
      ".git",
      ".t3",
      "node_modules",
      "dist",
      "build",
      "target",
      ".next",
      ".cache",
      "coverage",
      ".venv",
      "venv",
      "vendor",
      "uploads",
    ]);
    let inspected = 0;
    while (queue.length) {
      const entry = queue.shift()!;
      const children =
        entry.directory === "" ? names : yield* fs.readDirectory(path.join(root, entry.directory));
      inspected += children.length;
      if (inspected > 10000)
        return yield* new ProjectSetupError({
          reason: "invalid",
          message:
            "Project tree exceeds the 10,000-entry inspection limit. Inspect a smaller project root.",
        });
      for (const name of children.sort()) {
        if (skipped.has(name)) continue;
        const relative = entry.directory ? `${entry.directory}/${name}` : name;
        const target = path.join(root, relative);
        const real = yield* fs.realPath(target).pipe(Effect.option);
        if (Option.isNone(real) || real.value !== target) continue;
        const stat = yield* fs.stat(target);
        if (stat.type === "Directory" && entry.depth < 4 && !name.startsWith("."))
          queue.push({ directory: relative, depth: entry.depth + 1 });
        if (stat.type !== "File" || !envName.test(name)) continue;
        envCandidates.push({ path: relative });
        envMetadata.push({ path: relative, size: String(stat.size), mtime: stat.mtime });
      }
    }
    sources[".gitignore"] = yield* read(root, ".gitignore");
    sources["t3.json"] = yield* read(root, "t3.json");
    sources[SCRIPT_PATH] = yield* read(root, SCRIPT_PATH);
    const warnings = [
      COMMIT_WARNING,
      "Root manifests and .env paths up to four directories deep are inspected. Build, cache, dependency and hidden directories are excluded. Review other project requirements manually.",
      "Saving does not execute setup. The command and package install hooks run only through the existing setup lifecycle.",
    ];
    const suggestedCommand = sources["package.json"]
      ? suggestSetupCommand(packageManager, lockfiles)
      : null;
    if (!suggestedCommand)
      warnings.push(
        "No unambiguous reproducible install command was detected. Choose a command explicitly.",
      );
    if (sources[SCRIPT_PATH] !== null)
      warnings.push(
        "The generated script path already exists. Saving will refuse to overwrite it.",
      );
    const actionsSource =
      settings.projectSettingsOverrides[projectId]?.defaultProjectScripts !== undefined
        ? "Project override"
        : settings.projectSettingsFolded
          ? "Environment defaults"
          : "Resolved project / environment Actions";
    const revision = fingerprint({
      root,
      sources,
      lockfiles,
      manifests,
      envMetadata,
      actionsBefore,
      overrides: settings.projectSettingsOverrides[projectId],
    });
    const inventory: ProjectSetupInventory = {
      projectId,
      inventoryRevision: yield* digest
        .digest(Digest.sha256, new TextEncoder().encode(revision))
        .pipe(Effect.map(Hex.encode)),
      root,
      manifests,
      lockfiles,
      envCandidates,
      suggestedCommand,
      warnings,
      actionsSource,
      actionsBefore,
      aiGenerators: generators.listProjectSetupProviders
        ? yield* generators.listProjectSetupProviders(projectId)
        : [],
    };
    return { inventory, sources, settings };
  });
  const inspect = Effect.fn("ProjectSetupService.inspect")(function* (
    input: typeof ProjectSetupInspectInput.Type,
  ) {
    return (yield* inspectState(input.projectId)).inventory;
  }, Effect.mapError(failure));
  const preview = Effect.fn("ProjectSetupService.preview")(function* (
    input: ProjectSetupPreviewInput,
  ) {
    const { inventory, sources } = yield* inspectState(input.projectId);
    if (inventory.inventoryRevision !== input.inventoryRevision)
      return yield* new ProjectSetupError({
        reason: "conflict",
        message: "Project inputs or Actions changed. Inspect again.",
      });
    if (sources[SCRIPT_PATH] !== null)
      return yield* new ProjectSetupError({
        reason: "conflict",
        message:
          "scripts/t3-worktree-setup.mjs already exists. Choose manual integration; it will not be overwritten.",
      });
    if (
      input.envFiles.some(
        (env) => !inventory.envCandidates.some((candidate) => candidate.path === env.path),
      ) ||
      new Set(input.envFiles.map((env) => env.path)).size !== input.envFiles.length
    )
      return yield* new ProjectSetupError({
        reason: "unsafe",
        message: "Select only unique inspected environment paths.",
      });
    const setup = inventory.actionsBefore.filter((action) => action.runOnWorktreeCreate);
    if (
      input.activation === "activateForProject" &&
      setup.length &&
      (setup.length !== 1 || input.replaceSetupActionId !== setup[0]?.id)
    )
      return yield* new ProjectSetupError({
        reason: "conflict",
        message: "Explicitly choose the existing setup action to replace before activating.",
      });
    const script: ProjectScript = {
      id: yield* random.uuidV4(),
      name: "Worktree setup",
      command: `node ${SCRIPT_PATH}`,
      icon: "configure",
      runOnWorktreeCreate: true,
      async: false,
    };
    const { id: _id, ...repositoryScript } = script;
    const after = yield* Effect.try({
      try: () =>
        appendSetupConfig(sources["t3.json"] ?? null, repositoryScript, input.worktreesDirectory),
      catch: failure,
    });
    let ignoreFile: ProjectSetupPreview["files"][number] | undefined;
    if (input.worktreesDirectory !== undefined) {
      const relative = projectWorktreesDirectoryRelativePath(input.worktreesDirectory, path);
      if (relative === null)
        return yield* new ProjectSetupError({
          reason: "invalid",
          message:
            'Invalid project worktree location. Use a folder inside the project, such as ".wt", without "~", "..", an absolute path or Git metadata.',
        });
      // Matches ChildProcessSpawner.string: streams stdout while draining stderr, with no exit-code check, byte cap, or 60s timeout.
      const git = (args: ReadonlyArray<string>) =>
        Stream.mkString(
          Stream.unwrap(
            gitProcess
              .spawn({
                operation: "ProjectSetupService.git",
                executionClass: "automatic",
                checkout: inventory.root,
                args,
                cwd: inventory.root,
                resolveExecutable: false,
              })
              .pipe(
                Effect.map((handle) =>
                  Stream.decodeText(Stream.drainFork(handle.stdout, handle.stderr)),
                ),
              ),
          ),
        ).pipe(Effect.orElseSucceed(() => ""));
      // Worktree creation reads the main checkout's t3.json, so only that one may set it.
      const [commonDir, topLevel] = (yield* git([
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
        "--show-toplevel",
      ]))
        .trim()
        .split(/\r?\n/);
      const found =
        commonDir === undefined || topLevel === undefined
          ? null
          : yield* resolveMainCheckout({
              path,
              commonDir: yield* fs.realPath(commonDir).pipe(Effect.orElseSucceed(() => commonDir)),
              config: yield* fs
                .readFileString(path.join(commonDir, "config"))
                .pipe(Effect.orElseSucceed(() => "")),
              checkout: topLevel,
              readGitEntry,
            });
      const mainCheckout =
        found === null ? null : yield* fs.realPath(found).pipe(Effect.orElseSucceed(() => null));
      if (mainCheckout !== inventory.root)
        return yield* new ProjectSetupError({
          reason: "invalid",
          message:
            mainCheckout === null
              ? "A project worktree location needs a Git repository with a main checkout."
              : `Only the repository's main checkout can set a project worktree location. Add "worktreesDirectory" to ${path.join(mainCheckout, "t3.json")} instead.`,
        });
      const ignoreRule = `${relative.split(path.sep).join("/")}/`;
      // Another machine shares only the repository's own ignore files, not info/exclude or the
      // user's global excludes, so only a matching .gitignore counts.
      const match = /^(.*?):\d+:(.*)\t/.exec(
        yield* git(["check-ignore", "--verbose", "--no-index", "--", ignoreRule]),
      );
      const source = match?.[1] ?? "";
      const covered =
        match !== null &&
        !match[2]!.startsWith("!") &&
        !path.isAbsolute(source) &&
        path.basename(source) === ".gitignore" &&
        !source.split(/[\\/]/).includes(".git");
      if (!covered) {
        const before = sources[".gitignore"] ?? null;
        const newline = before?.includes("\r\n") ? "\r\n" : "\n";
        const entry = "/" + ignoreRule.replace(/[\\*?[\] !#]/g, "\\$&");
        const after =
          (before ?? "") + (before && !before.endsWith("\n") ? newline : "") + entry + newline;
        ignoreFile = {
          path: ".gitignore",
          before,
          after,
          diff: createPatch(".gitignore", before ?? "", after),
        };
      }
    }
    const generated = yield* Effect.try({
      try: () => generateProjectSetupScript({ command: input.command, envFiles: input.envFiles }),
      catch: failure,
    });
    const actionsAfter =
      input.activation === "repositoryOnly"
        ? inventory.actionsBefore
        : [
            ...inventory.actionsBefore.map((action) =>
              action.id === input.replaceSetupActionId
                ? { ...action, runOnWorktreeCreate: false }
                : action,
            ),
            script,
          ];
    const result: ProjectSetupPreview = {
      previewRevision: yield* random.uuidV4(),
      files: [
        ...(ignoreFile ? [ignoreFile] : []),
        {
          path: SCRIPT_PATH,
          before: null,
          after: generated,
          diff: createPatch(SCRIPT_PATH, "", generated),
        },
        {
          path: "t3.json",
          before: sources["t3.json"] ?? null,
          after,
          diff: createPatch("t3.json", sources["t3.json"] ?? "", after),
        },
      ],
      actionsBefore: inventory.actionsBefore,
      actionsAfter,
      activation: input.activation,
      warnings: [
        ...inventory.warnings,
        ...(input.envFiles.length
          ? [
              "Selected .env files will be shared by symlink. Changes in a worktree affect the source file.",
            ]
          : []),
      ],
    };
    if (previews.size >= 128) previews.delete(previews.keys().next().value!);
    previews.set(result.previewRevision, {
      input,
      preview: result,
      root: inventory.root,
      expires: (yield* Clock.currentTimeMillis) + 15 * 60_000,
    });
    return result;
  }, Effect.mapError(failure));
  const apply = Effect.fn("ProjectSetupService.apply")(function* (
    input: typeof ProjectSetupApplyInput.Type,
  ) {
    return yield* locks.withLock(
      input.projectId,
      Effect.gen(function* () {
        const saved = previews.get(input.previewRevision);
        if (
          !saved ||
          saved.expires < (yield* Clock.currentTimeMillis) ||
          saved.input.projectId !== input.projectId
        )
          return yield* new ProjectSetupError({
            reason: "conflict",
            message: "Preview expired. Generate a new preview.",
          });
        const current = yield* inspectState(input.projectId);
        if (current.inventory.inventoryRevision !== saved.input.inventoryRevision)
          return yield* new ProjectSetupError({
            reason: "conflict",
            message: "Project files or Actions changed since preview. Inspect again.",
          });
        previews.delete(input.previewRevision);
        const filesSaved: string[] = [];
        const warnings: string[] = [COMMIT_WARNING];
        const readHeldRegularFile = (
          native: SkillTreeNative,
          dirFd: number,
          name: string,
        ): string | null => {
          let fileFd: number;
          try {
            fileFd = native.openFile(dirFd, name);
          } catch (cause) {
            if (isSkillTreeNativeError(cause) && cause.reason === "missing") return null;
            throw cause;
          }
          try {
            const stat = native.stat(fileFd);
            if (stat.kind !== "file" || stat.size > 131072n) {
              throw new ProjectSetupError({
                reason: "invalid",
                message: `Setup input must be a regular file smaller than 128 KiB: ${name}.`,
              });
            }
            return new TextDecoder("utf-8").decode(readAllNativeFd(native, fileFd, 131072));
          } finally {
            try {
              native.close(fileFd);
            } catch {
              // Best-effort cleanup.
            }
          }
        };
        for (const file of saved.preview.files) {
          const target = path.join(saved.root, file.path);
          const targetDir = path.dirname(target);
          const leafName = path.basename(target);
          const stagedName = `.t3-setup-${yield* random.uuidV4()}`;
          const recoveryDirName = `.t3-setup-recovery-${yield* random.uuidV4()}`;
          const afterBytes = new TextEncoder().encode(file.after);
          const written = yield* Effect.scoped(
            Effect.gen(function* () {
              if (
                !isWithinExactRoot(path, target, saved.root) ||
                (internalPathGuard !== undefined &&
                  (internalPathGuard.isProtectedCanonicalPath(target) ||
                    internalPathGuard.isProtectedMutationParentPath(targetDir)))
              ) {
                return yield* new ProjectSetupError({
                  reason: "unsafe",
                  message: "Setup destination is outside the project root.",
                });
              }

              const nativeOutcome = yield* withCheckedDirectoryTail(
                {
                  canonicalDirectory: targetDir,
                  ...(internalPathGuard === undefined ? {} : { guard: internalPathGuard }),
                  validatePath: (candidate) => isWithinExactRoot(path, candidate, saved.root),
                },
                ({ fd: parentFd, native }) => {
                  const stagedFd = native.create(parentFd, stagedName, 0o644);
                  let stagedExists = true;
                  let recoveryFd: number | undefined;
                  try {
                    try {
                      writeAllNativeFd(native, stagedFd, afterBytes);
                    } finally {
                      native.close(stagedFd);
                    }
                    if (readHeldRegularFile(native, parentFd, leafName) !== file.before) {
                      return {
                        status: "conflict",
                        message: "A destination changed during saving.",
                      } as const;
                    }
                    if (file.before === null) {
                      native.rename(parentFd, stagedName, parentFd, leafName, "exclusive");
                      stagedExists = false;
                      return { status: "saved" } as const;
                    }
                    native.mkdir(parentFd, recoveryDirName);
                    recoveryFd = native.openDirectory(parentFd, recoveryDirName);
                    const recoveryPath = path.join(targetDir, recoveryDirName, leafName);
                    native.rename(parentFd, leafName, recoveryFd, leafName, "plain");
                    warnings.push(
                      `Previous ${file.path} retained at ${recoveryPath}. Review this recovery file before removing it; an editor with the original file open can still write to it.`,
                    );
                    let displacedBytes: Uint8Array | undefined;
                    try {
                      const displaced = readHeldRegularFile(native, recoveryFd, leafName);
                      if (displaced !== null) {
                        displacedBytes = new TextEncoder().encode(displaced);
                      }
                      if (displaced !== file.before) {
                        throw new ProjectSetupError({
                          reason: "conflict",
                          message: "The existing configuration changed while saving.",
                        });
                      }
                      native.rename(parentFd, stagedName, parentFd, leafName, "exclusive");
                      stagedExists = false;
                      return { status: "saved" } as const;
                    } catch (publishError) {
                      try {
                        if (displacedBytes !== undefined) {
                          const restoreName = `${stagedName}.restore`;
                          const restoreFd = native.create(parentFd, restoreName, 0o644);
                          try {
                            writeAllNativeFd(native, restoreFd, displacedBytes);
                          } finally {
                            native.close(restoreFd);
                          }
                          try {
                            native.rename(parentFd, restoreName, parentFd, leafName, "exclusive");
                          } catch {
                            native.unlink(parentFd, restoreName, "file");
                          }
                        } else {
                          native.rename(recoveryFd, leafName, parentFd, leafName, "exclusive");
                        }
                      } catch {
                        // Exclusive restoration preserves any replacement created by another writer.
                      }
                      throw publishError;
                    }
                  } finally {
                    if (recoveryFd !== undefined) {
                      try {
                        native.close(recoveryFd);
                      } catch {
                        // Best-effort cleanup.
                      }
                    }
                    if (stagedExists) {
                      try {
                        native.unlink(parentFd, stagedName, "file");
                      } catch {
                        // Best-effort cleanup.
                      }
                    }
                  }
                },
              );

              if (nativeOutcome.status === "refused") {
                return yield* new ProjectSetupError({
                  reason: "unsafe",
                  message: "Setup destination parent is a symlink.",
                });
              }
              if (nativeOutcome.status === "ok") {
                if (nativeOutcome.value.status === "conflict") {
                  return yield* new ProjectSetupError({
                    reason: "conflict",
                    message: nativeOutcome.value.message,
                  });
                }
                return;
              }

              // Fallback on Windows or when the native addon is unavailable.
              yield* fs.makeDirectory(targetDir, { recursive: true });
              if ((yield* fs.realPath(targetDir)) !== targetDir)
                return yield* new ProjectSetupError({
                  reason: "unsafe",
                  message: "Setup destination parent is a symlink.",
                });
              const staged = yield* fs.makeTempFileScoped({
                directory: targetDir,
                prefix: ".t3-setup-",
              });
              yield* fs.writeFileString(staged, file.after);
              if ((yield* read(saved.root, file.path)) !== file.before)
                return yield* new ProjectSetupError({
                  reason: "conflict",
                  message: "A destination changed during saving.",
                });
              if (file.before === null) yield* fs.link(staged, target);
              else
                yield* Effect.uninterruptible(
                  Effect.gen(function* () {
                    const recoveryDirectory = yield* fs.makeTempDirectory({
                      directory: targetDir,
                      prefix: ".t3-setup-recovery-",
                    });
                    const recovery = path.join(recoveryDirectory, leafName);
                    yield* fs.rename(target, recovery);
                    warnings.push(
                      `Previous ${file.path} retained at ${recovery}. Review this recovery file before removing it; an editor with the original file open can still write to it.`,
                    );
                    const published = yield* Effect.gen(function* () {
                      const displaced = yield* read(
                        saved.root,
                        path.relative(saved.root, recovery),
                      );
                      if (displaced !== file.before)
                        return yield* new ProjectSetupError({
                          reason: "conflict",
                          message: "The existing configuration changed while saving.",
                        });
                      yield* fs.link(staged, target);
                    }).pipe(Effect.result);
                    if (published._tag === "Failure") {
                      // Exclusive restoration preserves any replacement created by another writer.
                      yield* fs.link(recovery, target).pipe(Effect.ignore);
                      return yield* published.failure;
                    }
                  }),
                );
            }),
          ).pipe(Effect.result);
          if (written._tag === "Failure")
            return {
              filesSaved,
              actionActivated: false,
              warnings: [
                ...warnings,
                "A file could not be saved or changed during saving. Previously saved files remain; inspect before retrying.",
              ],
            };
          filesSaved.push(file.path);
        }
        let actionActivated = false;
        if (saved.input.activation === "activateForProject") {
          const inspected = yield* inspectState(input.projectId).pipe(Effect.result);
          if (inspected._tag === "Failure")
            return {
              filesSaved,
              actionActivated: false,
              warnings: [
                ...warnings,
                "Files saved, but project state could not be verified for activation. Review Actions before importing t3.json.",
              ],
            };
          const latest = inspected.success;
          if (
            fingerprint(latest.inventory.actionsBefore) !== fingerprint(saved.preview.actionsBefore)
          )
            warnings.push(
              "Files saved, but Actions changed during saving. Import the reviewed t3.json manually.",
            );
          else {
            const activated = yield* settingsService
              .updateSettings(
                {
                  projectSettingsOverrides: {
                    [input.projectId]: {
                      ...latest.settings.projectSettingsOverrides[input.projectId],
                      defaultProjectScripts: saved.preview.actionsAfter,
                    },
                  },
                },
                (settings) =>
                  fingerprint(settings.projectSettingsOverrides[input.projectId]) ===
                    fingerprint(latest.settings.projectSettingsOverrides[input.projectId]) &&
                  fingerprint(settings.defaultProjectScripts) ===
                    fingerprint(latest.settings.defaultProjectScripts) &&
                  fingerprint(settings.projectScriptOverrides) ===
                    fingerprint(latest.settings.projectScriptOverrides) &&
                  settings.projectSettingsFolded === latest.settings.projectSettingsFolded,
              )
              .pipe(Effect.result);
            actionActivated = activated._tag === "Success";
            if (!actionActivated)
              warnings.push(
                "Files saved, but activation failed. Import the reviewed t3.json from Actions after resolving settings permissions.",
              );
          }
        }
        return { filesSaved, actionActivated, warnings };
      }),
    );
  }, Effect.mapError(failure));
  const advise = Effect.fn("ProjectSetupService.advise")(function* (
    input: typeof ProjectSetupAdviseInput.Type,
  ) {
    const { inventory } = yield* inspectState(input.projectId);
    if (inventory.inventoryRevision !== input.inventoryRevision)
      return yield* new ProjectSetupError({
        reason: "conflict",
        message: "Project changed. Inspect before requesting AI advice.",
      });
    if (!inventory.aiGenerators.some((generator) => generator.id === input.generatorId))
      return yield* new ProjectSetupError({
        reason: "ai",
        message: "Choose an available provider with tool-free setup analysis.",
      });
    const facts = {
      manifests: inventory.manifests,
      lockfiles: inventory.lockfiles,
      envCandidates: inventory.envCandidates,
    };
    if (!generators.generateProjectSetup)
      return yield* new ProjectSetupError({
        reason: "ai",
        message: "Setup analysis is unavailable.",
      });
    const advice = yield* generators.generateProjectSetup({
      projectId: input.projectId,
      cwd: inventory.root,
      modelSelection: { instanceId: input.generatorId, model: input.model },
      prompt: projectSetupPrompt(facts),
    });
    const paths = new Set([
      ...inventory.manifests.map((file) => file.path),
      ...inventory.lockfiles,
      ...inventory.envCandidates.map((file) => file.path),
    ]);
    if (
      advice.steps.some(
        (step) => step.cwd !== "." || step.evidencePaths.some((evidence) => !paths.has(evidence)),
      ) ||
      advice.envCandidates.some(
        (env) => !inventory.envCandidates.some((candidate) => candidate.path === env.path),
      )
    )
      return yield* new ProjectSetupError({
        reason: "ai",
        message:
          "Model returned unsupported paths. Nothing was saved; retry or edit the command manually.",
      });
    return advice;
  }, Effect.mapError(failure));
  return ProjectSetupService.of({ inspect, preview, apply, advise });
});
export const layer = Layer.effect(ProjectSetupService, make);
