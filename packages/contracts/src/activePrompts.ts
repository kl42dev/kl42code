import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  ProjectId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

/** A provider skill's name, matched against the thread provider's skills at each turn. */
export const ActivePromptSkillName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.makeFilter((value) =>
    /[\p{Cc}]/u.test(value) ? "A skill name must be a single line of text." : true,
  ),
);
export type ActivePromptSkillName = typeof ActivePromptSkillName.Type;

export const MAX_ACTIVE_PROMPT_SKILLS = 16;

/** A full pin list as clients write it: thread pins and project or environment defaults. */
export const ActivePromptSkillNames = Schema.Array(ActivePromptSkillName).check(
  Schema.isMaxLength(MAX_ACTIVE_PROMPT_SKILLS),
);

/**
 * Upper bound, in UTF-8 bytes, on a skill file served for viewing or editing. A larger file is
 * shown cut and read-only, and saved content may not exceed it.
 */
export const ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES = 128 * 1024;
/** A new skill's description, the longest Claude and Codex accept in SKILL.md frontmatter. */
const ACTIVE_PROMPT_SKILL_DESCRIPTION_MAX_CHARS = 1024;
/** Provider skill names are lowercase letters, digits and hyphens, at most 64 characters. */
const ACTIVE_PROMPT_SKILL_SLUG_MAX_CHARS = 64;

/**
 * The name a new skill is created and discovered under, which is also its directory: what a
 * provider invokes and what a pin must match. Null when nothing usable remains.
 */
export function activePromptSkillSlug(name: string): string | null {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, ACTIVE_PROMPT_SKILL_SLUG_MAX_CHARS)
    .replace(/^-+|-+$/g, "");
  return slug.length === 0 ? null : slug;
}

/** Where T3 creates a new skill that the provider then discovers, relative to the project or home. */
export interface ActivePromptSkillCreationRoots {
  readonly project: string;
  /** Under the home folder, unless `claudeConfig`. */
  readonly user: string;
  /**
   * The personal root is `skills` in the Claude config folder (`homePath`, else
   * `CLAUDE_CONFIG_DIR`, else `~/.claude`), as Claude skill discovery reads it.
   */
  readonly claudeConfig: boolean;
}

/**
 * Creation roots for drivers whose own discovery is known to read them. Other drivers can list
 * and pin skills they report but T3 does not create skills for them.
 */
export function activePromptSkillCreationRoots(
  driver: string | undefined,
): ActivePromptSkillCreationRoots | null {
  switch (driver) {
    // Every driver that discovers skills with Claude's discovery belongs here.
    case "claudeAgent":
    case "omlx":
      return { project: ".claude/skills", user: ".claude/skills", claudeConfig: true };
    case "antigravity":
      return { project: ".agents/skills", user: ".gemini/config/skills", claudeConfig: false };
    case "opencode":
      return {
        project: ".opencode/skills",
        user: ".config/opencode/skills",
        claudeConfig: false,
      };
    case "codex":
    case "cursor":
    case "fx":
      return { project: ".agents/skills", user: ".agents/skills", claudeConfig: false };
    default:
      return null;
  }
}

/** Pins read back from storage or a peer. Lenient so a later name rule never fails a whole thread. */
export const StoredActivePromptSkills = Schema.Array(Schema.String).pipe(
  Schema.catchDecoding(() => Effect.succeedSome([])),
);

export const ActivePromptSkillScope = Schema.Literals(["project", "user"]);
export type ActivePromptSkillScope = typeof ActivePromptSkillScope.Type;

export const ActivePromptManagedSkillKind = Schema.Literals(["plugin", "builtIn"]);
export type ActivePromptManagedSkillKind = typeof ActivePromptManagedSkillKind.Type;

export const ActivePromptReadSkillInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  cwd: Schema.NullOr(TrimmedNonEmptyString),
  skillName: ActivePromptSkillName,
});
export type ActivePromptReadSkillInput = typeof ActivePromptReadSkillInput.Type;

