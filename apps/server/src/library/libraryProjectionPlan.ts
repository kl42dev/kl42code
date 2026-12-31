import {
  LIBRARY_MCP_DEFINITION_FILE,
  LIBRARY_MCP_DEFINITION_MAX_BYTES,
  LegacyLibraryMcpDefinition,
  parseUnambiguousJson,
  type LibraryComponentId,
  type LibraryComponentKind,
  type LibraryLockedComponent,
  type LibraryPackageId,
  type LibraryPackageRevision,
  type LibraryResolvedComponent,
  type LibraryRevisionFile,
  type LibraryRevisionId,
} from "@t3tools/contracts/library";
import { ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES, type SecretReference } from "@t3tools/contracts";
import { ACTIVE_PROMPT_SKILL_MAX_CHARS } from "@t3tools/provider-core/server/activePrompts";
import * as Schema from "effect/Schema";
import { parse as parseYamlDocument } from "yaml";

import { sha256Digest } from "./libraryRevision.ts";

// Pure planning from verified revisions and an exact lock to one harness's projection. Nothing
// here reads the store, writes files or starts processes; LibraryProjection.ts does the I/O.

export type LibraryProjectionHarness = "codex" | "claudeAgent" | "omp";

export type LibraryProjectionProblem =
  /** Hooks and agents have no reviewed harness mapping yet. */
  | "kind-unsupported"
  | "dependency-unsupported"
  /** A closure file would land where a harness loads plugin content on its own. */
  | "unsafe-plugin-path"
  /** A skill must live at `skills/<exposed name>` so every harness discovers it under that name. */
  | "instructions-invalid"
  | "skill-layout"
  | "skill-frontmatter-invalid"
  | "skill-name-mismatch"
  /** Skill-scoped hooks in frontmatter run commands; same review gap as hook components. */
  | "skill-embedded-hooks"
  /** OMP's Agent Plugins loader silently skips skills with fields outside the closed set. */
  | "omp-strict-frontmatter"
  | "mcp-definition-invalid"
  | "mcp-network-transport"
  | "mcp-secret-unbound"
  /** OMP plugin MCP env is literal and children inherit the whole OMP env: no secret-safe route. */
  | "mcp-secret-unsupported";

export type LibraryProjectionWarning =
  /** OMP compresses descriptions over 100 characters with a background model call. */
  "omp-description-compression";

export interface LibraryProjectionComponent {
  readonly packageId: LibraryPackageId;
  readonly revisionId: LibraryRevisionId;
  readonly componentId: LibraryComponentId;
  readonly kind: LibraryComponentKind;
  readonly exposedName: string;
  readonly via: LibraryLockedComponent["via"];
  /** `included`: support data materialized for a projected component; `not-needed`: nothing uses it. */
  readonly status: "projected" | "included" | "not-needed" | "unsupported";
  readonly problem: LibraryProjectionProblem | null;
  /** The name the harness shows once loaded; verify it against native discovery before claiming it. */
  readonly nativeName: string | null;
  readonly warnings: ReadonlyArray<LibraryProjectionWarning>;
}

export type LibraryProjectionFileSource =
  | { readonly kind: "package"; readonly file: LibraryRevisionFile }
  | { readonly kind: "generated"; readonly contents: string };

export interface LibraryProjectionRoot {
  readonly packageId: LibraryPackageId;
  readonly revisionId: LibraryRevisionId;
  /** Generated, revision-unique plugin name and directory name; upstream bytes stay untouched. */
  readonly pluginName: string;
  readonly hasSkills: boolean;
  readonly hasMcpServers: boolean;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly source: LibraryProjectionFileSource;
  }>;
}

export type LibraryMcpEnvEntry =
  | { readonly name: string; readonly value: string }
  | {
      readonly name: string;
      readonly secretName: string;
      /** Resolved to a value by the provider-start integration; never read here. */
      readonly secret: SecretReference;
    };

export interface LibraryPlannedMcpServer {
  readonly pluginName: string;
  readonly packageId: LibraryPackageId;
  readonly revisionId: LibraryRevisionId;
  readonly componentId: LibraryComponentId;
  /** Revision-unique server name, valid as a Codex `mcp_servers.<name>` key and a Claude server key. */
  readonly name: string;
  readonly command:
    | { readonly kind: "bare"; readonly value: string }
    | { readonly kind: "package"; readonly path: string };
  /** May contain {@link PACKAGE_ROOT_PLACEHOLDER}. */
  readonly args: ReadonlyArray<string>;
  readonly env: ReadonlyArray<LibraryMcpEnvEntry>;
}

