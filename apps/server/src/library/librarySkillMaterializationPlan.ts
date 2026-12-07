import {
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
  isLibrarySensitiveFileName,
  isPortablePackagePath,
  type LibraryContentDigest,
  type LibraryPackageRevision,
  type LibraryRevisionFile,
} from "@t3tools/contracts/library";
import * as Schema from "effect/Schema";

import { parseFrontmatter } from "./libraryProjectionPlan.ts";
import { sha256Digest } from "./libraryRevision.ts";

export interface LibraryMaterializeRef {
  readonly packageId: LibraryPackageId;
  readonly revisionId: LibraryRevisionId;
  readonly componentId: LibraryComponentId;
}

export interface LibrarySkillMaterializationFile {
  readonly relativePath: string;
  readonly descriptor: LibraryRevisionFile;
}

export interface LibrarySkillMaterializationPlan {
  readonly ref: LibraryMaterializeRef;
  readonly files: ReadonlyArray<LibrarySkillMaterializationFile>;
  readonly entryPaths: ReadonlyArray<string>;
  readonly treeDigest: LibraryContentDigest;
  readonly fileCount: number;
  readonly totalBytes: number;
}

export type LibrarySkillMaterializationPlanFailureReason =
  | "component-not-found"
  | "not-skill"
  | "unsupported-layout"
  | "unsafe-path"
  | "limit";

export type LibrarySkillMaterializationPlanResult =
  | { readonly ok: true; readonly plan: LibrarySkillMaterializationPlan }
  | {
      readonly ok: false;
      readonly reason: LibrarySkillMaterializationPlanFailureReason;
      readonly detail: string;
    };

export const SKILL_MATERIALIZATION_LIMITS = {
  maxDepth: 16,
  maxFiles: 512,
  maxFileBytes: 8 * 1024 * 1024,
  maxTotalBytes: 32 * 1024 * 1024,
} as const;

// Provider config/plugin directories and activation manifests disallowed anywhere inside a
// materialized skill tree. Ordinary support folder names (bin, commands, hooks, prompts, rules,
// tools, agents, extensions, monitors) remain allowed inside a skill directory.
export const REJECTED_SKILL_ACTIVATION_SEGMENTS: ReadonlySet<string> = new Set([
  ".agents",
  ".claude",
  ".claude-plugin",
  ".codex",
  ".codex-plugin",
  ".cursor",
  ".cursor-plugin",
  ".gemini",
  ".omp",
  ".omp-plugin",
  ".app.json",
  "plugin.json",
  "marketplace.json",
  "settings.json",
  "t3-package.json",
  "t3-mcp.json",
  "mcp.json",
  ".mcp.json",
  "mcp.yaml",
  "mcp.yml",
  ".mcp.yaml",
  ".mcp.yml",
  ...["lsp", "dap"].flatMap((base) =>
    ["json", "yaml", "yml"].flatMap((extension) => [
      `${base}.${extension}`,
      `.${base}.${extension}`,
    ]),
  ),
]);

const isPackageId = Schema.is(LibraryPackageId);
const isRevisionId = Schema.is(LibraryRevisionId);
const isComponentId = Schema.is(LibraryComponentId);
const SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/;

const compareCodeUnits = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

export function digestSkillFileDescriptors(
  files: ReadonlyArray<
    readonly [path: string, sha256: LibraryContentDigest, size: number, executable: boolean]
  >,
): LibraryContentDigest {
  return sha256Digest(JSON.stringify(files.toSorted((a, b) => compareCodeUnits(a[0], b[0]))));
}

/**
 * Sibling-name fold shared by Copy planning, Copy packet staging, tree capture and the archive
 * codec. Lowercasing alone misses names APFS treats as one entry (sharp s and "ss", final sigma).
 */
export function foldSkillTreeEntryName(name: string): string {
  return name.normalize("NFKC").toLowerCase().toUpperCase().normalize("NFKC").toLowerCase();
}

export interface SkillTreeSiblingCollision {
  readonly parentPath: string;
  readonly existingName: string;
  readonly collidingName: string;
  readonly foldedKey: string;
}

export function createSkillTreeSiblingNameValidator(): {
  readonly register: (parentPath: string, name: string) => SkillTreeSiblingCollision | null;
} {
  const byParent = new Map<string, Map<string, string>>();
  return {
    register(parentPath: string, name: string): SkillTreeSiblingCollision | null {
      let siblings = byParent.get(parentPath);
      if (siblings === undefined) {
        siblings = new Map<string, string>();
        byParent.set(parentPath, siblings);
      }
      const foldedKey = foldSkillTreeEntryName(name);
      const existingName = siblings.get(foldedKey);
      if (existingName !== undefined && existingName !== name) {
        return { parentPath, existingName, collidingName: name, foldedKey };
      }
      siblings.set(foldedKey, name);
      return null;
    },
  };
}

const foldPath = foldSkillTreeEntryName;

