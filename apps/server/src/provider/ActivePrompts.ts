import {
  ACTIVE_PROMPT_SKILL_CONTENT_MAX_CHARS,
  type ActivePromptCreateSkillInput,
  type ActivePromptCreateSkillResult,
  type ActivePromptDeleteSkillInput,
  type ActivePromptDeleteSkillResult,
  type ActivePromptReadSkillInput,
  type ActivePromptReadSkillResult,
  ActivePromptSkillError,
  type ActivePromptWriteSkillInput,
  type ActivePromptWriteSkillResult,
  DEFAULT_SERVER_SETTINGS,
  activePromptSkillKey,
  activePromptSkillsByName,
  type OrchestrationV2AppThread,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProviderSkill,
  type ThreadId,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  ACTIVE_PROMPT_SKILL_MAX_READ_BYTES,
  renderActivePromptsBlock,
  type ResolvedActivePrompt,
  stripSkillFrontmatter,
} from "@t3tools/provider-core/server/activePrompts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";

interface ActivePromptsTurnInput {
  readonly appThread: Pick<OrchestrationV2AppThread, "id" | "activePromptSkills"> & {
    readonly projectId?: ProjectId;
  };
  readonly instanceId: ProviderInstanceId;
  readonly cwd: string | null;
}

const SLUG_DISALLOWED = /[^a-z0-9._-]+/g;
const LEADING_TRAILING_PUNCT = /^[-._]+|[-._]+$/g;

function slugifyActivePromptSkillName(name: string): string | null {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(SLUG_DISALLOWED, "-")
    .replace(/-{2,}/g, "-")
    .replace(LEADING_TRAILING_PUNCT, "");
  if (slug.length === 0 || slug === "." || slug === ".." || slug.includes("..")) {
    return null;
  }
  return slug;
}