export interface LibraryProjectionPlan {
  readonly harness: LibraryProjectionHarness;
  /** Digest of the harness and every staged file; names the staging directory. */
  readonly projectionId: string;
  readonly components: ReadonlyArray<LibraryProjectionComponent>;
  readonly roots: ReadonlyArray<LibraryProjectionRoot>;
  /** Codex and Claude MCP servers T3 passes per thread/query. OMP's live in its plugin `mcp.json`. */
  readonly mcpServers: ReadonlyArray<LibraryPlannedMcpServer>;
}

export type LibraryProjectionPlanFailure = {
  readonly reason: "name-collision";
  readonly kind: LibraryComponentKind;
  readonly nativeName: string;
};

/** Package authors write `${T3_PACKAGE_ROOT}` in MCP args; each harness gets its own form. */
export const PACKAGE_ROOT_PLACEHOLDER = "${T3_PACKAGE_ROOT}";
const OMP_PLUGIN_ROOT_PLACEHOLDER = "${PLUGIN_ROOT}";
// packages/coding-agent/src/discovery/agent-plugin-format.ts (OMP 18.22.0) pins both identifiers.
const AGENT_PLUGIN_MANIFEST_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
const AGENT_PLUGIN_MCP_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";
const OMP_SKILL_FIELDS = new Set([
  "name",
  "description",
  "license",
  "allowed-tools",
  "metadata",
  "compatibility",
]);
const OMP_DESCRIPTION_COMPRESSION_THRESHOLD = 100;

// Top-level entries that Claude, Codex or OMP load from a plugin root by convention: agents,
// hooks, commands, rules, prompts, custom tools, manifests, MCP/LSP/DAP server configs and
// executables on PATH. Package files never occupy them, so support data cannot become one.
export const RESERVED_ROOT_ENTRIES: ReadonlySet<string> = new Set([
  ".agents",
  ".app.json",
  ".claude",
  ".claude-plugin",
  ".codex",
  ".codex-plugin",
  ".cursor-plugin",
  ".mcp.json",
  ".omp",
  ".omp-plugin",
  "agents",
  "bin",
  "commands",
  "extensions",
  "hooks",
  "marketplace.json",
  "mcp.json",
  "monitors",
  "output-styles",
  "plugin.json",
  "prompts",
  "rules",
  "settings.json",
  "tools",
  // OMP reads `<base>.json|yaml|yml` and dotted variants from plugin roots and starts the servers.
  ...["lsp", "dap"].flatMap((base) =>
    ["json", "yaml", "yml"].flatMap((extension) => [
      `${base}.${extension}`,
      `.${base}.${extension}`,
    ]),
  ),
]);

const compareCodeUnits = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;
const revisionHex = (revisionId: string) => revisionId.slice("sha256:".length);
const jsonFile = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** `[a-z0-9-]`, no repeated hyphen, ≤64: valid for Claude, Codex and Agent Plugins names alike. */
function projectionPluginName(packageId: string, revisionId: string): string {
  const suffix = revisionHex(revisionId).slice(0, 12);
  const base = packageId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 64 - suffix.length - 1)
    .replace(/^-+|-+$/g, "");
  return `${base || "package"}-${suffix}`;
}

/** Sanitizing and truncating can merge names, so the suffix identifies the exact component. */
function mcpServerName(exposedName: string, revisionId: string, componentId: string): string {
  const suffix = sha256Digest(JSON.stringify([revisionId, componentId])).slice(
    "sha256:".length,
    "sha256:".length + 12,
  );
  const base = exposedName
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/_{2,}/g, "_")
    .slice(0, 64 - suffix.length - 1)
    .replace(/^-+|-+$/g, "");
  return `${base || "server"}-${suffix}`;
}

const filesUnder = (files: ReadonlyArray<LibraryRevisionFile>, componentPath: string) =>
  files.filter((file) => file.path === componentPath || file.path.startsWith(`${componentPath}/`));

type Frontmatter =
  | { readonly ok: true; readonly fields: Readonly<Record<string, unknown>> }
  | { readonly ok: false };

export function parseFrontmatter(text: string): Frontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return { ok: false };
  try {
    const parsed: unknown = parseYamlDocument(match[1] ?? "");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return { ok: false };
    return { ok: true, fields: parsed as Record<string, unknown> };
  } catch {
    return { ok: false };
  }
}