const fail = (
  reason: LibrarySkillMaterializationPlanFailureReason,
  detail: string,
): LibrarySkillMaterializationPlanResult => ({ ok: false, reason, detail });

/**
 * Plans the exact, rebased file tree and deterministic tree digest for materializing one verified
 * skill component from revision descriptors alone. Pure: reads no member bytes and writes nothing.
 */
export function planSkillMaterializationDescriptors(input: {
  readonly revision: LibraryPackageRevision;
  readonly componentId: LibraryComponentId;
}): LibrarySkillMaterializationPlanResult {
  const { revision, componentId } = input;
  if (!isPackageId(revision.packageId) || !isRevisionId(revision.revisionId)) {
    return fail("unsafe-path", "Revision identity is not a portable identifier.");
  }
  if (!isComponentId(componentId)) {
    return fail("unsafe-path", "Component id is not a portable identifier.");
  }
  if (revision.manifest.packageId !== revision.packageId) {
    return fail("unsupported-layout", "Revision manifest packageId does not match revision.");
  }

  const byId = new Map(revision.components.map((component) => [component.id, component]));
  const component = byId.get(componentId);
  if (component === undefined) {
    return fail("component-not-found", `Component '${componentId}' is not in this revision.`);
  }
  if (component.kind !== "skill") {
    return fail("not-skill", `Component '${componentId}' has kind '${component.kind}'.`);
  }
  if (!isPortablePackagePath(component.path)) {
    return fail("unsafe-path", "Skill component path is not a portable package path.");
  }

  const skillPrefix = `${component.path}/`;
  const isInsideSkillDir = (candidatePath: string) =>
    candidatePath === component.path || candidatePath.startsWith(skillPrefix);

  if (component.requiredSecrets.length > 0) {
    return fail("unsupported-layout", "Skill component requires secrets.");
  }

  for (const memberId of component.closure) {
    if (memberId === component.id) continue;
    const member = byId.get(memberId);
    if (member === undefined) {
      return fail("unsupported-layout", `Dependency '${memberId}' is missing from revision.`);
    }
    if (member.kind !== "support") {
      return fail(
        "unsupported-layout",
        `Skill closure includes non-support dependency '${memberId}' (${member.kind}).`,
      );
    }
    if (member.requiredSecrets.length > 0) {
      return fail("unsupported-layout", `Support dependency '${memberId}' requires secrets.`);
    }
    if (!isPortablePackagePath(member.path)) {
      return fail("unsafe-path", `Dependency '${memberId}' has a non-portable path.`);
    }
    if (!isInsideSkillDir(member.path)) {
      return fail(
        "unsupported-layout",
        `Support dependency '${memberId}' is outside the skill directory.`,
      );
    }
  }

  // Reject any other non-support or secret-requiring component embedded inside the skill directory,
  // even when not listed in dependsOn, because the skill directory is rebased intact.
  const foldedComponentPath = foldPath(component.path);
  const foldedPrefix = `${foldedComponentPath}/`;
  for (const other of revision.components) {
    if (other.id === component.id) continue;
    const foldedOther = foldPath(other.path);
    if (foldedOther !== foldedComponentPath && !foldedOther.startsWith(foldedPrefix)) continue;
    if (other.kind !== "support") {
      return fail(
        "unsupported-layout",
        `Skill directory contains embedded ${other.kind} component '${other.id}'.`,
      );
    }
    if (other.requiredSecrets.length > 0) {
      return fail(
        "unsupported-layout",
        `Skill directory contains embedded support component '${other.id}' requiring secrets.`,
      );
    }
  }

  const selected: Array<LibrarySkillMaterializationFile> = [];
  for (const descriptor of revision.files) {
    if (!isPortablePackagePath(descriptor.path)) {
      if (
        descriptor.path === component.path ||
        descriptor.path.startsWith(skillPrefix) ||
        foldPath(descriptor.path) === foldedComponentPath ||
        foldPath(descriptor.path).startsWith(foldedPrefix)
      ) {
        return fail("unsafe-path", "Skill file path is not a portable package path.");
      }
      continue;
    }
    const folded = foldPath(descriptor.path);
    if (descriptor.path === component.path || folded === foldedComponentPath) {
      return fail("unsafe-path", "A file collides with the skill root directory.");
    }
    if (descriptor.path.startsWith(skillPrefix)) {
      selected.push({
        relativePath: descriptor.path.slice(skillPrefix.length),
        descriptor,
      });
      continue;
    }
    if (folded.startsWith(foldedPrefix)) {
      return fail("unsafe-path", "A file path collides case-insensitively with the skill root.");
    }
  }

  selected.sort((left, right) => compareCodeUnits(left.relativePath, right.relativePath));

  if (selected.length > SKILL_MATERIALIZATION_LIMITS.maxFiles) {
    return fail(
      "limit",
      `Skill contains ${selected.length} files, exceeding the ${SKILL_MATERIALIZATION_LIMITS.maxFiles} file limit.`,
    );
  }

  const seenEntries = new Map<string, { readonly directory: boolean }>();
  const siblingValidator = createSkillTreeSiblingNameValidator();
  let hasRootSkillMd = false;
  let totalBytes = 0;

  for (const { relativePath, descriptor } of selected) {
    if (!isPortablePackagePath(relativePath)) {
      return fail("unsafe-path", "Rebased skill entry path is not portable.");
    }
    if (
      !SHA256_PATTERN.test(descriptor.sha256) ||
      !Number.isSafeInteger(descriptor.size) ||
      descriptor.size < 0
    ) {
      return fail("unsafe-path", "Skill file descriptor has invalid digest or size.");
    }

    const segments = relativePath.split("/");
    for (const segment of segments) {
      if (REJECTED_SKILL_ACTIVATION_SEGMENTS.has(segment.toLowerCase())) {
        return fail("unsafe-path", `Disallowed activation/config path segment '${segment}'.`);
      }
    }

    const basename = segments.at(-1)!;
    if (isLibrarySensitiveFileName(basename)) {
      return fail("unsafe-path", `Sensitive file name '${basename}' is disallowed.`);
    }
    if (relativePath === "SKILL.md") {
      hasRootSkillMd = true;
    } else if (
      segments.length > 1 &&
      segments.some((segment) => segment.toLowerCase() === "skill.md")
    ) {
      return fail("unsafe-path", "Nested SKILL.md inside a skill tree is disallowed.");
    }

    let parentPath = "";
    for (let index = 0; index < segments.length - 1; index += 1) {
      const segment = segments[index]!;
      if (siblingValidator.register(parentPath, segment) !== null) {
        return fail("unsafe-path", "Case or file/directory collision inside skill tree.");
      }
      const dirPath = parentPath === "" ? segment : `${parentPath}/${segment}`;
      const previous = seenEntries.get(dirPath);
      if (previous !== undefined && !previous.directory) {
        return fail("unsafe-path", "Case or file/directory collision inside skill tree.");
      }
      if (previous === undefined) {
        seenEntries.set(dirPath, { directory: true });
      }
      parentPath = dirPath;
    }

    if (siblingValidator.register(parentPath, basename) !== null) {
      return fail("unsafe-path", "Duplicate or colliding file path inside skill tree.");
    }
    if (seenEntries.has(relativePath)) {
      return fail("unsafe-path", "Duplicate or colliding file path inside skill tree.");
    }
    seenEntries.set(relativePath, { directory: false });

    const depth = segments.length - 1;
    if (depth > SKILL_MATERIALIZATION_LIMITS.maxDepth) {
      return fail(
        "limit",
        `Skill nesting depth ${depth} exceeds the ${SKILL_MATERIALIZATION_LIMITS.maxDepth} directory limit.`,
      );
    }
    if (descriptor.size > SKILL_MATERIALIZATION_LIMITS.maxFileBytes) {
      return fail(
        "limit",
        `File '${relativePath}' exceeds the ${SKILL_MATERIALIZATION_LIMITS.maxFileBytes} byte limit.`,
      );
    }
    totalBytes += descriptor.size;
    if (totalBytes > SKILL_MATERIALIZATION_LIMITS.maxTotalBytes) {
      return fail(
        "limit",
        `Skill payload exceeds the ${SKILL_MATERIALIZATION_LIMITS.maxTotalBytes} byte total limit.`,
      );
    }
  }

  if (!hasRootSkillMd) {
    return fail("unsupported-layout", "Skill directory is missing root SKILL.md.");
  }

  const treeDigest = digestSkillFileDescriptors(
    selected.map(({ relativePath, descriptor }) => [
      relativePath,
      descriptor.sha256,
      descriptor.size,
      descriptor.executable,
    ]),
  );

  return {
    ok: true,
    plan: {
      ref: {
        packageId: revision.packageId,
        revisionId: revision.revisionId,
        componentId,
      },
      files: selected,
      entryPaths: ["", ...seenEntries.keys()],
      treeDigest,
      fileCount: selected.length,
      totalBytes,
    },
  };
}

/**
 * Plans the exact, rebased file tree and deterministic tree digest for materializing one verified
 * skill component. Pure: reads no files and writes nothing.
 */
export function planSkillMaterialization(input: {
  readonly revision: LibraryPackageRevision;
  readonly componentId: LibraryComponentId;
  readonly skillMdText: string;
}): LibrarySkillMaterializationPlanResult {
  const planned = planSkillMaterializationDescriptors({
    revision: input.revision,
    componentId: input.componentId,
  });
  if (!planned.ok) {
    return planned;
  }

  const frontmatter = parseFrontmatter(input.skillMdText);
  if (!frontmatter.ok) {
    return fail("unsupported-layout", "SKILL.md frontmatter is missing or invalid YAML.");
  }
  if ("hooks" in frontmatter.fields) {
    return fail("unsupported-layout", "SKILL.md contains disallowed embedded hooks.");
  }

  return planned;
}