function formatYamlScalar(value: string): string {
  if (
    value === "" ||
    /[:#[\]{}&*!|>'"%@`?\n\r]/.test(value) ||
    /^\s|\s$/.test(value) ||
    /^(true|false|null|yes|no|on|off|~)$/i.test(value)
  ) {
    return JSON.stringify(value);
  }
  return value;
}

function formatNewActivePromptSkillMarkdown(input: {
  readonly name: string;
  readonly description?: string | undefined;
  readonly body: string;
}): string {
  const lines = ["---", `name: ${formatYamlScalar(input.name.trim())}`];
  const description = input.description?.trim();
  if (description) {
    lines.push(`description: ${formatYamlScalar(description)}`);
  }
  lines.push("---");
  const body = input.body.trim();
  return body.length > 0 ? `${lines.join("\n")}\n\n${body}\n` : `${lines.join("\n")}\n`;
}

export class ActivePrompts extends Context.Service<
  ActivePrompts,
  {
    /**
     * The standing-instruction block for the thread's next model execution. Undefined only for a
     * thread that never pinned a skill and has no active defaults; with the Labs setting off or
     * nothing resolving after earlier delivery, it is the short revocation block. Never fails.
     */
    readonly forTurn: (input: ActivePromptsTurnInput) => Effect.Effect<string | undefined>;
    /**
     * The pinned skill names that apply to a thread now, by the names T3 discovered, for the OMP
     * and Pi extensions to read from their own skill files at each agent start. Undefined for a
     * thread that never pinned a skill and has no defaults; empty with the Labs setting off. Never fails.
     */
    readonly forThread: (input: {
      readonly threadId: ThreadId;
      readonly instanceId: ProviderInstanceId;
    }) => Effect.Effect<ReadonlyArray<string> | undefined>;
    readonly readSkill: (
      input: ActivePromptReadSkillInput,
    ) => Effect.Effect<ActivePromptReadSkillResult, ActivePromptSkillError>;
    readonly writeSkill: (
      input: ActivePromptWriteSkillInput,
    ) => Effect.Effect<ActivePromptWriteSkillResult, ActivePromptSkillError>;
    readonly createSkill: (
      input: ActivePromptCreateSkillInput,
    ) => Effect.Effect<ActivePromptCreateSkillResult, ActivePromptSkillError>;
    readonly deleteSkill: (
      input: ActivePromptDeleteSkillInput,
    ) => Effect.Effect<ActivePromptDeleteSkillResult, ActivePromptSkillError>;
  }
>()("t3/provider/ActivePrompts") {}

export const layer = Layer.effect(
  ActivePrompts,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    // Optional so orchestration test runtimes without providers still build; none means no prompts.
    const providerRegistry = yield* Effect.serviceOption(ProviderRegistry);
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const homeDirectory = yield* Effect.serviceOption(HostProcess.HomeDirectory);
    const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const isInternalPath = Option.isSome(serverConfig)
      ? yield* makeIsServerInternalPath.pipe(
          Effect.provideService(ServerConfig.ServerConfig, serverConfig.value),
        )
      : (_filePath: string) => Effect.succeed(false);
    // Unavailable pins per thread, so a missing skill is logged once per change, not every turn.
    const reportedUnavailable = new Map<OrchestrationV2AppThread["id"], string>();
    // Threads that already received active prompts (via defaults or pins), so clearing defaults revokes them.
    const deliveredThreads = new Set<ThreadId>();

    const currentSettings = settings.getSettings.pipe(
      Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS),
    );

    const resolveEffectivePins = Effect.fn("ActivePrompts.resolveEffectivePins")(function* (input: {
      readonly threadId: ThreadId;
      readonly projectId?: ProjectId | undefined;
      readonly explicit: ReadonlyArray<string> | undefined;
    }) {
      const resolvedSettings = yield* currentSettings;
      const defaults = resolveProjectSettings(resolvedSettings, input.projectId ?? null).settings
        .defaultActivePromptSkills;
      const effective = input.explicit ?? defaults;
      const previouslyDelivered = deliveredThreads.has(input.threadId);
      if (input.explicit === undefined && defaults.length === 0 && !previouslyDelivered) {
        return { kind: "none" as const };
      }
      if (!resolvedSettings.activePromptsEnabled || effective.length === 0) {
        deliveredThreads.delete(input.threadId);
        return { kind: "revoke" as const };
      }
      deliveredThreads.add(input.threadId);
      return { kind: "active" as const, pinned: effective };
    });

    const providerFor = Effect.fn("ActivePrompts.providerFor")(function* (
      instanceId: ProviderInstanceId,
      cwd: string | null,
      fresh = false,
    ) {
      if (Option.isNone(providerRegistry)) return undefined;
      const registry = providerRegistry.value;
      const providers =
        cwd === null
          ? yield* fresh ? registry.refreshInstance(instanceId) : registry.getProviders
          : yield* registry.refreshWorkspaceSnapshot({
              instanceId,
              cwd,
              ...(fresh ? { fresh: true } : {}),
            });
      return providers.find((candidate) => candidate.instanceId === instanceId);
    });

    const skillsFor = Effect.fn("ActivePrompts.skillsFor")(function* (
      instanceId: ProviderInstanceId,
      cwd: string | null,
    ) {
      const provider = yield* providerFor(instanceId, cwd);
      if (provider === undefined) return [] as ReadonlyArray<ServerProviderSkill>;
      return (
        (cwd === null
          ? undefined
          : provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd)?.skills) ??
        provider.skills
      );
    });

    const refreshAfterMutation = Effect.fn("ActivePrompts.refreshAfterMutation")(function* (
      instanceId: ProviderInstanceId,
      cwd: string | null,
      scope: string | undefined,
    ) {
      if (Option.isNone(providerRegistry)) return;
      const registry = providerRegistry.value;
      if (scope === "user" || scope === "personal" || cwd === null) {
        yield* registry.refreshInstance(instanceId).pipe(Effect.ignore);
      }
      if (cwd !== null) {
        yield* registry
          .refreshWorkspaceSnapshot({ instanceId, cwd, fresh: true })
          .pipe(Effect.ignore);
      }
    });

    const resolveSkillFile = Effect.fn("ActivePrompts.resolveSkillFile")(function* (
      skillPath: string,
    ) {
      const info = yield* fileSystem.stat(skillPath);
      return info.type === "Directory" ? path.join(skillPath, "SKILL.md") : skillPath;
    });

    const readSkillFileRaw = Effect.fn("ActivePrompts.readSkillFileRaw")(function* (
      skillPath: string,
    ) {
      const file = yield* resolveSkillFile(skillPath);
      // Read one extra byte to detect whether the file exceeds the transfer/read cap.
      const chunk = yield* fileSystem
        .stream(file, { bytesToRead: ACTIVE_PROMPT_SKILL_MAX_READ_BYTES + 1 })
        .pipe(Stream.decodeText, Stream.mkString);
      const truncated = chunk.length > ACTIVE_PROMPT_SKILL_CONTENT_MAX_CHARS;
      const rawContent = truncated ? chunk.slice(0, ACTIVE_PROMPT_SKILL_CONTENT_MAX_CHARS) : chunk;
      return { file, rawContent, body: stripSkillFrontmatter(rawContent), truncated };
    });

    // Logs a thread's unavailable pins once per change, not at every turn or pull.
    const reportUnavailable = Effect.fnUntraced(function* (
      threadId: ThreadId,
      instanceId: ProviderInstanceId,
      unavailable: ReadonlyArray<{ readonly skill: string; readonly reason: string }>,
    ) {
      const report = unavailable.map(({ skill, reason }) => `${skill}: ${reason}`).join("\n");
      if (unavailable.length === 0) {
        reportedUnavailable.delete(threadId);
      } else if (reportedUnavailable.get(threadId) !== report) {
        reportedUnavailable.set(threadId, report);
        yield* Effect.logWarning("Active prompt skills are not available; skipping them.", {
          threadId,
          instanceId,
          unavailable,
        });
      }
    });

    const forTurn = Effect.fn("ActivePrompts.forTurn")(function* (input: ActivePromptsTurnInput) {
      const state = yield* resolveEffectivePins({
        threadId: input.appThread.id,
        projectId: input.appThread.projectId,
        explicit: input.appThread.activePromptSkills,
      });
      if (state.kind === "none") return undefined;
      if (state.kind === "revoke") return renderActivePromptsBlock([]);
      const skills = activePromptSkillsByName(yield* skillsFor(input.instanceId, input.cwd));
      const prompts: Array<ResolvedActivePrompt> = [];
      const unavailable: Array<{ readonly skill: string; readonly reason: string }> = [];
      // A skill discovered without a file: only the agent can read it, at its own pull.
      let leftToAgent = false;
      for (const name of state.pinned) {
        const skill = skills.get(activePromptSkillKey(name));
        if (skill === undefined) {
          unavailable.push({ skill: name, reason: "missing or disabled" });
          continue;
        }
        if (!path.isAbsolute(skill.path)) {
          leftToAgent = true;
          continue;
        }
        const read = yield* readSkillFileRaw(skill.path).pipe(Effect.result);
        if (read._tag === "Failure") {
          unavailable.push({ skill: name, reason: String(read.failure) });
          continue;
        }
        if (read.success.body === "") continue;
        prompts.push({ name: skill.name, path: read.success.file, body: read.success.body });
      }
      // The agent's pull reports the full picture, so this partial one leaves the log alone.
      if (!leftToAgent) yield* reportUnavailable(input.appThread.id, input.instanceId, unavailable);
      return renderActivePromptsBlock(prompts);
    });

    const forThread = Effect.fn("ActivePrompts.forThread")(
      function* (input: { readonly threadId: ThreadId; readonly instanceId: ProviderInstanceId }) {
        const appThread = yield* projections.getThread(input.threadId);
        const state = yield* resolveEffectivePins({
          threadId: input.threadId,
          projectId: appThread.projectId,
          explicit: appThread.activePromptSkills,
        });
        if (state.kind === "none") return undefined;
        if (state.kind === "revoke") return [];
        // The turn's cwd, as RuntimePolicy resolves it.
        const cwd =
          appThread.worktreePath ??
          Option.getOrUndefined(yield* projects.get(appThread.projectId))?.workspaceRoot ??
          null;
        const skills = activePromptSkillsByName(yield* skillsFor(input.instanceId, cwd));
        const names: Array<string> = [];
        const unavailable: Array<{ readonly skill: string; readonly reason: string }> = [];
        for (const name of state.pinned) {
          const skill = skills.get(activePromptSkillKey(name));
          if (skill === undefined) unavailable.push({ skill: name, reason: "missing or disabled" });
          else names.push(skill.name);
        }
        yield* reportUnavailable(input.threadId, input.instanceId, unavailable);
        return names;
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Active prompts could not be read for the thread.", { cause }).pipe(
          Effect.as(undefined),
        ),
      ),
    );

    const resolveExistingSkill = Effect.fn("ActivePrompts.resolveExistingSkill")(function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string | null;
      readonly skillName: string;
    }) {
      const skills = activePromptSkillsByName(yield* skillsFor(input.instanceId, input.cwd));
      return skills.get(activePromptSkillKey(input.skillName));
    });

    const readSkill = Effect.fn("ActivePrompts.readSkill")(function* (
      input: ActivePromptReadSkillInput,
    ) {
      const skill = yield* resolveExistingSkill(input);
      if (skill === undefined) {
        return {
          found: false,
          name: input.skillName,
          filePath: null,
          editable: false,
          deletable: false,
          rawContent: null,
          body: null,
          truncated: false,
          unavailableReason: "missing" as const,
        } satisfies ActivePromptReadSkillResult;
      }
      const meta = {
        ...(skill.description !== undefined ? { description: skill.description } : {}),
        ...(skill.scope !== undefined ? { scope: skill.scope } : {}),
        path: skill.path,
      };
      if (!path.isAbsolute(skill.path)) {
        return {
          found: true,
          name: skill.name,
          ...meta,
          filePath: null,
          editable: false,
          deletable: false,
          rawContent: null,
          body: null,
          truncated: false,
          unavailableReason: "virtual" as const,
        } satisfies ActivePromptReadSkillResult;
      }
      const read = yield* readSkillFileRaw(skill.path).pipe(Effect.result);
      if (read._tag === "Failure") {
        return {
          found: true,
          name: skill.name,
          ...meta,
          filePath: null,
          editable: false,
          deletable: false,
          rawContent: null,
          body: null,
          truncated: false,
          unavailableReason: "unreadable" as const,
        } satisfies ActivePromptReadSkillResult;
      }
      const internal = yield* isInternalPath(read.success.file);
      if (internal) {
        return {
          found: true,
          name: skill.name,
          ...meta,
          filePath: null,
          editable: false,
          deletable: false,
          rawContent: null,
          body: null,
          truncated: false,
          unavailableReason: "unreadable" as const,
        } satisfies ActivePromptReadSkillResult;
      }
      const editable = skill.scope !== "system" && !read.success.truncated;
      const deletable = editable && path.basename(read.success.file).toLowerCase() === "skill.md";
      return {
        found: true,
        name: skill.name,
        ...meta,
        filePath: read.success.file,
        editable,
        deletable,
        rawContent: read.success.rawContent,
        body: read.success.body,
        truncated: read.success.truncated,
      } satisfies ActivePromptReadSkillResult;
    });

    const writeSkill = Effect.fn("ActivePrompts.writeSkill")(function* (
      input: ActivePromptWriteSkillInput,
    ) {
      const skill = yield* resolveExistingSkill(input);
      if (skill === undefined) {
        return yield* new ActivePromptSkillError({
          code: "not_found",
          detail: `Skill '${input.skillName}' was not found for this provider.`,
        });
      }
      if (!path.isAbsolute(skill.path) || skill.scope === "system") {
        return yield* new ActivePromptSkillError({
          code: "not_editable",
          detail: `Skill '${skill.name}' is read-only and cannot be edited here.`,
        });
      }
      const file = yield* resolveSkillFile(skill.path).pipe(
        Effect.mapError(
          (cause) =>
            new ActivePromptSkillError({
              code: "io_error",
              detail: `Could not locate file for skill '${skill.name}': ${String(cause)}`,
            }),
        ),
      );
      if (yield* isInternalPath(file)) {
        return yield* new ActivePromptSkillError({
          code: "not_editable",
          detail: `Skill '${skill.name}' cannot be modified.`,
        });
      }
      yield* fileSystem.writeFileString(file, input.content).pipe(
        Effect.mapError(
          (cause) =>
            new ActivePromptSkillError({
              code: "io_error",
              detail: `Failed to save '${file}': ${String(cause)}`,
            }),
        ),
      );
      yield* refreshAfterMutation(input.instanceId, input.cwd, skill.scope);
      return {
        filePath: file,
        body: stripSkillFrontmatter(input.content),
      } satisfies ActivePromptWriteSkillResult;
    });

    const resolveCanonicalSkillRoot = Effect.fn("ActivePrompts.resolveCanonicalSkillRoot")(
      function* (input: {
        readonly driver: ProviderDriverKind | undefined;
        readonly instanceId: ProviderInstanceId;
        readonly scope: "project" | "user";
        readonly cwd: string | null;
      }) {
        if (input.scope === "project") {
          if (input.cwd === null) {
            return yield* new ActivePromptSkillError({
              code: "missing_workspace",
              detail: "A project folder is required to create a project skill.",
            });
          }
          if (input.driver === "claudeAgent") {
            return path.join(input.cwd, ".claude", "skills");
          }
          return path.join(input.cwd, ".agents", "skills");
        }
        if (Option.isNone(homeDirectory)) {
          return yield* new ActivePromptSkillError({
            code: "io_error",
            detail: "Home directory is unavailable on this server.",
          });
        }
        const home = homeDirectory.value;
        if (input.driver === "claudeAgent") {
          const resolvedSettings = yield* currentSettings;
          const instanceConfig = resolvedSettings.providerInstances[input.instanceId]?.config as
            | { readonly configDir?: string }
            | undefined;
          const configDir =
            typeof instanceConfig?.configDir === "string" && instanceConfig.configDir.trim() !== ""
              ? expandHomePath(instanceConfig.configDir.trim(), home)
              : path.join(home, ".claude");
          return path.join(configDir, "skills");
        }
        if (input.driver === "antigravity") {
          return path.join(home, ".gemini", "config", "skills");
        }
        return path.join(home, ".agents", "skills");
      },
    );

    const createSkill = Effect.fn("ActivePrompts.createSkill")(function* (
      input: ActivePromptCreateSkillInput,
    ) {
      const slug = slugifyActivePromptSkillName(input.name);
      if (slug === null) {
        return yield* new ActivePromptSkillError({
          code: "invalid_name",
          detail: "Use letters or numbers in the prompt name.",
        });
      }
      const provider = yield* providerFor(input.instanceId, input.cwd);
      const rootDir = yield* resolveCanonicalSkillRoot({
        driver: provider?.driver,
        instanceId: input.instanceId,
        scope: input.scope,
        cwd: input.cwd,
      });
      const targetDir = path.join(rootDir, slug);
      const targetFile = path.join(targetDir, "SKILL.md");
      if (yield* isInternalPath(targetFile)) {
        return yield* new ActivePromptSkillError({
          code: "not_editable",
          detail: "Cannot create a skill in this location.",
        });
      }
      const alreadyExists = yield* fileSystem.exists(targetFile).pipe(
        Effect.mapError(
          (cause) =>
            new ActivePromptSkillError({
              code: "io_error",
              detail: `Could not check existing skill file: ${String(cause)}`,
            }),
        ),
      );
      if (alreadyExists) {
        return yield* new ActivePromptSkillError({
          code: "already_exists",
          detail: `A skill already exists at '${targetFile}'.`,
        });
      }
      const markdown = formatNewActivePromptSkillMarkdown({
        name: input.name,
        description: input.description,
        body: input.body,
      });
      yield* fileSystem.makeDirectory(targetDir, { recursive: true }).pipe(
        Effect.andThen(fileSystem.writeFileString(targetFile, markdown)),
        Effect.mapError(
          (cause) =>
            new ActivePromptSkillError({
              code: "io_error",
              detail: `Failed to create '${targetFile}': ${String(cause)}`,
            }),
        ),
      );
      yield* refreshAfterMutation(input.instanceId, input.cwd, input.scope);
      return {
        name: input.name,
        filePath: targetFile,
        scope: input.scope,
      } satisfies ActivePromptCreateSkillResult;
    });

    const deleteSkill = Effect.fn("ActivePrompts.deleteSkill")(function* (
      input: ActivePromptDeleteSkillInput,
    ) {
      const skill = yield* resolveExistingSkill(input);
      if (skill === undefined) {
        return yield* new ActivePromptSkillError({
          code: "not_found",
          detail: `Skill '${input.skillName}' was not found for this provider.`,
        });
      }
      if (!path.isAbsolute(skill.path) || skill.scope === "system") {
        return yield* new ActivePromptSkillError({
          code: "not_editable",
          detail: `Skill '${skill.name}' cannot be deleted here.`,
        });
      }
      const file = yield* resolveSkillFile(skill.path).pipe(
        Effect.mapError(
          (cause) =>
            new ActivePromptSkillError({
              code: "io_error",
              detail: `Could not locate file for skill '${skill.name}': ${String(cause)}`,
            }),
        ),
      );
      if ((yield* isInternalPath(file)) || path.basename(file).toLowerCase() !== "skill.md") {
        return yield* new ActivePromptSkillError({
          code: "not_editable",
          detail: `Only standalone SKILL.md files can be deleted here.`,
        });
      }
      yield* fileSystem.remove(file).pipe(
        Effect.mapError(
          (cause) =>
            new ActivePromptSkillError({
              code: "io_error",
              detail: `Failed to delete '${file}': ${String(cause)}`,
            }),
        ),
      );
      const parentDir = path.dirname(file);
      const remaining = yield* fileSystem
        .readDirectory(parentDir)
        .pipe(Effect.orElseSucceed(() => ["keep"]));
      if (remaining.length === 0) {
        yield* fileSystem.remove(parentDir, { recursive: true }).pipe(Effect.ignore);
      }
      yield* refreshAfterMutation(input.instanceId, input.cwd, skill.scope);
      return { deleted: true, filePath: file } satisfies ActivePromptDeleteSkillResult;
    });

    return ActivePrompts.of({
      forTurn,
      forThread,
      readSkill,
      writeSkill,
      createSkill,
      deleteSkill,
    });
  }),
);

