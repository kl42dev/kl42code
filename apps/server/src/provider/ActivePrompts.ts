import {
  activePromptSkillKey,
  activePromptSkillsByName,
  type OrchestrationV2AppThread,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import {
  ACTIVE_PROMPT_SKILL_MAX_READ_BYTES,
  renderActivePromptsBlock,
  type ResolvedActivePrompt,
  stripSkillFrontmatter,
} from "@t3tools/provider-core/server/activePrompts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";

interface ActivePromptsTurnInput {
  readonly appThread: Pick<OrchestrationV2AppThread, "id" | "activePromptSkills">;
  readonly instanceId: ProviderInstanceId;
  readonly cwd: string | null;
}

export class ActivePrompts extends Context.Service<
  ActivePrompts,
  {
    /**
     * The standing-instruction block for the thread's next model execution. Undefined only for a
     * thread that never pinned a skill; with the Labs setting off or nothing resolving, it is the
     * short revocation block, so a session that saw earlier pins drops them. Never fails.
     */
    readonly forTurn: (input: ActivePromptsTurnInput) => Effect.Effect<string | undefined>;
    /**
     * The pinned skill names that apply to a thread now, by the names T3 discovered, for the OMP
     * and Pi extensions to read from their own skill files at each agent start. Undefined for a
     * thread that never pinned a skill; empty with the Labs setting off. Opens no file. Never fails.
     */
    readonly forThread: (input: {
      readonly threadId: ThreadId;
      readonly instanceId: ProviderInstanceId;
    }) => Effect.Effect<ReadonlyArray<string> | undefined>;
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
    // Unavailable pins per thread, so a missing skill is logged once per change, not every turn.
    const reportedUnavailable = new Map<OrchestrationV2AppThread["id"], string>();

    const enabled = settings.getSettings.pipe(
      Effect.map((current) => current.activePromptsEnabled),
      Effect.orElseSucceed(() => false),
    );

    const skillsFor = Effect.fn("ActivePrompts.skillsFor")(function* (
      instanceId: ProviderInstanceId,
      cwd: string | null,
    ) {
      if (Option.isNone(providerRegistry)) return [];
      const registry = providerRegistry.value;
      // The registry rescans only an expired, pending or missing snapshot, so this is cheap.
      const providers =
        cwd === null
          ? yield* registry.getProviders
          : yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd });
      const provider = providers.find((candidate) => candidate.instanceId === instanceId);
      if (provider === undefined) return [];
      return (
        (cwd === null
          ? undefined
          : provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd)?.skills) ??
        provider.skills
      );
    });

    const readSkillBody = Effect.fn("ActivePrompts.readSkillBody")(function* (skillPath: string) {
      const info = yield* fileSystem.stat(skillPath);
      const file = info.type === "Directory" ? path.join(skillPath, "SKILL.md") : skillPath;
      const contents = yield* fileSystem
        .stream(file, { bytesToRead: ACTIVE_PROMPT_SKILL_MAX_READ_BYTES })
        .pipe(Stream.decodeText, Stream.mkString);
      return { file, body: stripSkillFrontmatter(contents) };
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
      const pinned = input.appThread.activePromptSkills;
      if (pinned === undefined) return undefined;
      if (pinned.length === 0 || !(yield* enabled)) return renderActivePromptsBlock([]);
      const skills = activePromptSkillsByName(yield* skillsFor(input.instanceId, input.cwd));
      const prompts: Array<ResolvedActivePrompt> = [];
      const unavailable: Array<{ readonly skill: string; readonly reason: string }> = [];
      // A skill discovered without a file: only the agent can read it, at its own pull.
      let leftToAgent = false;
      for (const name of pinned) {
        const skill = skills.get(activePromptSkillKey(name));
        if (skill === undefined) {
          unavailable.push({ skill: name, reason: "missing or disabled" });
          continue;
        }
        if (!path.isAbsolute(skill.path)) {
          leftToAgent = true;
          continue;
        }
        const read = yield* readSkillBody(skill.path).pipe(Effect.result);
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
        const pinned = appThread.activePromptSkills;
        if (pinned === undefined) return undefined;
        if (pinned.length === 0 || !(yield* enabled)) return [];
        // The turn's cwd, as RuntimePolicy resolves it.
        const cwd =
          appThread.worktreePath ??
          Option.getOrUndefined(yield* projects.get(appThread.projectId))?.workspaceRoot ??
          null;
        const skills = activePromptSkillsByName(yield* skillsFor(input.instanceId, cwd));
        const names: Array<string> = [];
        const unavailable: Array<{ readonly skill: string; readonly reason: string }> = [];
        for (const name of pinned) {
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

    return ActivePrompts.of({ forTurn, forThread });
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
  }),
);