// Mirrors validateAgentSkillFrontmatter in OMP's agent-plugin-format.ts: closed field set,
// lowercase hyphenated name, required description up to 1024 and compatibility up to 500.
function ompStrictFrontmatterProblem(fields: Readonly<Record<string, unknown>>): boolean {
  if (Object.keys(fields).some((key) => !OMP_SKILL_FIELDS.has(key))) return true;
  const name = typeof fields.name === "string" ? fields.name.trim().normalize("NFKC") : "";
  if (
    name.length === 0 ||
    Array.from(name).length > 64 ||
    name !== name.toLowerCase() ||
    name.startsWith("-") ||
    name.endsWith("-") ||
    name.includes("--") ||
    !/^[\p{L}\p{N}-]+$/u.test(name)
  ) {
    return true;
  }
  const description = fields.description;
  if (typeof description !== "string" || description.trim().length === 0) return true;
  if (description.length > 1024) return true;
  for (const key of ["license", "compatibility", "allowed-tools"] as const) {
    if (fields[key] !== undefined && typeof fields[key] !== "string") return true;
  }
  if (typeof fields.compatibility === "string" && fields.compatibility.length > 500) return true;
  const metadata = fields.metadata;
  return (
    metadata !== undefined &&
    (typeof metadata !== "object" ||
      metadata === null ||
      Array.isArray(metadata) ||
      Object.values(metadata).some((value) => typeof value !== "string"))
  );
}

const decodeMcpDefinition = Schema.decodeUnknownOption(LegacyLibraryMcpDefinition, {
  onExcessProperty: "error",
});
const RESERVED_MCP_ENV = new Set(["PLUGIN_ROOT", "PLUGIN_DATA"]);

export interface LibraryProjectionInput {
  readonly harness: LibraryProjectionHarness;
  /** Lock entries, each with its revision rebuilt from verified bytes. */
  readonly locked: ReadonlyArray<{
    readonly entry: LibraryLockedComponent;
    readonly revision: LibraryPackageRevision;
  }>;
  readonly secretBindings: Readonly<Record<string, SecretReference>>;
  /** Verified UTF-8 text of a package file, read before planning. */
  readonly readText: (revisionId: LibraryRevisionId, path: string) => string;
}

/** Package files a plan inspects before it can decide: skill entry files and MCP definitions. */
export function inspectedFilePaths(
  revision: LibraryPackageRevision,
  component: LibraryResolvedComponent,
): ReadonlyArray<string> {
  if (component.kind === "instructions") return [component.path];
  if (component.kind === "skill") return [`${component.path}/SKILL.md`];
  if (component.kind !== "mcp-server") return [];
  const definition = mcpDefinitionPath(revision, component);
  return definition === null ? [] : [definition];
}

export function mcpDefinitionPath(
  revision: LibraryPackageRevision,
  component: LibraryResolvedComponent,
) {
  if (revision.files.some((file) => file.path === component.path)) return component.path;
  const nested = `${component.path}/${LIBRARY_MCP_DEFINITION_FILE}`;
  return revision.files.some((file) => file.path === nested) ? nested : null;
}

type Candidate = {
  readonly entry: LibraryLockedComponent;
  readonly revision: LibraryPackageRevision;
  readonly component: LibraryResolvedComponent;
  readonly closureFiles: ReadonlyArray<LibraryRevisionFile>;
};

type McpDecision =
  | { readonly ok: true; readonly server: Omit<LibraryPlannedMcpServer, "pluginName" | "name"> }
  | { readonly ok: false; readonly problem: LibraryProjectionProblem };