export const ActivePromptReadSkillResult = Schema.Struct({
  found: Schema.Boolean,
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  filePath: Schema.NullOr(Schema.String),
  managed: Schema.optionalKey(ActivePromptManagedSkillKind),
  editable: Schema.Boolean,
  deletable: Schema.Boolean,
  rawContent: Schema.NullOr(Schema.String),
  body: Schema.NullOr(Schema.String),
  truncated: Schema.Boolean,
  /** Identifies the bytes read; a save must name it so a file changed since is not overwritten. */
  revision: Schema.optionalKey(Schema.String),
  /**
   * Opaque identity of the file shown. A save or delete that sends it back fails with `conflict`
   * when the skill now resolves to another file. Never a path.
   */
  fileId: Schema.optionalKey(Schema.String),
  unavailableReason: Schema.optionalKey(Schema.Literals(["missing", "virtual", "unreadable"])),
});
export type ActivePromptReadSkillResult = typeof ActivePromptReadSkillResult.Type;

export const ActivePromptWriteSkillInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  cwd: Schema.NullOr(TrimmedNonEmptyString),
  skillName: ActivePromptSkillName,
  /** The `revision` the content was read at. */
  expectedRevision: Schema.String,
  /** The `fileId` the content was read from; without it, the current file is saved. */
  expectedFileId: Schema.optionalKey(Schema.String),
  content: Schema.String.check(Schema.isMaxLength(ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES)),
});
export type ActivePromptWriteSkillInput = typeof ActivePromptWriteSkillInput.Type;

export const ActivePromptWriteSkillResult = Schema.Struct({
  filePath: Schema.String,
  body: Schema.String,
  revision: Schema.String,
});
export type ActivePromptWriteSkillResult = typeof ActivePromptWriteSkillResult.Type;

export const ActivePromptCreateSkillInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  cwd: Schema.NullOr(TrimmedNonEmptyString),
  scope: ActivePromptSkillScope,
  /** Created under `activePromptSkillSlug(name)`. */
  name: ActivePromptSkillName,
  description: Schema.optionalKey(
    TrimmedString.check(Schema.isMaxLength(ACTIVE_PROMPT_SKILL_DESCRIPTION_MAX_CHARS)),
  ),
  body: Schema.String.check(Schema.isMaxLength(ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES)),
});
export type ActivePromptCreateSkillInput = typeof ActivePromptCreateSkillInput.Type;

export const ActivePromptCreateSkillResult = Schema.Struct({
  /** The name the skill was created and is discovered under; pin this one. */
  name: Schema.String,
  filePath: Schema.String,
  scope: ActivePromptSkillScope,
  /** False when the provider did not list the new skill on a fresh scan, so a pin would not apply yet. */
  discovered: Schema.Boolean,
});
export type ActivePromptCreateSkillResult = typeof ActivePromptCreateSkillResult.Type;

export const ActivePromptDeleteSkillInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  cwd: Schema.NullOr(TrimmedNonEmptyString),
  skillName: ActivePromptSkillName,
  /** The `fileId` the user confirmed; without it, the current file is deleted. */
  expectedFileId: Schema.optionalKey(Schema.String),
  /** The `revision` the user confirmed; without it, in-place content edits are not checked. */
  expectedRevision: Schema.optionalKey(Schema.String),
});
export type ActivePromptDeleteSkillInput = typeof ActivePromptDeleteSkillInput.Type;

export const ActivePromptDeleteSkillResult = Schema.Struct({
  deleted: Schema.Boolean,
  filePath: Schema.String,
  /**
   * Whether an enabled provider on the environment still lists the name after the delete:
   * `unknown` while a list is unread, so a pin is kept. Absent from older servers.
   */
  remaining: Schema.optionalKey(Schema.Literals(["some", "none", "unknown"])),
});
export type ActivePromptDeleteSkillResult = typeof ActivePromptDeleteSkillResult.Type;

