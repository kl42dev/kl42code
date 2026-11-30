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

const foldPath = (value: string) => value.normalize("NFKC").toLowerCase();

const fail = (
  reason: LibrarySkillMaterializationPlanFailureReason,
  detail: string,
): LibrarySkillMaterializationPlanResult => ({ ok: false, reason, detail });

/**
 * Plans the exact, rebased file tree and deterministic tree digest for materializing one verified
 * skill component. Pure: reads no files and writes nothing.
 */
export function planSkillMaterialization(input: {
  readonly revision: LibraryPackageRevision;
  readonly componentId: LibraryComponentId;
  readonly skillMdText: string;
}): LibrarySkillMaterializationPlanResult {
  const { revision, componentId, skillMdText } = input;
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
  const manifestById = new Map(
    revision.manifest.components.map((component) => [component.id, component]),
  );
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
  const hasSecrets = (id: LibraryComponentId) => {
    const resolved = byId.get(id);
    const declared = manifestById.get(id);
    return (
      (resolved?.requiredSecrets.length ?? 0) > 0 || (declared?.requires?.secrets?.length ?? 0) > 0
    );
  };

  if (hasSecrets(component.id)) {
    return fail("unsupported-layout", "Skill component requires secrets.");
  }

  // Walk both resolved closure and manifest dependsOn so synthetic revisions cannot bypass checks.
  const closureIds = new Set<LibraryComponentId>();
  const pending: Array<LibraryComponentId> = [
    ...component.closure,
    ...(manifestById.get(component.id)?.dependsOn ?? []),
  ];
  while (pending.length > 0) {
    const memberId = pending.pop()!;
    if (closureIds.has(memberId)) continue;
    closureIds.add(memberId);
    const resolved = byId.get(memberId);
    if (resolved !== undefined) pending.push(...resolved.closure);
    const declared = manifestById.get(memberId);
    if (declared?.dependsOn !== undefined) pending.push(...declared.dependsOn);
  }

  for (const memberId of closureIds) {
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
    if (hasSecrets(memberId)) {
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
    if (hasSecrets(other.id)) {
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

  const seenEntries = new Map<string, { readonly path: string; readonly directory: boolean }>();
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

    for (let index = 0; index < segments.length - 1; index += 1) {
      const parent = segments.slice(0, index + 1).join("/");
      const parentKey = foldPath(parent);
      const previous = seenEntries.get(parentKey);
      if (previous !== undefined && (!previous.directory || previous.path !== parent)) {
        return fail("unsafe-path", "Case or file/directory collision inside skill tree.");
      }
      if (previous === undefined) {
        seenEntries.set(parentKey, { path: parent, directory: true });
      }
    }

    const fileKey = foldPath(relativePath);
    const previous = seenEntries.get(fileKey);
    if (previous !== undefined) {
      return fail("unsafe-path", "Duplicate or colliding file path inside skill tree.");
    }
    seenEntries.set(fileKey, { path: relativePath, directory: false });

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

  const frontmatter = parseFrontmatter(skillMdText);
  if (!frontmatter.ok) {
    return fail("unsupported-layout", "SKILL.md frontmatter is missing or invalid YAML.");
  }
  if ("hooks" in frontmatter.fields) {
    return fail("unsupported-layout", "SKILL.md contains disallowed embedded hooks.");
  }

  const tuples = selected.map(({ relativePath, descriptor }) => [
    relativePath,
    descriptor.sha256,
    descriptor.size,
    descriptor.executable,
  ]);
  const treeDigest = sha256Digest(JSON.stringify(tuples));

  return {
    ok: true,
    plan: {
      ref: {
        packageId: revision.packageId,
        revisionId: revision.revisionId,
        componentId,
      },
      files: selected,
      treeDigest,
      fileCount: selected.length,
      totalBytes,
    },
  };
}