function planMcpServer(input: LibraryProjectionInput, candidate: Candidate): McpDecision {
  const definitionPath = mcpDefinitionPath(candidate.revision, candidate.component);
  if (definitionPath === null) return { ok: false, problem: "mcp-definition-invalid" };
  const rawText = input.readText(candidate.revision.revisionId, definitionPath);
  if (Buffer.byteLength(rawText, "utf8") > LIBRARY_MCP_DEFINITION_MAX_BYTES) {
    return { ok: false, problem: "mcp-definition-invalid" };
  }
  const parsed = parseUnambiguousJson(rawText);
  if (!parsed.ok) {
    return { ok: false, problem: "mcp-definition-invalid" };
  }
  const json = parsed.value;
  if (
    typeof json === "object" &&
    json !== null &&
    !Array.isArray(json) &&
    ("url" in json || ("type" in json && json.type !== "stdio"))
  ) {
    return { ok: false, problem: "mcp-network-transport" };
  }
  const decoded = decodeMcpDefinition(json);
  if (decoded._tag === "None") return { ok: false, problem: "mcp-definition-invalid" };
  const definition = decoded.value;
  const closurePaths = new Set(candidate.closureFiles.map((file) => file.path));
  const insideClosure = (relative: string) =>
    closurePaths.has(relative) || [...closurePaths].some((path) => path.startsWith(`${relative}/`));

  let command: LibraryPlannedMcpServer["command"];
  if (definition.command.startsWith("./")) {
    const relative = definition.command.slice(2);
    if (!closurePaths.has(relative)) return { ok: false, problem: "mcp-definition-invalid" };
    command = { kind: "package", path: relative };
  } else if (/[\\/$]/.test(definition.command)) {
    return { ok: false, problem: "mcp-definition-invalid" };
  } else {
    command = { kind: "bare", value: definition.command };
  }

  // A whole argument that is a relative path names package content and is pinned to the package
  // root: Claude's stdio config has no cwd, so leaving it relative would resolve it elsewhere.
  // Paths embedded in a longer argument (`--x=./y`) stay literal; authors use the placeholder.
  const args: Array<string> = [];
  for (const raw of definition.args ?? []) {
    const arg =
      raw === "." || raw === "./"
        ? PACKAGE_ROOT_PLACEHOLDER
        : raw.startsWith("./")
          ? `${PACKAGE_ROOT_PLACEHOLDER}/${raw.slice(2)}`
          : raw;
    if (arg === ".." || arg.startsWith("../")) {
      return { ok: false, problem: "mcp-definition-invalid" };
    }
    const withoutRoot = arg.replaceAll(PACKAGE_ROOT_PLACEHOLDER, "");
    if (withoutRoot.includes("${")) return { ok: false, problem: "mcp-definition-invalid" };
    if (arg.startsWith(`${PACKAGE_ROOT_PLACEHOLDER}/`)) {
      if (!insideClosure(arg.slice(PACKAGE_ROOT_PLACEHOLDER.length + 1))) {
        return { ok: false, problem: "mcp-definition-invalid" };
      }
    } else if (arg !== PACKAGE_ROOT_PLACEHOLDER && arg.includes(PACKAGE_ROOT_PLACEHOLDER)) {
      return { ok: false, problem: "mcp-definition-invalid" };
    }
    args.push(arg);
  }

  const declaredSecrets = new Set<string>(candidate.component.requiredSecrets);
  const env: Array<LibraryMcpEnvEntry> = [];
  let unbound = false;
  for (const [name, value] of Object.entries(definition.env ?? {}).toSorted(([left], [right]) =>
    compareCodeUnits(left, right),
  )) {
    if (RESERVED_MCP_ENV.has(name)) return { ok: false, problem: "mcp-definition-invalid" };
    if (typeof value === "string") {
      if (value.includes("${")) return { ok: false, problem: "mcp-definition-invalid" };
      env.push({ name, value });
      continue;
    }
    if (!declaredSecrets.has(value.secret)) return { ok: false, problem: "mcp-definition-invalid" };
    if (input.harness === "omp") return { ok: false, problem: "mcp-secret-unsupported" };
    const secret = input.secretBindings[value.secret];
    if (secret === undefined) unbound = true;
    else env.push({ name, secretName: value.secret, secret });
  }
  if (unbound) return { ok: false, problem: "mcp-secret-unbound" };

  return {
    ok: true,
    server: {
      packageId: candidate.revision.packageId,
      revisionId: candidate.revision.revisionId,
      componentId: candidate.component.id,
      command,
      args,
      env,
    },
  };
}

function dependsOnUnsupportedKind(candidate: Candidate): boolean {
  return candidate.component.closure.some((id) => {
    const kind = candidate.revision.components.find((component) => component.id === id)!.kind;
    return kind === "hook" || kind === "agent";
  });
}

function hasUnsafePluginPath(candidate: Candidate): boolean {
  const skillEntryFiles = new Set(
    candidate.component.closure
      .map((id) => candidate.revision.components.find((component) => component.id === id)!)
      .filter((component) => component.kind === "skill")
      .map((component) => `${component.path}/SKILL.md`),
  );
  return candidate.closureFiles.some((file) => {
    const segments = file.path.split("/");
    if (RESERVED_ROOT_ENTRIES.has(segments[0]!.toLowerCase())) return true;
    return segments.at(-1)!.toLowerCase() === "skill.md" && !skillEntryFiles.has(file.path);
  });
}

