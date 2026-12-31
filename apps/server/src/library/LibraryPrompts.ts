import {
  ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES,
  MAX_ACTIVE_PROMPT_SKILLS,
  activePromptSkillKey,
  type ProjectId,
} from "@t3tools/contracts";
import type { LibraryLockedComponent } from "@t3tools/contracts/library";
import {
  stripSkillFrontmatter,
  type ResolvedActivePrompt,
} from "@t3tools/provider-core/server/activePrompts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { LibraryCheckoutSelection } from "./LibraryCheckoutSelection.ts";
import { LibraryMaterializer } from "./LibraryMaterializer.ts";
import { PackageLibrary } from "./PackageLibrary.ts";
import { instructionProblem } from "./libraryProjectionPlan.ts";

export const makeLibraryPrompts = Effect.gen(function* () {
  const checkout = Option.getOrUndefined(yield* Effect.serviceOption(LibraryCheckoutSelection));
  const library = Option.getOrUndefined(yield* Effect.serviceOption(PackageLibrary));
  const materializer = Option.getOrUndefined(yield* Effect.serviceOption(LibraryMaterializer));

  const read = Effect.fn("LibraryPrompts.read")(function* (entry: LibraryLockedComponent) {
    if (!library || !materializer) return;
    const opened = yield* library.openRevision(entry);
    const component = opened.revision.components.find((item) => item.id === entry.componentId);
    if (!component || component.digest !== entry.digest || component.requiredSecrets.length > 0)
      return;
    const name = component.exposedName;
    const skill = component.kind === "skill";
    const file = skill ? `${component.path}/SKILL.md` : component.path;
    const descriptor = opened.revision.files.find((item) => item.path === file);
    if (
      !descriptor ||
      descriptor.size > ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES ||
      descriptor.executable
    )
      return;
    const bytes = yield* opened.readFile(file);
    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () => "invalid-utf8" as const,
    });
    if (!skill && instructionProblem(component, descriptor, text) !== null) return;
    const body = stripSkillFrontmatter(text);
    if (!body) return;
    const path = skill
      ? (yield* materializer.materialize({
          packageId: entry.packageId,
          revisionId: entry.revisionId,
          componentId: entry.componentId,
        })).skillFile
      : `library://${entry.packageId}/${entry.revisionId}/${file}`;
    return { name, path, body };
  });
  return Effect.fn("LibraryPrompts.resolve")(function* (
    projectId: ProjectId | undefined,
    cwd: string | null,
    pins: readonly string[],
  ) {
    const prompts = new Map<string, ResolvedActivePrompt | undefined>();
    const names = new Map(pins.map((name) => [activePromptSkillKey(name), name]));
    if (checkout && projectId && cwd) {
      const selection = yield* checkout
        .resolveForSession({ projectId, cwd })
        .pipe(Effect.orElseSucceed(() => undefined));
      if (selection && selection.source !== "none") {
        for (const entry of selection.locked) {
          const key = activePromptSkillKey(entry.exposedName);
          if (entry.kind === "instructions") {
            if (!names.has(key) && names.size >= MAX_ACTIVE_PROMPT_SKILLS) continue;
            names.set(key, entry.exposedName);
          } else if (entry.kind !== "skill" || !names.has(key)) continue;
          // A failed verified read must not silently substitute a same-named provider file.
          prompts.set(key, yield* read(entry).pipe(Effect.orElseSucceed(() => undefined)));
        }
      }
    }
    return { prompts, pinned: [...names.values()] };
  });
});
