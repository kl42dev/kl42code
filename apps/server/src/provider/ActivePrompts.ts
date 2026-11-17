import type {
  OrchestrationV2AppThread,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderSkill,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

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

/** Mirrors the composer: the cwd's workspace snapshot when there is one, else the machine list. */
function providerSkillsForCwd(
  provider: ServerProvider,
  cwd: string | null,
): ReadonlyArray<ServerProviderSkill> | undefined {
  if (cwd === null) return provider.skills;
  return provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd)?.skills;
}

function findPinnedSkill(
  skills: ReadonlyArray<ServerProviderSkill>,
  name: string,
): ServerProviderSkill | undefined {
  const wanted = name.trim().toLowerCase();
  return skills.find((skill) => skill.name.trim().toLowerCase() === wanted);
}

export class ActivePrompts extends Context.Service<
  ActivePrompts,
  {
    /**
     * The standing-instruction block for the thread's next turn, or undefined when the Labs
     * setting is off or the thread never pinned a skill. Never fails: unreadable skills are
     * skipped and logged.
     */
    readonly forTurn: (input: {
      readonly appThread: Pick<OrchestrationV2AppThread, "id" | "activePromptSkills">;
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string | null;
    }) => Effect.Effect<string | undefined>;
  }
>()("t3/provider/ActivePrompts") {}

export const layer = Layer.effect(
  ActivePrompts,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    // Optional so orchestration test runtimes without providers still build; none means no prompts.
    const providerRegistry = yield* Effect.serviceOption(ProviderRegistry);
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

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
      const find = (providers: ReadonlyArray<ServerProvider>) =>
        providers.find((provider) => provider.instanceId === instanceId);
      const cached = find(yield* registry.getProviders);
      if (cached === undefined) return [];
      const fromSnapshot = providerSkillsForCwd(cached, cwd);
      if (fromSnapshot !== undefined || cwd === null) return fromSnapshot ?? [];
      // A cwd no client has opened yet has no snapshot; scan it once, as the composer would.
      const refreshed = find(yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd }));
      return refreshed === undefined
        ? []
        : (providerSkillsForCwd(refreshed, cwd) ?? refreshed.skills);
    });

    const readSkillBody = Effect.fn("ActivePrompts.readSkillBody")(function* (skillPath: string) {
      const info = yield* fileSystem.stat(skillPath);
      const file = info.type === "Directory" ? path.join(skillPath, "SKILL.md") : skillPath;
      return { file, body: stripSkillFrontmatter(yield* fileSystem.readFileString(file)) };
    });

    const forTurn = Effect.fn("ActivePrompts.forTurn")(function* (input: {
      readonly appThread: Pick<OrchestrationV2AppThread, "id" | "activePromptSkills">;
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string | null;
    }) {
      const pinned = input.appThread.activePromptSkills;
      if (pinned === undefined || !(yield* enabled)) return undefined;
      if (pinned.length === 0) return renderActivePromptsBlock([]);
      const skills = yield* skillsFor(input.instanceId, input.cwd);
      const prompts: Array<ResolvedActivePrompt> = [];
      for (const name of pinned) {
        const skill = findPinnedSkill(skills, name);
        if (skill === undefined || !skill.enabled) {
          yield* Effect.logWarning("Active prompt skill is not available; skipping it.", {
            threadId: input.appThread.id,
            instanceId: input.instanceId,
            skill: name,
            reason: skill === undefined ? "missing" : "disabled",
          });
          continue;
        }
        const read = yield* readSkillBody(skill.path).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Active prompt skill could not be read; skipping it.", {
              threadId: input.appThread.id,
              skill: name,
              cause,
            }),
          ),
          Effect.option,
        );
        if (read._tag === "None" || read.value.body === "") continue;
        prompts.push({ name: skill.name, path: read.value.file, body: read.value.body });
      }
      return renderActivePromptsBlock(prompts);
    });

    return ActivePrompts.of({ forTurn });
  }),
);

export const layerEmpty = Layer.succeed(
  ActivePrompts,
  ActivePrompts.of({
    forTurn: Effect.fn("ActivePrompts.forTurn")(function () {
      return Effect.undefined;
    }),
  }),
);