export function instructionProblem(
  component: LibraryResolvedComponent,
  file: LibraryRevisionFile | undefined,
  text: string,
): LibraryProjectionProblem | null {
  if (
    !file ||
    file.size > ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES ||
    file.executable ||
    text.length > ACTIVE_PROMPT_SKILL_MAX_CHARS ||
    !text.trim() ||
    component.path !== `instructions/${component.exposedName}.md` ||
    component.closure.length !== 1 ||
    component.requiredSecrets.length > 0
  )
    return "instructions-invalid";
  if (!text.startsWith("---")) return null;
  const header = parseFrontmatter(text);
  if (!header.ok) return "skill-frontmatter-invalid";
  if ("hooks" in header.fields) return "skill-embedded-hooks";
  if (header.fields.name !== undefined && header.fields.name !== component.exposedName)
    return "skill-name-mismatch";
  return null;
}

type SkillDecision =
  | { readonly ok: true; readonly warnings: ReadonlyArray<LibraryProjectionWarning> }
  | { readonly ok: false; readonly problem: LibraryProjectionProblem };

function planSkill(input: LibraryProjectionInput, candidate: Candidate): SkillDecision {
  const { component } = candidate;
  if (component.path !== `skills/${component.exposedName}`) {
    return { ok: false, problem: "skill-layout" };
  }
  const frontmatter = parseFrontmatter(
    input.readText(candidate.revision.revisionId, `${component.path}/SKILL.md`),
  );
  if (!frontmatter.ok) return { ok: false, problem: "skill-frontmatter-invalid" };
  if (frontmatter.fields.name !== component.exposedName) {
    return { ok: false, problem: "skill-name-mismatch" };
  }
  if ("hooks" in frontmatter.fields) return { ok: false, problem: "skill-embedded-hooks" };
  if (input.harness !== "omp") return { ok: true, warnings: [] };
  if (ompStrictFrontmatterProblem(frontmatter.fields)) {
    return { ok: false, problem: "omp-strict-frontmatter" };
  }
  const description = frontmatter.fields.description as string;
  return {
    ok: true,
    warnings:
      description.length > OMP_DESCRIPTION_COMPRESSION_THRESHOLD
        ? ["omp-description-compression"]
        : [],
  };
}

function generatedManifestFiles(
  harness: LibraryProjectionHarness,
  pluginName: string,
  revision: LibraryPackageRevision,
): ReadonlyArray<{ readonly path: string; readonly contents: string }> {
  const description = `T3 Library projection of ${revision.packageId} at ${revisionHex(revision.revisionId).slice(0, 12)}`;
  const version = `0.0.0-${revisionHex(revision.revisionId).slice(0, 12)}`;
  const claudeManifest = {
    path: ".claude-plugin/plugin.json",
    contents: jsonFile({ name: pluginName, version, description }),
  };
  const agentPluginManifest = {
    path: "plugin.json",
    contents: jsonFile({
      $schema: AGENT_PLUGIN_MANIFEST_SCHEMA,
      name: pluginName,
      version,
      description,
    }),
  };
  switch (harness) {
    case "claudeAgent":
      return [claudeManifest];
    case "omp":
      return [agentPluginManifest];
    case "codex":
      // The runtime proof namespaced skills with both manifests present; which one Codex keys on
      // is not isolated yet, so keep both.
      return [claudeManifest, agentPluginManifest];
  }
}

function ompMcpFile(servers: ReadonlyArray<LibraryPlannedMcpServer>): string {
  const toOmpArg = (arg: string) =>
    arg.replaceAll(PACKAGE_ROOT_PLACEHOLDER, OMP_PLUGIN_ROOT_PLACEHOLDER);
  return jsonFile({
    $schema: AGENT_PLUGIN_MCP_SCHEMA,
    mcpServers: Object.fromEntries(
      servers.map((server) => [
        server.name,
        {
          type: "stdio",
          command:
            server.command.kind === "bare" ? server.command.value : `./${server.command.path}`,
          ...(server.args.length === 0 ? {} : { args: server.args.map(toOmpArg) }),
          ...(server.env.length === 0
            ? {}
            : {
                env: Object.fromEntries(
                  server.env.flatMap((entry) =>
                    "value" in entry ? [[entry.name, entry.value]] : [],
                  ),
                ),
              }),
        },
      ]),
    ),
  });
}

