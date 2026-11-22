import {
  LIBRARY_PACKAGE_MANIFEST_FILE,
  LibraryComponentId,
  LibraryPackageId,
  LibraryPackageManifest,
  type LibraryGithubSource,
  type LibraryManifestComponent,
  type LibraryPackageRevision,
} from "@t3tools/contracts/library";
import {
  LIBRARY_SOURCE_NOTICE_MAX_PATHS,
  LibrarySourceNoticeCode,
  type LibrarySourceCompatibility,
  type LibrarySourceNotice,
} from "@t3tools/contracts/librarySource";
import * as Schema from "effect/Schema";

import type { LibrarySourceFile } from "./PackageLibrary.ts";
import {
  parseFrontmatter,
  planLibraryProjection,
  RESERVED_ROOT_ENTRIES,
} from "./libraryProjectionPlan.ts";
import { sha256Digest } from "./libraryRevision.ts";
import { resolveSelection } from "./librarySelection.ts";

// Pure: turns a remote subtree's files into package files plus review notices. Nothing here
// reads the network or the store, and nothing in a source is executed or rewritten; a generated
// `t3-package.json` is added beside the original bytes only when the author shipped none.

export interface LibrarySourceEntry {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly executable: boolean;
}

export type LibrarySourceInference =
  | {
      readonly ok: true;
      readonly files: ReadonlyArray<LibrarySourceFile>;
      readonly manifest: "declared" | "generated";
      readonly notices: ReadonlyArray<LibrarySourceNotice>;
    }
  | { readonly ok: false; readonly reason: "layout-mismatch" | "no-components" | "too-many" };

const CLAUDE_MANIFEST = ".claude-plugin/plugin.json";
// Author metadata a generated manifest may borrow, most specific first. Never executed.
const METADATA_FILES = ["plugin.json", ".cursor-plugin/plugin.json", CLAUDE_MANIFEST];
const METADATA_ROOTS = new Set([
  "plugin.json",
  ".claude-plugin",
  ".cursor-plugin",
  ".codex-plugin",
]);
const CONSUMED_ROOTS = new Set(["skills", "agents", "hooks", "automations"]);
const SCRIPT_EXTENSION = /\.(?:sh|bash|zsh|fish|py|js|mjs|cjs|ts|mts|cts|rb|pl|ps1|bat|cmd|exe)$/i;
// The relative form pstack and similar packages use to point at a sibling skill.
const SIBLING_REFERENCE = /\.\.\/([a-z0-9]+(?:[._-][a-z0-9]+)*)\//g;
const REFERENCE_SCAN_BYTES = 1024 * 1024;
const MAX_COMPONENTS = 1024;

const isComponentId = Schema.is(LibraryComponentId);
const isPackageId = Schema.is(LibraryPackageId);
const decodeManifest = Schema.decodeUnknownOption(LibraryPackageManifest, {
  onExcessProperty: "error",
});
const utf8 = new TextDecoder("utf-8", { fatal: true });
const compareCodeUnits = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

const textOf = (bytes: Uint8Array): string | null => {
  try {
    return utf8.decode(bytes);
  } catch {
    return null;
  }
};

const slug = (value: string, max: number) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, max)
    .replace(/-+$/, "");

const trimmedText = (value: unknown, max: number) =>
  typeof value === "string" && value.trim().length > 0 && value.trim().length <= max
    ? value.trim()
    : undefined;

function readMetadata(
  entries: ReadonlyArray<LibrarySourceEntry>,
  layout: LibraryGithubSource["layout"],
) {
  const order = layout === "claude-distribution" ? [CLAUDE_MANIFEST] : METADATA_FILES;
  for (const path of order) {
    const entry = entries.find((candidate) => candidate.path === path);
    const text = entry ? textOf(entry.bytes) : null;
    if (text === null) continue;
    try {
      const json: unknown = JSON.parse(text);
      if (typeof json !== "object" || json === null || Array.isArray(json)) continue;
      const record = json as Record<string, unknown>;
      return {
        name: trimmedText(record.name, 256),
        version: trimmedText(record.version, 256),
        description: trimmedText(record.description, 4096),
        license: trimmedText(record.license, 256),
      };
    } catch {
      continue;
    }
  }
  return {};
}