export const layerEmpty = Layer.succeed(
  ActivePrompts,
  ActivePrompts.of({
    forTurn: Effect.fn("ActivePrompts.forTurn")(function () {
      return Effect.undefined;
    }),
    forThread: Effect.fn("ActivePrompts.forThread")(function () {
      return Effect.undefined;
    }),
    readSkill: Effect.fn("ActivePrompts.readSkill")(function (input) {
      return Effect.succeed({
        found: false,
        name: input.skillName,
        filePath: null,
        editable: false,
        deletable: false,
        rawContent: null,
        body: null,
        truncated: false,
        unavailableReason: "missing",
      });
    }),
    writeSkill: Effect.fn("ActivePrompts.writeSkill")(function () {
      return Effect.fail(
        new ActivePromptSkillError({
          code: "not_editable",
          detail: "Active prompts are unavailable.",
        }),
      );
    }),
    createSkill: Effect.fn("ActivePrompts.createSkill")(function () {
      return Effect.fail(
        new ActivePromptSkillError({
          code: "not_editable",
          detail: "Active prompts are unavailable.",
        }),
      );
    }),
    deleteSkill: Effect.fn("ActivePrompts.deleteSkill")(function () {
      return Effect.fail(
        new ActivePromptSkillError({
          code: "not_editable",
          detail: "Active prompts are unavailable.",
        }),
      );
    }),
  }),
);