export function planLibraryProjection(
  input: LibraryProjectionInput,
):
  | { readonly ok: true; readonly plan: LibraryProjectionPlan }
  | { readonly ok: false; readonly failure: LibraryProjectionPlanFailure } {
  const candidates: Array<Candidate> = input.locked.map(({ entry, revision }) => {
    const byId = new Map(revision.components.map((component) => [component.id, component]));
    const component = byId.get(entry.componentId)!;
    const closureFiles = new Map<string, LibraryRevisionFile>();
    for (const id of component.closure) {
      for (const file of filesUnder(revision.files, byId.get(id)!.path)) {
        closureFiles.set(file.path, file);
      }
    }
    return {
      entry,
      revision,
      component,
      closureFiles: [...closureFiles.values()].toSorted((left, right) =>
        compareCodeUnits(left.path, right.path),
      ),
    };
  });
  const keyOf = (packageId: string, componentId: string) => `${packageId}\u0000${componentId}`;

  const problems = new Map<string, LibraryProjectionProblem>();
  const warnings = new Map<string, ReadonlyArray<LibraryProjectionWarning>>();
  const mcpDecisions = new Map<string, Omit<LibraryPlannedMcpServer, "pluginName" | "name">>();
  for (const candidate of candidates) {
    const key = keyOf(candidate.entry.packageId, candidate.entry.componentId);
    const { kind } = candidate.component;
    if (kind === "instructions") {
      const problem = instructionProblem(
        candidate.component,
        candidate.closureFiles[0],
        input.readText(candidate.entry.revisionId, candidate.component.path),
      );
      if (problem) problems.set(key, problem);
    } else if (kind === "hook" || kind === "agent") {
      problems.set(key, "kind-unsupported");
    } else if (kind !== "support" && dependsOnUnsupportedKind(candidate)) {
      problems.set(key, "dependency-unsupported");
    } else if (kind !== "support" && hasUnsafePluginPath(candidate)) {
      problems.set(key, "unsafe-plugin-path");
    } else if (kind === "skill") {
      const decision = planSkill(input, candidate);
      if (decision.ok) warnings.set(key, decision.warnings);
      else problems.set(key, decision.problem);
    } else if (kind === "mcp-server") {
      const decision = planMcpServer(input, candidate);
      if (decision.ok) mcpDecisions.set(key, decision.server);
      else problems.set(key, decision.problem);
    }
  }
  // Closures are transitive, so one pass over the direct problems settles every dependent.
  const directlyUnsupported = new Set(problems.keys());
  for (const candidate of candidates) {
    const key = keyOf(candidate.entry.packageId, candidate.entry.componentId);
    if (problems.has(key) || candidate.component.kind === "support") continue;
    if (
      candidate.component.closure.some(
        (id) =>
          id !== candidate.component.id &&
          directlyUnsupported.has(keyOf(candidate.revision.packageId, id)),
      )
    ) {
      problems.set(key, "dependency-unsupported");
      mcpDecisions.delete(key);
      warnings.delete(key);
    }
  }

  const projected = candidates.filter(
    (candidate) =>
      (candidate.component.kind === "skill" || candidate.component.kind === "mcp-server") &&
      !problems.has(keyOf(candidate.entry.packageId, candidate.entry.componentId)),
  );
  const includedSupport = new Set<string>();
  for (const candidate of projected) {
    for (const id of candidate.component.closure)
      includedSupport.add(keyOf(candidate.revision.packageId, id));
  }

  // One exposed name per kind per harness until each harness's namespacing is verified.
  const nativeNames = new Map<string, string>();
  const seenNames = new Map<string, string>();
  for (const candidate of projected) {
    const key = keyOf(candidate.entry.packageId, candidate.entry.componentId);
    const pluginName = projectionPluginName(
      candidate.revision.packageId,
      candidate.revision.revisionId,
    );
    const { kind, exposedName } = candidate.component;
    const native =
      kind === "skill"
        ? input.harness === "omp"
          ? exposedName
          : `${pluginName}:${exposedName}`
        : input.harness === "omp"
          ? `${pluginName}:${mcpServerName(exposedName, candidate.revision.revisionId, candidate.component.id)}`
          : mcpServerName(exposedName, candidate.revision.revisionId, candidate.component.id);
    // The source name and the emitted native key must each be unique; keys compare case-folded
    // because harness config maps and case-insensitive volumes may fold them.
    for (const collisionKey of [
      `${kind}\u0000${exposedName.normalize("NFKC").toLowerCase()}`,
      `${kind}\u0001${native.toLowerCase()}`,
    ]) {
      const existing = seenNames.get(collisionKey);
      if (existing !== undefined && existing !== key) {
        return { ok: false, failure: { reason: "name-collision", kind, nativeName: native } };
      }
      seenNames.set(collisionKey, key);
    }
    nativeNames.set(key, native);
  }

  const roots: Array<LibraryProjectionRoot> = [];
  const mcpServers: Array<LibraryPlannedMcpServer> = [];
  const byRevision = new Map<LibraryRevisionId, Array<Candidate>>();
  for (const candidate of projected) {
    const group = byRevision.get(candidate.revision.revisionId);
    if (group) group.push(candidate);
    else byRevision.set(candidate.revision.revisionId, [candidate]);
  }
  for (const [revisionId, group] of [...byRevision].toSorted(([left], [right]) =>
    compareCodeUnits(left, right),
  )) {
    const revision = group[0]!.revision;
    const pluginName = projectionPluginName(revision.packageId, revisionId);
    const packageFiles = new Map<string, LibraryRevisionFile>();
    for (const candidate of group) {
      for (const file of candidate.closureFiles) packageFiles.set(file.path, file);
    }
    const servers = group
      .filter((candidate) => candidate.component.kind === "mcp-server")
      .map((candidate): LibraryPlannedMcpServer => ({
        ...mcpDecisions.get(keyOf(candidate.entry.packageId, candidate.entry.componentId))!,
        pluginName,
        name: mcpServerName(candidate.component.exposedName, revisionId, candidate.component.id),
      }))
      .toSorted((left, right) => compareCodeUnits(left.name, right.name));
    const generated = [
      ...generatedManifestFiles(input.harness, pluginName, revision),
      ...(input.harness === "omp" && servers.length > 0
        ? [{ path: "mcp.json", contents: ompMcpFile(servers) }]
        : []),
    ];
    if (input.harness !== "omp") mcpServers.push(...servers);
    roots.push({
      packageId: revision.packageId,
      revisionId: revision.revisionId,
      pluginName,
      hasSkills: group.some((candidate) => candidate.component.kind === "skill"),
      hasMcpServers: servers.length > 0,
      files: [
        ...generated.map((file) => ({
          path: file.path,
          source: { kind: "generated" as const, contents: file.contents },
        })),
        ...[...packageFiles.values()].map((file) => ({
          path: file.path,
          source: { kind: "package" as const, file },
        })),
      ].toSorted((left, right) => compareCodeUnits(left.path, right.path)),
    });
  }

  const components = candidates
    .map((candidate): LibraryProjectionComponent => {
      const key = keyOf(candidate.entry.packageId, candidate.entry.componentId);
      const problem = problems.get(key) ?? null;
      const status =
        problem !== null
          ? "unsupported"
          : candidate.component.kind === "support"
            ? includedSupport.has(key)
              ? "included"
              : "not-needed"
            : "projected";
      return {
        packageId: candidate.entry.packageId,
        revisionId: candidate.entry.revisionId,
        componentId: candidate.entry.componentId,
        kind: candidate.component.kind,
        exposedName: candidate.component.exposedName,
        via: candidate.entry.via,
        status,
        problem,
        nativeName: nativeNames.get(key) ?? null,
        warnings: warnings.get(key) ?? [],
      };
    })
    .toSorted(
      (left, right) =>
        compareCodeUnits(left.packageId, right.packageId) ||
        compareCodeUnits(left.componentId, right.componentId),
    );

  const projectionId = sha256Digest(
    JSON.stringify([
      "t3-library-projection/v1",
      input.harness,
      roots.flatMap((root) =>
        root.files.map((file) =>
          file.source.kind === "package"
            ? [
                `${root.pluginName}/${file.path}`,
                file.source.file.sha256,
                file.source.file.executable,
              ]
            : [`${root.pluginName}/${file.path}`, sha256Digest(file.source.contents), false],
        ),
      ),
    ]),
  );

  return {
    ok: true,
    plan: { harness: input.harness, projectionId, components, roots, mcpServers },
  };
}