export function inferLibraryPackage(input: {
  readonly entries: ReadonlyArray<LibrarySourceEntry>;
  readonly layout: LibraryGithubSource["layout"];
  /** Used when no author metadata names the package: the subtree's or repository's name. */
  readonly fallbackName: string;
}): LibrarySourceInference {
  const notices = new Map<LibrarySourceNotice["code"], Set<string>>();
  const note = (code: LibrarySourceNotice["code"], path: string) => {
    const paths = notices.get(code) ?? new Set<string>();
    paths.add(path);
    notices.set(code, paths);
  };
  let entries = input.entries;
  const has = (path: string) => entries.some((entry) => entry.path === path);

  if (input.layout === "claude-distribution") {
    if (!has(CLAUDE_MANIFEST)) return { ok: false, reason: "layout-mismatch" };
    note("claude-distribution", CLAUDE_MANIFEST);
  }

  const finish = (
    manifest: "declared" | "generated",
    extra: ReadonlyArray<LibrarySourceEntry>,
  ): LibrarySourceInference => {
    const all = [...entries, ...extra].toSorted((left, right) =>
      compareCodeUnits(left.path, right.path),
    );
    for (const entry of entries) {
      if (entry.executable || SCRIPT_EXTENSION.test(entry.path)) {
        note("executable-content", entry.path);
      }
    }
    return {
      ok: true,
      manifest,
      files: all.map(({ path, bytes, executable }) => ({
        file: { path, size: bytes.byteLength, executable, sha256: sha256Digest(bytes) },
        bytes,
      })),
      notices: LibrarySourceNoticeCode.literals.flatMap((code) => {
        const paths = notices.get(code);
        if (paths === undefined) return [];
        const sorted = [...paths].toSorted(compareCodeUnits);
        return [
          { code, paths: sorted.slice(0, LIBRARY_SOURCE_NOTICE_MAX_PATHS), count: sorted.length },
        ];
      }),
    };
  };

  if (has(LIBRARY_PACKAGE_MANIFEST_FILE)) return finish("declared", []);

  const metadata: {
    name?: string | undefined;
    version?: string | undefined;
    description?: string | undefined;
    license?: string | undefined;
  } = readMetadata(entries, input.layout);
  const rootSkill = entries.find((entry) => entry.path === "SKILL.md");
  let bareSkillsFolder = false;
  if (rootSkill !== undefined) {
    // A single skill: its directory becomes `skills/<name>`, where every harness discovers it.
    const frontmatter = parseFrontmatter(textOf(rootSkill.bytes) ?? "");
    const declared = frontmatter.ok ? frontmatter.fields.name : undefined;
    const name =
      typeof declared === "string" && isComponentId(declared)
        ? declared
        : slug(input.fallbackName, 128);
    if (!isComponentId(name)) return { ok: false, reason: "no-components" };
    entries = entries.map((entry) => ({ ...entry, path: `skills/${name}/${entry.path}` }));
    note("rerooted", `skills/${name}`);
    metadata.name ??= name;
    if (frontmatter.ok) metadata.description ??= trimmedText(frontmatter.fields.description, 4096);
  } else if (
    !entries.some((entry) => /^skills\/[^/]+\/SKILL\.md$/.test(entry.path)) &&
    entries.some((entry) => /^[^/]+\/SKILL\.md$/.test(entry.path))
  ) {
    // Shared files move with the skills so references like `../docs/x.md` keep resolving.
    entries = entries.map((entry) => ({ ...entry, path: `skills/${entry.path}` }));
    note("rerooted", "skills");
    bareSkillsFolder = true;
  }

  const components: Array<LibraryManifestComponent> = [];
  const skillIds = new Set<string>();
  for (const entry of entries) {
    const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(entry.path);
    if (match === null) continue;
    const id = match[1]!;
    if (isComponentId(id)) skillIds.add(id);
    else note("skills-skipped", `skills/${id}`);
  }
  for (const entry of entries) {
    const name = entry.path.split("/").at(-1)!.toLowerCase();
    if (name !== "skill.md") continue;
    const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(entry.path);
    if (match === null || !skillIds.has(match[1]!)) note("nested-skills", entry.path);
  }

  // Sorted so the generated manifest, and so the revision, never depends on listing order.
  const sortedPaths = entries.map((entry) => entry.path).toSorted(compareCodeUnits);
  const agents: Array<LibraryManifestComponent> = [];
  for (const path of sortedPaths) {
    const match = /^agents\/([^/]+)\.md$/i.exec(path);
    if (match === null) continue;
    const id = slug(`agent-${match[1]!}`, 128);
    if (!isComponentId(id) || agents.some((agent) => agent.id === id)) continue;
    agents.push({ id: id as LibraryComponentId, kind: "agent", path });
    note("agents-unsupported", path);
  }

  const support: Array<LibraryManifestComponent> = [];
  const addSupport = (path: string, name: string) => {
    // Support data with its own SKILL.md would be loaded as an unreviewed skill.
    if (
      entries.some(
        (entry) =>
          entry.path.startsWith(`${path}/`) &&
          entry.path.split("/").at(-1)!.toLowerCase() === "skill.md",
      )
    ) {
      return;
    }
    const id = slug(`support-${name}`, 128);
    if (!isComponentId(id) || support.some((component) => component.id === id)) return;
    support.push({ id: id as LibraryComponentId, kind: "support", path });
  };
  if (bareSkillsFolder) {
    // Below `skills/`, only folders holding SKILL.md are discovered, so nothing here is reserved.
    const shared = new Set(
      sortedPaths
        .map((path) => path.split("/")[1]!)
        .filter((name) => !skillIds.has(name) && !METADATA_ROOTS.has(name.toLowerCase())),
    );
    for (const name of shared) addSupport(`skills/${name}`, name);
  }
  const topLevel = [...new Set(sortedPaths.map((path) => path.split("/")[0]!))];
  for (const root of topLevel) {
    if (root === "hooks") {
      components.push({ id: "hooks" as LibraryComponentId, kind: "hook", path: "hooks" });
      note("hooks-unsupported", "hooks");
      continue;
    }
    if (root === "automations") note("automations-unsupported", "automations");
    if (CONSUMED_ROOTS.has(root) || METADATA_ROOTS.has(root.toLowerCase())) continue;
    if (RESERVED_ROOT_ENTRIES.has(root.toLowerCase())) {
      note("native-config-unsupported", root);
      continue;
    }
    addSupport(root, root);
  }

  // Conservative closure: every skill carries all shared support data and the siblings it names.
  const supportIds = support.map((component) => component.id);
  for (const id of [...skillIds].toSorted(compareCodeUnits)) {
    const referenced = new Set<string>();
    for (const entry of entries) {
      if (!entry.path.startsWith(`skills/${id}/`) || entry.bytes.byteLength > REFERENCE_SCAN_BYTES)
        continue;
      const text = textOf(entry.bytes);
      if (text === null) continue;
      for (const match of text.matchAll(SIBLING_REFERENCE)) {
        if (match[1] !== id && skillIds.has(match[1]!)) referenced.add(match[1]!);
      }
    }
    const dependsOn = [...supportIds, ...[...referenced].toSorted(compareCodeUnits)];
    components.push({
      id: id as LibraryComponentId,
      kind: "skill",
      path: `skills/${id}`,
      ...(dependsOn.length > 0 ? { dependsOn: dependsOn as Array<LibraryComponentId> } : {}),
    });
  }
  components.push(...agents, ...support);
  if (!components.some((component) => component.kind !== "support")) {
    return { ok: false, reason: "no-components" };
  }
  if (components.length > MAX_COMPONENTS) return { ok: false, reason: "too-many" };

  const suffix = input.layout === "claude-distribution" ? "-claude" : "";
  const base = slug(metadata.name ?? input.fallbackName, 128 - suffix.length);
  const packageId = isPackageId(`${base}${suffix}`) ? `${base}${suffix}` : `package${suffix}`;
  const manifest = decodeManifest({
    schemaVersion: 1,
    packageId,
    ...(metadata.name === undefined ? {} : { name: metadata.name }),
    ...(metadata.version === undefined ? {} : { version: metadata.version }),
    ...(metadata.description === undefined ? {} : { description: metadata.description }),
    ...(metadata.license === undefined ? {} : { license: metadata.license }),
    components,
  });
  if (manifest._tag === "None") return { ok: false, reason: "no-components" };
  note("generated-manifest", LIBRARY_PACKAGE_MANIFEST_FILE);
  return finish("generated", [
    {
      path: LIBRARY_PACKAGE_MANIFEST_FILE,
      bytes: new TextEncoder().encode(`${JSON.stringify(manifest.value, null, 2)}\n`),
      executable: false,
    },
  ]);
}

/** Runs the real projection planner on the whole package for each harness. Writes nothing. */
export function sourceCompatibility(
  revision: LibraryPackageRevision,
  files: ReadonlyArray<LibrarySourceFile>,
): ReadonlyArray<LibrarySourceCompatibility> {
  const bytes = new Map(files.map((entry) => [entry.file.path, entry.bytes]));
  const { locked } = resolveSelection(
    [{ packageId: revision.packageId, revisionId: revision.revisionId }],
    () => revision,
  );
  return (["codex", "claudeAgent", "omp"] as const).map((harness) => {
    const planned = planLibraryProjection({
      harness,
      locked: locked.map((entry) => ({ entry, revision })),
      secretBindings: {},
      readText: (_revisionId, path) => textOf(bytes.get(path) ?? new Uint8Array()) ?? "",
    });
    if (!planned.ok) return { harness, failure: planned.failure.reason, components: [] };
    return {
      harness,
      failure: null,
      components: planned.plan.components.map((component) => ({
        componentId: component.componentId,
        kind: component.kind,
        status: component.status,
        problem: component.problem,
        warnings: component.warnings,
      })),
    };
  });
}
