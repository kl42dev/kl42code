import {
  activePromptSkillKey,
  activePromptSkillsByName,
  type OrchestrationV2AppThread,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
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

/** One skill's body after frontmatter is stripped; longer bodies are cut with a note. */
export const ACTIVE_PROMPT_SKILL_MAX_CHARS = 24_000;
/** All pinned skills together; skills past this are left out with a note. */
export const ACTIVE_PROMPTS_TOTAL_MAX_CHARS = 48_000;

const FRONTMATTER_PATTERN = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;

const ACTIVE_PROMPTS_PREAMBLE =
  "The user pinned these skills as standing instructions for this thread. Follow them on every turn until the user removes them. This list replaces any earlier active prompts.";
const ACTIVE_PROMPTS_CLEARED =
  "No active prompts apply to this thread now. Earlier active prompts no longer apply.";

export interface ResolvedActivePrompt {
  readonly name: string;
  readonly path: string;
  readonly body: string;
}

function stripSkillFrontmatter(contents: string): string {
  return contents.replace(/^﻿/, "").replace(FRONTMATTER_PATTERN, "").trim();
}

const escapeAttribute = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

/** An empty list still renders, so a provider that kept earlier active prompts in context drops them. */
export function renderActivePromptsBlock(prompts: ReadonlyArray<ResolvedActivePrompt>): string {
  if (prompts.length === 0) {
    return `<t3_active_prompts>\n${ACTIVE_PROMPTS_CLEARED}\n</t3_active_prompts>`;
  }
  let remaining = ACTIVE_PROMPTS_TOTAL_MAX_CHARS;
  const sections: Array<string> = [];
  const omitted: Array<string> = [];
  for (const prompt of prompts) {
    const body =
      prompt.body.length > ACTIVE_PROMPT_SKILL_MAX_CHARS
        ? `${prompt.body.slice(0, ACTIVE_PROMPT_SKILL_MAX_CHARS)}\n[Truncated. Read ${prompt.path} for the rest.]`
        : prompt.body;
    if (body.length > remaining) {
      omitted.push(prompt.name);
      continue;
    }
    remaining -= body.length;
    sections.push(
      `<active_prompt skill="${escapeAttribute(prompt.name)}" path="${escapeAttribute(prompt.path)}">\n${body}\n</active_prompt>`,
    );
  }
  const omittedNote =
    omitted.length === 0
      ? []
      : [
          `Left out for size; read their SKILL.md when relevant: ${omitted.map((name) => `"${name}"`).join(", ")}.`,
        ];
  return [
    "<t3_active_prompts>",
    ACTIVE_PROMPTS_PREAMBLE,
    ...sections,
    ...omittedNote,
    "</t3_active_prompts>",
  ].join("\n\n");
}

/** Reading stops here; past the character cap the body is cut anyway, so more bytes are waste. */
const ACTIVE_PROMPT_SKILL_MAX_READ_BYTES = 128 * 1024;

interface ActivePromptsTurnInput {
  readonly appThread: Pick<OrchestrationV2AppThread, "id" | "activePromptSkills">;
  readonly instanceId: ProviderInstanceId;
  readonly cwd: string | null;
}

/** A skill file the agent's own process knows, for a skill its RPC discovery listed without one. */
export interface ReportedSkillPath {
  readonly name: string;
  readonly path: string;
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
     * The same block for a thread's stored pins and cwd, read when an agent pulls it at its own
     * start (OMP and Pi extensions); those agents can wake without a T3 turn. `skillPaths` supply
     * files for discovered skills whose path is not one; pins still select only discovered skills.
     * Never fails.
     */
    readonly forThread: (input: {
      readonly threadId: ThreadId;
      readonly instanceId: ProviderInstanceId;
      readonly skillPaths?: ReadonlyArray<ReportedSkillPath>;
    }) => Effect.Effect<string | undefined>;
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

    // Untraced: it only runs inside the forTurn and forThread spans.
    const resolve = Effect.fnUntraced(function* (
      input: ActivePromptsTurnInput,
      reported: ReadonlyArray<ReportedSkillPath> | undefined,
    ) {
      const pinned = input.appThread.activePromptSkills;
      if (pinned === undefined) return undefined;
      if (pinned.length === 0 || !(yield* enabled)) return renderActivePromptsBlock([]);
      const skills = activePromptSkillsByName(yield* skillsFor(input.instanceId, input.cwd));
      const reportedPaths = new Map(
        (reported ?? [])
          .filter((skill) => path.isAbsolute(skill.path))
          .map((skill) => [activePromptSkillKey(skill.name), skill.path] as const),
      );
      const prompts: Array<ResolvedActivePrompt> = [];
      const unavailable: Array<{ readonly skill: string; readonly reason: string }> = [];
      // Skills only the agent can locate; its own pull resolves them, so a turn start stays quiet.
      let leftToAgent = false;
      for (const name of pinned) {
        const skill = skills.get(activePromptSkillKey(name));
        if (skill === undefined) {
          unavailable.push({ skill: name, reason: "missing or disabled" });
          continue;
        }
        const skillPath = path.isAbsolute(skill.path)
          ? skill.path
          : reportedPaths.get(activePromptSkillKey(skill.name));
        if (skillPath === undefined) {
          if (reported === undefined) leftToAgent = true;
          else unavailable.push({ skill: name, reason: "the agent reported no file for it" });
          continue;
        }
        const read = yield* readSkillBody(skillPath).pipe(Effect.result);
        if (read._tag === "Failure") {
          unavailable.push({ skill: name, reason: String(read.failure) });
          continue;
        }
        if (read.success.body === "") continue;
        prompts.push({ name: skill.name, path: read.success.file, body: read.success.body });
      }
      // The agent's pull reports the full picture, so this partial one leaves the log alone.
      if (leftToAgent) return renderActivePromptsBlock(prompts);
      const report = unavailable.map(({ skill, reason }) => `${skill}: ${reason}`).join("\n");
      if (unavailable.length === 0) {
        reportedUnavailable.delete(input.appThread.id);
      } else if (reportedUnavailable.get(input.appThread.id) !== report) {
        reportedUnavailable.set(input.appThread.id, report);
        yield* Effect.logWarning("Active prompt skills are not available; skipping them.", {
          threadId: input.appThread.id,
          instanceId: input.instanceId,
          unavailable,
        });
      }
      return renderActivePromptsBlock(prompts);
    });

    const forTurn = Effect.fn("ActivePrompts.forTurn")(function* (input: ActivePromptsTurnInput) {
      return yield* resolve(input, undefined);
    });

    const forThread = Effect.fn("ActivePrompts.forThread")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly instanceId: ProviderInstanceId;
        readonly skillPaths?: ReadonlyArray<ReportedSkillPath>;
      }) {
        const appThread = yield* projections.getThread(input.threadId);
        if (appThread.activePromptSkills === undefined) return undefined;
        // The turn's cwd, as RuntimePolicy resolves it.
        const cwd =
          appThread.worktreePath ??
          Option.getOrUndefined(yield* projects.get(appThread.projectId))?.workspaceRoot ??
          null;
        return yield* resolve(
          { appThread, instanceId: input.instanceId, cwd },
          input.skillPaths ?? [],
        );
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