export class ActivePromptSkillError extends Schema.TaggedError<ActivePromptSkillError>()(
  "ActivePromptSkillError",
  {
    code: Schema.Literals([
      "not_found",
      "not_editable",
      "already_exists",
      "invalid_name",
      "missing_workspace",
      "unsupported",
      "conflict",
      "too_large",
      "io_error",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const activePromptSkillKey = (name: string) => name.trim().toLowerCase();

/**
 * The skills a pin can resolve to, keyed by normalized name: disabled skills drop out first, then
 * the first listed skill of a name wins. Server and clients both resolve pins through this.
 */
export function activePromptSkillsByName<
  Skill extends { readonly name: string; readonly enabled: boolean },
>(skills: ReadonlyArray<Skill>): ReadonlyMap<string, Skill> {
  const byName = new Map<string, Skill>();
  for (const skill of skills) {
    const key = activePromptSkillKey(skill.name);
    if (skill.enabled && !byName.has(key)) byName.set(key, skill);
  }
  return byName;
}

/**
 * Where a skill copy lives as the catalog shows and resolves it: inside the folder asked about, a
 * personal folder, a provider's own system or managed set, or no readable file (a name only the
 * agent can resolve, such as `omp:skill:` or `acp://skill/`).
 */
export const ActivePromptCatalogCopyScope = Schema.Literals([
  "project",
  "personal",
  "system",
  "other",
]);
export type ActivePromptCatalogCopyScope = typeof ActivePromptCatalogCopyScope.Type;

/** How one provider instance lists a copy: its own name, locator and on/off state. */
export const ActivePromptCatalogListing = Schema.Struct({
  instanceId: ProviderInstanceId,
  /** The name the provider lists it under, which a turn delivers it as. */
  name: TrimmedNonEmptyString,
  /** The provider's locator: the file, its folder, or a synthetic locator. */
  path: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
});
export type ActivePromptCatalogListing = typeof ActivePromptCatalogListing.Type;

/**
 * One physical skill file, or one synthetic locator, with every instance listing it under this
 * name. `origin` leaves room for other sources.
 */
export const ActivePromptCatalogProviderCopy = Schema.Struct({
  origin: Schema.Literal("provider"),
  /** Stable for the file across listings and requests; clients select copies by it. */
  id: TrimmedNonEmptyString,
  path: TrimmedNonEmptyString,
  scope: ActivePromptCatalogCopyScope,
  managed: Schema.optionalKey(ActivePromptManagedSkillKind),
  /** Some instance lists it enabled. */
  enabled: Schema.Boolean,
  description: Schema.optionalKey(TrimmedNonEmptyString),
  /** Every enabled instance listing this file, in registry order. */
  instanceIds: Schema.Array(ProviderInstanceId),
  listings: Schema.Array(ActivePromptCatalogListing),
});
export type ActivePromptCatalogProviderCopy = typeof ActivePromptCatalogProviderCopy.Type;

export const ActivePromptCatalogCopy = ActivePromptCatalogProviderCopy;
export type ActivePromptCatalogCopy = typeof ActivePromptCatalogCopy.Type;

/** One skill name on the environment with every copy of it, in the order a pin resolves them. */
export const ActivePromptCatalogSkill = Schema.Struct({
  name: TrimmedNonEmptyString,
  copies: ForwardCompatibleArray(ActivePromptCatalogCopy),
});
export type ActivePromptCatalogSkill = typeof ActivePromptCatalogSkill.Type;

/**
 * How current an instance's skill list for the folder is, apart from its models and commands.
 * `ready`: read and current. `stale`: the last refresh failed, so the list held before is shown.
 * `pending`: still reading when the answer was due; what it listed before is included. `failed`:
 * no list could be read. `unsupported`: the driver discovers no skills.
 */
export const ActivePromptCatalogInstanceStatus = Schema.Literals([
  "ready",
  "stale",
  "pending",
  "failed",
  "unsupported",
]);
export type ActivePromptCatalogInstanceStatus = typeof ActivePromptCatalogInstanceStatus.Type;

export const ActivePromptCatalogInstance = Schema.Struct({
  instanceId: ProviderInstanceId,
  status: ActivePromptCatalogInstanceStatus,
  /** Milliseconds until an open manager should ask again for a settling list. */
  retryAfterMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
});
export type ActivePromptCatalogInstance = typeof ActivePromptCatalogInstance.Type;

export const ActivePromptListSkillsInput = Schema.Struct({
  /** The folder whose project skills join the machine ones; null for machine skills only. */
  cwd: Schema.NullOr(TrimmedNonEmptyString),
  /** Reads every enabled instance's list again, once, instead of the lists held. */
  refresh: Schema.optionalKey(Schema.Boolean),
  /** Gives discoveries returned as pending by the first request time to finish. */
  waitForPending: Schema.optionalKey(Schema.Boolean),
});
export type ActivePromptListSkillsInput = typeof ActivePromptListSkillsInput.Type;

export const ActivePromptListSkillsResult = Schema.Struct({
  skills: Schema.Array(ActivePromptCatalogSkill),
  instances: ForwardCompatibleArray(ActivePromptCatalogInstance),
});
export type ActivePromptListSkillsResult = typeof ActivePromptListSkillsResult.Type;

const PROJECT_SKILL_SCOPES = new Set(["repo", "repository", "project", "workspace", "local"]);
const SYSTEM_SKILL_SCOPES = new Set(["system", "admin", "managed"]);

export function isActivePromptProjectScope(scope: string | undefined): boolean {
  return PROJECT_SKILL_SCOPES.has(scope?.trim().toLowerCase() ?? "");
}

/** A local file path, as opposed to a provider's synthetic skill locator. */
function isActivePromptSkillFilePath(value: string): boolean {
  return /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(value);
}

function isWithinFolder(filePath: string, folder: string): boolean {
  const file = filePath.replaceAll("\\", "/");
  const root = folder.replaceAll("\\", "/").replace(/\/+$/, "");
  return root.length > 0 && (file === root || file.startsWith(`${root}/`));
}

/** A file locator as its skill file: a skill folder stands for the `SKILL.md` inside it. */
function activePromptSkillFileLocator(locator: string): string {
  if (!isActivePromptSkillFilePath(locator)) return locator;
  const trimmed = locator.replace(/[\\/]+$/, "");
  return /\.md$/i.test(trimmed) ? trimmed : `${trimmed}/SKILL.md`;
}

/**
 * A copy identity from the locator alone, for clients and as the server's fallback: the server
 * resolves links and folders on disk so aliases of one file share it.
 */
export function activePromptLexicalCopyId(locator: string): string {
  return isActivePromptSkillFilePath(locator)
    ? `file:${activePromptSkillFileLocator(locator)}`
    : `locator:${locator}`;
}

export function activePromptCatalogCopyScope(
  skill: { readonly path: string; readonly scope?: string | undefined },
  cwd: string | null,
): ActivePromptCatalogCopyScope {
  if (!isActivePromptSkillFilePath(skill.path)) return "other";
  const scope = skill.scope?.trim().toLowerCase();
  if (scope !== undefined && PROJECT_SKILL_SCOPES.has(scope)) return "project";
  if (scope !== undefined && SYSTEM_SKILL_SCOPES.has(scope)) return "system";
  if (cwd !== null && isWithinFolder(skill.path, cwd)) return "project";
  return "personal";
}

/** A repository never outranks a skill the user keeps in a personal folder. */
const COPY_SCOPE_RANK: Record<ActivePromptCatalogCopyScope, number> = {
  personal: 0,
  project: 1,
  system: 2,
  other: 3,
};

export interface ActivePromptCatalogListedSkill {
  readonly name: string;
  readonly path: string;
  readonly scope?: string | undefined;
  readonly managed?: ActivePromptManagedSkillKind | undefined;
  readonly enabled: boolean;
  readonly description?: string | undefined;
  readonly shortDescription?: string | undefined;
}

export function activePromptManagedSkillKind(
  skill: Pick<ActivePromptCatalogListedSkill, "scope" | "managed">,
): ActivePromptManagedSkillKind | undefined {
  if (skill.managed !== undefined) return skill.managed;
  switch (skill.scope?.trim().toLowerCase()) {
    case "plugin":
      return "plugin";
    case "system":
    case "bundled":
    case "admin":
    case "managed":
    case "account-synced":
    case "trash":
      return "builtIn";
    default:
      return undefined;
  }
}

export interface ActivePromptCatalogInstanceList<
  Skill extends ActivePromptCatalogListedSkill = ActivePromptCatalogListedSkill,
> {
  readonly instanceId: ProviderInstanceId;
  readonly status: ActivePromptCatalogInstanceStatus;
  readonly skills: ReadonlyArray<Skill>;
  readonly retryAfterMs?: number;
}

/**
 * Merges each instance's list into one entry per skill name, matched as pins are. Each instance
 * contributes the listing its own pin would resolve to (else its first disabled one), and listings
 * of one file, by `copyId`, share one copy. Copies are ordered personal, project, system, then
 * other, and within a scope by the first instance listing them, in the order `lists` gives.
 */
export function mergeActivePromptCatalog<Skill extends ActivePromptCatalogListedSkill>(
  lists: ReadonlyArray<ActivePromptCatalogInstanceList<Skill>>,
  cwd: string | null,
  copyId: (skill: Skill) => string = (skill) => activePromptLexicalCopyId(skill.path),
): ActivePromptListSkillsResult {
  type Draft = Omit<
    ActivePromptCatalogProviderCopy,
    "instanceIds" | "listings" | "enabled" | "managed"
  > & {
    enabled: boolean;
    managed?: ActivePromptManagedSkillKind;
    readonly instanceIds: Array<ProviderInstanceId>;
    readonly listings: Array<ActivePromptCatalogListing>;
    readonly rank: number;
  };
  const entries = new Map<string, { name: string; copies: Map<string, Draft> }>();
  lists.forEach((list, listIndex) => {
    const chosen = new Map(activePromptSkillsByName(list.skills));
    for (const skill of list.skills) {
      const key = activePromptSkillKey(skill.name);
      if (!chosen.has(key)) chosen.set(key, skill);
    }
    for (const [key, skill] of chosen) {
      const entry = entries.get(key) ?? { name: skill.name.trim(), copies: new Map() };
      entries.set(key, entry);
      const id = copyId(skill);
      const managed = activePromptManagedSkillKind(skill);
      const listing = {
        instanceId: list.instanceId,
        name: skill.name.trim(),
        path: skill.path,
        enabled: skill.enabled,
      };
      const existing = entry.copies.get(id);
      if (existing !== undefined) {
        existing.instanceIds.push(list.instanceId);
        existing.listings.push(listing);
        existing.enabled ||= skill.enabled;
        if (managed !== undefined) existing.managed ??= managed;
        continue;
      }
      const description = (skill.shortDescription ?? skill.description)?.trim();
      const scope = activePromptCatalogCopyScope(skill, cwd);
      entry.copies.set(id, {
        origin: "provider",
        id,
        path: activePromptSkillFileLocator(skill.path),
        scope,
        ...(managed === undefined ? {} : { managed }),
        enabled: skill.enabled,
        ...(description ? { description } : {}),
        instanceIds: [list.instanceId],
        listings: [listing],
        rank: COPY_SCOPE_RANK[scope] * lists.length + listIndex,
      });
    }
  });
  const skills = [...entries.values()]
    .map((entry) => ({
      name: entry.name,
      copies: [...entry.copies.values()]
        .sort((left, right) => left.rank - right.rank)
        .map(({ rank: _rank, ...copy }) => copy),
    }))
    .sort((left, right) => left.name.localeCompare(right.name, "en", { sensitivity: "base" }));
  return {
    skills,
    instances: lists.map(({ skills: _skills, ...instance }) => instance),
  };
}

/** The listing a copy is read and delivered through: `preferred`'s when it lists it enabled. */
export function activePromptCopyListing(
  copy: Pick<ActivePromptCatalogCopy, "listings">,
  preferred: ProviderInstanceId | null | undefined,
): ActivePromptCatalogListing | undefined {
  return (
    copy.listings.find((listing) => listing.enabled && listing.instanceId === preferred) ??
    copy.listings.find((listing) => listing.enabled) ??
    copy.listings.find((listing) => listing.instanceId === preferred) ??
    copy.listings[0]
  );
}

/**
 * The copies a pin of this skill can deliver on a turn of `instanceId`, in the order T3 tries them:
 * the instance's own enabled copy, then other enabled copies with a local file, personal before
 * project before system. A copy the instance lists without a file is the agent's to read, and one
 * it lists only disabled stays off, so nothing else is tried for either.
 */
export function activePromptCatalogDeliveryOrder(
  skill: Pick<ActivePromptCatalogSkill, "copies">,
  instanceId: ProviderInstanceId | null,
): ReadonlyArray<ActivePromptCatalogCopy> {
  const ownListing = (copy: ActivePromptCatalogCopy) =>
    instanceId === null
      ? undefined
      : copy.listings.find((listing) => listing.instanceId === instanceId);
  const listed = skill.copies.filter((copy) => ownListing(copy) !== undefined);
  const own = listed.find((copy) => ownListing(copy)?.enabled === true);
  if (own === undefined && listed.length > 0) return [];
  if (own !== undefined && !isActivePromptSkillFilePath(own.path)) return [own];
  const others = skill.copies.filter(
    (copy) =>
      copy !== own &&
      isActivePromptSkillFilePath(copy.path) &&
      copy.listings.some((listing) => listing.enabled && listing.instanceId !== instanceId),
  );
  return own === undefined ? others : [own, ...others];
}

const PinList = ActivePromptSkillNames;
export const ProjectHarnessPinsLock = Schema.Struct({
  path: Schema.Literals(["activePromptsEnabled", "defaultActivePromptSkills"]),
  organization: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
});
export type ProjectHarnessPinsLock = typeof ProjectHarnessPinsLock.Type;
export const GetProjectHarnessPinsInput = Schema.Struct({
  projectId: ProjectId,
  afterDriver: Schema.optionalKey(ProviderDriverKind),
});
export type GetProjectHarnessPinsInput = typeof GetProjectHarnessPinsInput.Type;
export const ProjectHarnessPinsView = Schema.Struct({
  projectId: ProjectId,
  entries: Schema.Array(
    Schema.Struct({
      driver: ProviderDriverKind,
      skillNames: PinList,
    }),
  ).check(Schema.isMaxLength(32)),
  nextDriver: Schema.NullOr(ProviderDriverKind),
  lockedByPolicy: Schema.NullOr(ProjectHarnessPinsLock),
});
export type ProjectHarnessPinsView = typeof ProjectHarnessPinsView.Type;
export const SetProjectHarnessPinsInput = Schema.Struct({
  projectId: ProjectId,
  driver: ProviderDriverKind,
  skillNames: Schema.NullOr(PinList),
  expectedOverride: Schema.NullOr(PinList),
});
export type SetProjectHarnessPinsInput = typeof SetProjectHarnessPinsInput.Type;
export const SetProjectHarnessPinsResult = Schema.Struct({
  projectId: ProjectId,
  driver: ProviderDriverKind,
  configuredOverride: Schema.NullOr(PinList),
  effectiveOverride: Schema.NullOr(PinList),
});
export type SetProjectHarnessPinsResult = typeof SetProjectHarnessPinsResult.Type;
export class ProjectHarnessPinsError extends Schema.TaggedError<ProjectHarnessPinsError>()(
  "ProjectHarnessPinsError",
  {
    reason: Schema.Literals([
      "project-unavailable",
      "unsupported-driver",
      "conflict",
      "policy-locked",
      "paused-add",
      "settings-unavailable",
    ]),
    lockedByPolicy: Schema.NullOr(ProjectHarnessPinsLock),
  },
) {
  override get message(): string {
    return "Project harness pins could not be read or updated.";
  }
}

export interface EffectiveActivePromptSkillsInput {
  readonly enabled: boolean;
  readonly thread?: readonly string[] | undefined;
  readonly driver?: readonly string[] | undefined;
  readonly project?: readonly string[] | undefined;
  readonly projectFile?: readonly string[] | undefined;
  readonly environment?: readonly string[] | undefined;
}
export interface EffectiveActivePromptSkills {
  readonly source: "thread" | "driver" | "project" | "environment" | "none";
  readonly configured: readonly string[];
  readonly effective: readonly string[];
}
export function resolveEffectiveActivePromptSkills(
  input: EffectiveActivePromptSkillsInput,
): EffectiveActivePromptSkills {
  const project = input.project ?? input.projectFile;
  const source =
    input.thread !== undefined
      ? "thread"
      : input.driver !== undefined
        ? "driver"
        : project !== undefined
          ? "project"
          : input.environment !== undefined
            ? "environment"
            : "none";
  const configured = input.thread ?? input.driver ?? project ?? input.environment ?? [];
  return { source, configured, effective: input.enabled ? configured : [] };
}
