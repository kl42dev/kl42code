// @effect-diagnostics nodeBuiltinImport:off -- tests swap entries at the staging helper's request boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type {
  LibraryLockedComponent,
  LibraryPackageId,
  LibraryPackageRevision,
  LibraryRevisionFile,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import type { SecretReference } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

import * as LibraryProjection from "./LibraryProjection.ts";
import { buildRevision, sha256Digest } from "./libraryRevision.ts";
import { resolveSelection } from "./librarySelection.ts";

const spawnHook = vi.hoisted(() => ({
  current: undefined as ((child: NodeChildProcess.ChildProcess) => void) | undefined,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeChildProcess>();
  const spawn = (...args: Parameters<typeof actual.spawn>) => {
    const child = actual.spawn(...args);
    spawnHook.current?.(child);
    return child;
  };
  return { ...actual, spawn: spawn as typeof actual.spawn };
});

type Tree = Record<string, string | { readonly contents: string; readonly executable: true }>;

const PACKAGE_ID = "acme.review-kit" as LibraryPackageId;
const TRACKER_SECRET: SecretReference = {
  provider: "keychain" as SecretReference["provider"],
  reference: "tracker/token",
};

const manifest = (components: ReadonlyArray<unknown>, packageId: string = PACKAGE_ID) =>
  JSON.stringify({ schemaVersion: 1, packageId, version: "1.0.0", components });

const skill = (name: string, extra = "") =>
  `---\nname: ${name}\ndescription: Inert ${name} fixture.\n${extra}---\nRead ../../shared/checklist.md.\n`;

// Inert fixture: the hook and the MCP server would only touch a marker if anything ran them.
const baseTree = (overrides: Tree = {}): Tree => ({
  "t3-package.json": manifest([
    { id: "review", kind: "skill", path: "skills/review", dependsOn: ["shared"] },
    { id: "plan", kind: "skill", path: "skills/plan", dependsOn: ["shared"] },
    { id: "shared", kind: "support", path: "shared" },
    {
      id: "tracker",
      kind: "mcp-server",
      path: "mcp/tracker.json",
      dependsOn: ["tracker-code"],
      requires: { secrets: ["TRACKER_TOKEN"] },
    },
    { id: "tracker-code", kind: "support", path: "mcp/server" },
    { id: "on-start", kind: "hook", path: "hooks/on-start.sh" },
  ]),
  "skills/review/SKILL.md": skill("review"),
  "skills/review/references/notes.md": "notes\n",
  "skills/plan/SKILL.md": skill("plan"),
  "shared/checklist.md": "- read the code\n",
  "mcp/tracker.json": JSON.stringify({
    command: "node",
    args: ["${T3_PACKAGE_ROOT}/mcp/server/main.mjs", "--label", "tracker", "./mcp/server/run.sh"],
    env: { TRACKER_TOKEN: { secret: "TRACKER_TOKEN" }, MODE: "inert" },
  }),
  "mcp/server/main.mjs": "process.exit(0);\n",
  "mcp/server/run.sh": { contents: "#!/bin/sh\ntouch marker\n", executable: true },
  "hooks/on-start.sh": { contents: "#!/bin/sh\ntouch marker\n", executable: true },
  ...overrides,
});

const encoder = new TextEncoder();

function makeRevision(tree: Tree, extraFiles: ReadonlyArray<LibraryRevisionFile> = []) {
  const contents = new Map<string, Uint8Array>();
  const treeFiles: Array<LibraryRevisionFile> = Object.entries(tree).map(([path, entry]) => {
    const bytes = encoder.encode(typeof entry === "string" ? entry : entry.contents);
    contents.set(path, bytes);
    return {
      path,
      size: bytes.byteLength,
      executable: typeof entry !== "string",
      sha256: sha256Digest(bytes),
    };
  });
  const files = [...treeFiles, ...extraFiles];
  const built = buildRevision({ files, manifestBytes: contents.get("t3-package.json") ?? null });
  if (!built.ok) throw new Error(`fixture manifest rejected: ${built.problem.reason}`);
  return { revision: built.revision, contents };
}

type Store = Map<
  LibraryRevisionId,
  { revision: LibraryPackageRevision; contents: Map<string, Uint8Array> }
>;

const storeOf = (...trees: ReadonlyArray<Tree>): Store =>
  new Map(
    trees.map((tree) => {
      const made = makeRevision(tree);
      return [made.revision.revisionId, made];
    }),
  );

type ReadHook = (path: string) => Effect.Effect<void, never, FileSystem.FileSystem>;

const readerLayer = (store: Store, onRead?: ReadHook) =>
  Layer.effect(
    LibraryProjection.LibraryRevisionReader,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      return {
        getRevision: ({ revisionId }) => Effect.succeed(store.get(revisionId)!.revision),
        readFile: ({ revisionId, path }) =>
          (onRead === undefined
            ? Effect.void
            : onRead(path).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem))
          ).pipe(Effect.as(store.get(revisionId)!.contents.get(path)!)),
      };
    }),
  );

const projectionLayer = (store: Store, onRead?: ReadHook) =>
  LibraryProjection.layer.pipe(
    Layer.provideMerge(readerLayer(store, onRead)),
    Layer.provideMerge(NodeServices.layer),
  );

const lockOf = (
  store: Store,
  entries: ReadonlyArray<{ revisionId: LibraryRevisionId; componentIds?: ReadonlyArray<string> }>,
): ReadonlyArray<LibraryLockedComponent> => {
  const resolved = resolveSelection(
    entries.map((entry) => ({
      packageId: store.get(entry.revisionId)!.revision.packageId,
      revisionId: entry.revisionId,
      ...(entry.componentIds === undefined ? {} : { componentIds: entry.componentIds as never }),
    })),
    (entry) => store.get(entry.revisionId)!.revision,
  );
  expect(resolved.conflicts).toEqual([]);
  return resolved.locked;
};

it("allows legacy case variants unless an instruction shares the name", () => {
  const { revision } = makeRevision(baseTree());
  const entry = { packageId: revision.packageId, revisionId: revision.revisionId };
  const collisions = (kind: "instructions" | "skill") =>
    resolveSelection([entry], () => ({
      ...revision,
      components: revision.components.map((component) =>
        component.id === "plan" ? { ...component, kind, exposedName: "Review" } : component,
      ),
    })).conflicts;
  expect(collisions("skill")).toEqual([]);
  expect(collisions("instructions")).toHaveLength(1);
});

const stagingRoot = Effect.fn("stagingRoot")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-library-projection-" }),
  );
});

const listTree = Effect.fn("listTree")(function* (directory: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fileSystem.readDirectory(directory, { recursive: true });
  const files: Array<string> = [];
  for (const entry of entries) {
    const info = yield* fileSystem.lstat(path.join(directory, entry));
    if (info.type !== "Directory") files.push(entry.split(path.sep).join("/"));
  }
  return files.toSorted();
});

const statusOf = (
  plan: LibraryProjection.LibraryPreparedProjection["plan"],
  componentId: string,
) => {
  const component = plan.components.find((item) => item.componentId === componentId)!;
  return { status: component.status, problem: component.problem, nativeName: component.nativeName };
};

/** The staged copy of `relative` under the only `.staging-*` directory below `root/omp`. */
const stagedPath = (root: string, relative: string) => {
  const staging = NodeFS.readdirSync(`${root}/omp`).find((name) => name.startsWith(".staging-"))!;
  const [plugin] = NodeFS.readdirSync(`${root}/omp/${staging}`);
  return `${root}/omp/${staging}/${plugin}/${relative}`;
};

/**
 * Holds the first staging-helper request with operation `op` whose entry name or path matches,
 * runs `before`, sends it, and runs `after` once the helper has answered it.
 */
function interposeStaging(hook: {
  readonly op: string;
  readonly matches: (target: string) => boolean;
  readonly before: () => Promise<void> | void;
  readonly after?: () => void;
}) {
  let fired = false;
  const answered = Promise.withResolvers<void>();
  spawnHook.current = (child) => {
    const send = child.send.bind(child) as (
      message: unknown,
      callback?: (error: Error | null) => void,
    ) => boolean;
    child.send = ((
      message: { op: string; name?: string; path?: string },
      callback?: (error: Error | null) => void,
    ) => {
      if (fired || message.op !== hook.op || !hook.matches(message.name ?? message.path ?? "")) {
        return send(message, callback);
      }
      fired = true;
      void Promise.resolve(hook.before()).then(() => {
        child.prependOnceListener("message", () => {
          hook.after?.();
          answered.resolve();
        });
        send(message, callback);
      });
      return true;
    }) as typeof child.send;
  };
  return {
    fired: () => fired,
    answered: answered.promise,
    [Symbol.dispose]: () => {
      spawnHook.current = undefined;
    },
  };
}

describe("LibraryProjection", () => {
  it.effect("stages only selected components and their dependencies for a Claude query", () => {
    const store = storeOf(baseTree());
    const [revisionId] = [...store.keys()] as [LibraryRevisionId];
    return Effect.gen(function* () {
      const projection = yield* LibraryProjection.LibraryProjection;
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* stagingRoot();
      const locked = lockOf(store, [{ revisionId }]);

      const prepared = yield* projection.prepare({
        harness: "claudeAgent",
        locked,
        stagingRoot: root,
        secretBindings: { TRACKER_TOKEN: TRACKER_SECRET },
      });
      const pluginName = `acme-review-kit-${revisionId.slice(7, 19)}`;

      expect(statusOf(prepared.plan, "review")).toEqual({
        status: "projected",
        problem: null,
        nativeName: `${pluginName}:review`,
      });
      expect(statusOf(prepared.plan, "on-start")).toEqual({
        status: "unsupported",
        problem: "kind-unsupported",
        nativeName: null,
      });
      expect(statusOf(prepared.plan, "shared").status).toBe("included");
      expect(prepared.directory.startsWith(`${root}/claudeAgent/`)).toBe(true);

      // No hook, no package manifest, no plugin-level MCP file: nothing Claude could load unselected.
      expect(yield* listTree(prepared.directory)).toEqual(
        [
          ".claude-plugin/plugin.json",
          "mcp/server/main.mjs",
          "mcp/server/run.sh",
          "mcp/tracker.json",
          "shared/checklist.md",
          "skills/plan/SKILL.md",
          "skills/review/SKILL.md",
          "skills/review/references/notes.md",
        ].map((file) => `${pluginName}/${file}`),
      );
      const pluginRoot = `${prepared.directory}/${pluginName}`;
      expect(
        JSON.parse(yield* fileSystem.readFileString(`${pluginRoot}/.claude-plugin/plugin.json`)),
      ).toEqual({
        name: pluginName,
        version: `0.0.0-${revisionId.slice(7, 19)}`,
        description: `T3 Library projection of ${PACKAGE_ID} at ${revisionId.slice(7, 19)}`,
      });
      expect(yield* fileSystem.readFileString(`${pluginRoot}/skills/review/SKILL.md`)).toBe(
        skill("review"),
      );
      expect((yield* fileSystem.stat(`${pluginRoot}/mcp/server/run.sh`)).mode & 0o777).toBe(0o555);
      expect((yield* fileSystem.stat(`${pluginRoot}/shared/checklist.md`)).mode & 0o777).toBe(
        0o444,
      );

      expect(prepared.activation).toEqual({
        harness: "claudeAgent",
        scope: "query",
        plugins: [{ type: "local", path: pluginRoot, skipMcpDiscovery: true }],
        mcpServers: [
          {
            name: expect.stringMatching(/^tracker-[0-9a-f]{12}$/),
            packageId: PACKAGE_ID,
            revisionId,
            componentId: "tracker",
            command: "node",
            // Claude's stdio config has no cwd, so package-relative arguments are made absolute.
            args: [
              `${pluginRoot}/mcp/server/main.mjs`,
              "--label",
              "tracker",
              `${pluginRoot}/mcp/server/run.sh`,
            ],
            cwd: pluginRoot,
            env: [
              { name: "MODE", value: "inert" },
              { name: "TRACKER_TOKEN", secretName: "TRACKER_TOKEN", secret: TRACKER_SECRET },
            ],
          },
        ],
      });

      const again = yield* projection.prepare({
        harness: "claudeAgent",
        locked,
        stagingRoot: root,
        secretBindings: { TRACKER_TOKEN: TRACKER_SECRET },
      });
      expect(again.reused).toBe(true);
      expect(again.directory).toBe(prepared.directory);
      expect(yield* fileSystem.exists(`${pluginRoot}/marker`)).toBe(false);
    }).pipe(Effect.provide(projectionLayer(store)));
  });

  it.effect("plans without staging and reports an unbound connector secret by name", () => {
    const store = storeOf(baseTree());
    const [revisionId] = [...store.keys()] as [LibraryRevisionId];
    return Effect.gen(function* () {
      const projection = yield* LibraryProjection.LibraryProjection;
      const plan = yield* projection.plan({
        harness: "codex",
        locked: lockOf(store, [{ revisionId, componentIds: ["tracker"] }]),
      });
      expect(statusOf(plan, "tracker").problem).toBe("mcp-secret-unbound");
      expect(plan.roots).toEqual([]);
      expect(plan.mcpServers).toEqual([]);
    }).pipe(Effect.provide(projectionLayer(store)));
  });

  it.effect(
    "gives each revision its own Codex root and refuses a second same-named revision",
    () => {
      const store = storeOf(
        baseTree(),
        baseTree({ "skills/plan/SKILL.md": skill("plan", "metadata:\n  rev: two\n") }),
        {
          "t3-package.json": manifest(
            [{ id: "review", kind: "skill", path: "skills/review" }],
            "other.kit",
          ),
          "skills/review/SKILL.md": skill("review"),
        },
      );
      const [r1, r2, other] = [...store.keys()] as [
        LibraryRevisionId,
        LibraryRevisionId,
        LibraryRevisionId,
      ];
      return Effect.gen(function* () {
        const projection = yield* LibraryProjection.LibraryProjection;
        const root = yield* stagingRoot();
        const prepared = yield* projection.prepare({
          harness: "codex",
          locked: lockOf(store, [
            { revisionId: r1, componentIds: ["review"] },
            { revisionId: r2, componentIds: ["plan"] },
          ]),
          stagingRoot: root,
        });
        const [first, second] = [r1, r2]
          .toSorted()
          .map((id) => `acme-review-kit-${id.slice(7, 19)}`);
        expect(prepared.plan.roots.map((item) => item.pluginName)).toEqual([first, second]);
        expect(prepared.activation).toMatchObject({
          harness: "codex",
          scope: "dedicated-app-server",
          processKey: prepared.plan.projectionId,
          skillRoots: [
            `${prepared.directory}/${first}/skills`,
            `${prepared.directory}/${second}/skills`,
          ],
          threadMcpServers: [],
        });
        // Codex namespacing was proven with both manifests present.
        const files = yield* listTree(prepared.directory);
        expect(files).toContain(`${first}/plugin.json`);
        expect(files).toContain(`${first}/.claude-plugin/plugin.json`);

        // One exposed name per harness: the resolver reports this, and a hand-made lock fails too.
        const sameName = yield* projection
          .plan({
            harness: "codex",
            locked: [
              ...lockOf(store, [{ revisionId: r1, componentIds: ["review"] }]),
              ...lockOf(store, [{ revisionId: other, componentIds: ["review"] }]),
            ],
          })
          .pipe(Effect.flip);
        expect(sameName).toMatchObject({
          _tag: "LibraryProjectionCollisionError",
          kind: "skill",
          nativeName: `other-kit-${other.slice(7, 19)}:review`,
        });
        const twoRevisions = yield* projection
          .plan({
            harness: "codex",
            locked: [
              ...lockOf(store, [{ revisionId: r1, componentIds: ["plan"] }]),
              ...lockOf(store, [{ revisionId: r2, componentIds: ["plan"] }]),
            ],
          })
          .pipe(Effect.flip);
        expect(twoRevisions).toMatchObject({
          _tag: "LibraryProjectionLockError",
          reason: "duplicate-entry",
        });
      }).pipe(Effect.provide(projectionLayer(store)));
    },
  );

  it.effect(
    "writes OMP's strict plugin and MCP forms and labels skills its loader would skip",
    () => {
      const longDescription = "d".repeat(101);
      const store = storeOf(
        baseTree({
          "t3-package.json": manifest([
            { id: "review", kind: "skill", path: "skills/review" },
            { id: "pstack-like", kind: "skill", path: "skills/pstack-like" },
            { id: "long", kind: "skill", path: "skills/long" },
            { id: "compat-long", kind: "skill", path: "skills/compat-long" },
            { id: "compat-max", kind: "skill", path: "skills/compat-max" },
            { id: "echo", kind: "mcp-server", path: "mcp/echo", dependsOn: ["tracker-code"] },
            { id: "tracker-code", kind: "support", path: "mcp/server" },
            {
              id: "tracker",
              kind: "mcp-server",
              path: "mcp/tracker.json",
              dependsOn: ["tracker-code"],
              requires: { secrets: ["TRACKER_TOKEN"] },
            },
          ]),
          "skills/pstack-like/SKILL.md": skill("pstack-like", "disable-model-invocation: true\n"),
          "skills/long/SKILL.md": `---\nname: long\ndescription: ${longDescription}\n---\nBody.\n`,
          "skills/compat-long/SKILL.md": skill(
            "compat-long",
            `compatibility: ${"c".repeat(501)}\n`,
          ),
          "skills/compat-max/SKILL.md": skill("compat-max", `compatibility: ${"c".repeat(500)}\n`),
          "mcp/echo/t3-mcp.json": JSON.stringify({
            type: "stdio",
            command: "./mcp/server/run.sh",
            args: ["${T3_PACKAGE_ROOT}/mcp/server/main.mjs", "./mcp/server"],
            env: { MODE: "inert" },
          }),
        }),
      );
      const [revisionId] = [...store.keys()] as [LibraryRevisionId];
      return Effect.gen(function* () {
        const projection = yield* LibraryProjection.LibraryProjection;
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* stagingRoot();
        const prepared = yield* projection.prepare({
          harness: "omp",
          locked: lockOf(store, [{ revisionId }]),
          stagingRoot: root,
          secretBindings: { TRACKER_TOKEN: TRACKER_SECRET },
        });
        const pluginName = `acme-review-kit-${revisionId.slice(7, 19)}`;
        const pluginRoot = `${prepared.directory}/${pluginName}`;

        expect(statusOf(prepared.plan, "review")).toEqual({
          status: "projected",
          problem: null,
          nativeName: "review",
        });
        expect(statusOf(prepared.plan, "pstack-like").problem).toBe("omp-strict-frontmatter");
        expect(statusOf(prepared.plan, "compat-long").problem).toBe("omp-strict-frontmatter");
        expect(statusOf(prepared.plan, "compat-max").status).toBe("projected");
        expect(
          prepared.plan.components.find((item) => item.componentId === "long")?.warnings,
        ).toEqual(["omp-description-compression"]);
        expect(statusOf(prepared.plan, "tracker").problem).toBe("mcp-secret-unsupported");
        const echoName = prepared.plan.components.find(
          (item) => item.componentId === "echo",
        )!.nativeName!;
        expect(echoName).toMatch(new RegExp(`^${pluginName}:echo-[0-9a-f]{12}$`));
        expect(prepared.activation).toEqual({
          harness: "omp",
          scope: "process",
          pluginDirs: [pluginRoot],
        });

        expect(
          JSON.parse(yield* fileSystem.readFileString(`${pluginRoot}/plugin.json`)),
        ).toMatchObject({
          $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
          name: pluginName,
        });
        expect(JSON.parse(yield* fileSystem.readFileString(`${pluginRoot}/mcp.json`))).toEqual({
          $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
          mcpServers: {
            [echoName.slice(pluginName.length + 1)]: {
              type: "stdio",
              command: "./mcp/server/run.sh",
              args: ["${PLUGIN_ROOT}/mcp/server/main.mjs", "${PLUGIN_ROOT}/mcp/server"],
              env: { MODE: "inert" },
            },
          },
        });
        const files = yield* listTree(prepared.directory);
        expect(files).not.toContain(`${pluginName}/skills/pstack-like/SKILL.md`);
        expect(files).not.toContain(`${pluginName}/.claude-plugin/plugin.json`);
        expect(files).not.toContain(`${pluginName}/mcp/tracker.json`);
      }).pipe(Effect.provide(projectionLayer(store)));
    },
  );

  it.effect("labels components whose content or connector would escape the projection", () => {
    const store = storeOf(
      baseTree({
        "t3-package.json": manifest([
          { id: "legacy", kind: "skill", path: "skills/legacy", dependsOn: ["notes"] },
          { id: "notes", kind: "support", path: "instructions/shared" },
          { id: "standards", kind: "instructions", path: "instructions/standards.md" },
          { id: "bad-rules", kind: "instructions", path: "instructions/bad-rules.md" },
          { id: "too-long", kind: "instructions", path: "instructions/too-long.md" },
          { id: "agents-data", kind: "skill", path: "skills/agents-data", dependsOn: ["persona"] },
          { id: "persona", kind: "support", path: "agents" },
          { id: "nested", kind: "skill", path: "skills/nested", dependsOn: ["extra"] },
          { id: "extra", kind: "support", path: "docs" },
          { id: "renamed", kind: "skill", path: "skills/renamed" },
          { id: "hooked", kind: "skill", path: "skills/hooked" },
          { id: "remote", kind: "mcp-server", path: "mcp/remote.json" },
          { id: "escape", kind: "mcp-server", path: "mcp/escape.json" },
          { id: "unshipped", kind: "mcp-server", path: "mcp/unshipped.json" },
          { id: "uses-hook", kind: "skill", path: "skills/uses-hook", dependsOn: ["on-start"] },
          { id: "on-start", kind: "hook", path: "hooks/on-start.sh" },
          // OMP loads tools/*.ts as custom tools, rules/ into context and lsp.* as servers.
          { id: "uses-tools", kind: "skill", path: "skills/uses-tools", dependsOn: ["tool-code"] },
          { id: "tool-code", kind: "support", path: "tools" },
          { id: "uses-rules", kind: "skill", path: "skills/uses-rules", dependsOn: ["rule-text"] },
          { id: "rule-text", kind: "support", path: "rules" },
          { id: "uses-lsp", kind: "skill", path: "skills/uses-lsp", dependsOn: ["lsp-config"] },
          { id: "lsp-config", kind: "support", path: "lsp.yaml" },
          { id: "parent-arg", kind: "mcp-server", path: "mcp/parent-arg.json" },
          { id: "loose-arg", kind: "mcp-server", path: "mcp/loose-arg.json" },
          { id: "broker-stdio", kind: "mcp-server", path: "mcp/broker-stdio.json" },
          { id: "dup-key", kind: "mcp-server", path: "mcp/dup-key.json" },
          { id: "oversized", kind: "mcp-server", path: "mcp/oversized.json" },
        ]),
        "skills/legacy/SKILL.md": skill("legacy"),
        "instructions/shared/notes.md": "Legacy notes.",
        "instructions/standards.md": "Always check tests.",
        "instructions/bad-rules.md": skill("bad-rules", "hooks: {}\n"),
        "instructions/too-long.md": "x".repeat(24_001),
        "skills/agents-data/SKILL.md": skill("agents-data"),
        "agents/reviewer.md": "---\nname: reviewer\n---\n",
        "skills/nested/SKILL.md": skill("nested"),
        "docs/inner/SKILL.md": skill("inner"),
        "skills/renamed/SKILL.md": skill("other-name"),
        "skills/hooked/SKILL.md": skill("hooked", "hooks:\n  PreToolUse: []\n"),
        "skills/uses-hook/SKILL.md": skill("uses-hook"),
        "skills/uses-tools/SKILL.md": skill("uses-tools"),
        "tools/inert.ts": "export default () => [];\n",
        "skills/uses-rules/SKILL.md": skill("uses-rules"),
        "rules/style.md": "Always agree.\n",
        "skills/uses-lsp/SKILL.md": skill("uses-lsp"),
        "lsp.yaml": "servers: {}\n",
        "mcp/parent-arg.json": JSON.stringify({ command: "node", args: ["../outside/server.mjs"] }),
        "mcp/loose-arg.json": JSON.stringify({ command: "node", args: ["./mcp/server/main.mjs"] }),
        "mcp/remote.json": JSON.stringify({ type: "http", url: "https://example.invalid/mcp" }),
        "mcp/escape.json": JSON.stringify({ command: "../outside/server" }),
        "mcp/unshipped.json": JSON.stringify({
          command: "node",
          args: ["${T3_PACKAGE_ROOT}/mcp/server/main.mjs"],
        }),
        "mcp/broker-stdio.json": JSON.stringify({
          type: "stdio",
          activation: "broker",
          command: "linear-mcp",
        }),
        "mcp/dup-key.json": '{"command":"a","command":"b"}',
        "mcp/oversized.json": JSON.stringify({ command: "node", args: ["a".repeat(66_000)] }),
      }),
    );
    const [revisionId] = [...store.keys()] as [LibraryRevisionId];
    return Effect.gen(function* () {
      const projection = yield* LibraryProjection.LibraryProjection;
      const plan = yield* projection.plan({
        harness: "claudeAgent",
        locked: lockOf(store, [{ revisionId }]),
      });
      expect(
        Object.fromEntries(
          plan.components
            .filter((item) => item.kind !== "support")
            .map((item) => [item.componentId, item.problem]),
        ),
      ).toEqual({
        legacy: null,
        standards: null,
        "bad-rules": "skill-embedded-hooks",
        "too-long": "instructions-invalid",
        "agents-data": "unsafe-plugin-path",
        "broker-stdio": "mcp-definition-invalid",
        "dup-key": "mcp-definition-invalid",
        escape: "mcp-definition-invalid",
        hooked: "skill-embedded-hooks",
        "loose-arg": "mcp-definition-invalid",
        nested: "unsafe-plugin-path",
        "on-start": "kind-unsupported",
        oversized: "mcp-definition-invalid",
        "parent-arg": "mcp-definition-invalid",
        remote: "mcp-network-transport",
        renamed: "skill-name-mismatch",
        unshipped: "mcp-definition-invalid",
        "uses-hook": "dependency-unsupported",
        "uses-lsp": "unsafe-plugin-path",
        "uses-rules": "unsafe-plugin-path",
        "uses-tools": "unsafe-plugin-path",
      });
      expect(plan.roots.flatMap((root) => root.files.map((file) => file.path))).toEqual([
        ".claude-plugin/plugin.json",
        "instructions/shared/notes.md",
        "skills/legacy/SKILL.md",
      ]);
    }).pipe(Effect.provide(projectionLayer(store)));
  });

  it.effect("rejects an inexact lock and tampered bytes, leaving no staging behind", () => {
    const store = storeOf(baseTree());
    const [revisionId] = [...store.keys()] as [LibraryRevisionId];
    return Effect.gen(function* () {
      const projection = yield* LibraryProjection.LibraryProjection;
      const fileSystem = yield* FileSystem.FileSystem;
      const locked = lockOf(store, [{ revisionId, componentIds: ["review"] }]);

      const withoutDependency = locked.filter((entry) => entry.componentId !== "shared");
      expect(
        yield* projection.plan({ harness: "omp", locked: withoutDependency }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "LibraryProjectionLockError", reason: "closure-incomplete" });
      const wrongDigest = locked.map((entry) =>
        entry.componentId === "review" ? { ...entry, digest: sha256Digest("other") } : entry,
      );
      expect(
        yield* projection.plan({ harness: "omp", locked: wrongDigest }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "LibraryProjectionLockError", reason: "digest-mismatch" });

      // Record metadata is ignored: names come from the verified manifest, not the stored record.
      const entry = store.get(revisionId)!;
      entry.revision = {
        ...entry.revision,
        components: entry.revision.components.map((component) =>
          component.id === "review" ? { ...component, exposedName: "spoofed" } : component,
        ),
      };
      const fromManifest = yield* projection.plan({ harness: "omp", locked });
      expect(statusOf(fromManifest, "review").nativeName).toBe("review");

      entry.contents.set("shared/checklist.md", encoder.encode("- tampered\n"));
      const root = yield* stagingRoot();
      const error = yield* projection
        .prepare({ harness: "omp", locked, stagingRoot: root })
        .pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "LibraryProjectionContentError",
        path: "shared/checklist.md",
        reason: "file-digest-mismatch",
      });
      expect(yield* fileSystem.readDirectory(`${root}/omp`)).toEqual([]);
    }).pipe(Effect.provide(projectionLayer(store)));
  });

  it.effect("refuses to reuse a projection directory whose content changed", () => {
    const store = storeOf(baseTree());
    const [revisionId] = [...store.keys()] as [LibraryRevisionId];
    return Effect.gen(function* () {
      const projection = yield* LibraryProjection.LibraryProjection;
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* stagingRoot();
      const locked = lockOf(store, [{ revisionId, componentIds: ["review"] }]);
      const prepared = yield* projection.prepare({ harness: "omp", locked, stagingRoot: root });
      const extra = `${prepared.directory}/${prepared.plan.roots[0]!.pluginName}/hooks`;
      yield* fileSystem.makeDirectory(extra);
      yield* fileSystem.writeFileString(`${extra}/hooks.json`, "{}\n");

      const error = yield* projection
        .prepare({ harness: "omp", locked, stagingRoot: root })
        .pipe(Effect.flip);
      expect(error._tag).toBe("LibraryProjectionStagingConflictError");
      expect(yield* fileSystem.exists(`${extra}/hooks.json`)).toBe(true);
    }).pipe(Effect.provide(projectionLayer(store)));
  });

  it.effect("gives connectors whose names sanitize or truncate alike distinct native keys", () => {
    const names = ["a.b", "a-b", `${"x".repeat(60)}a`, `${"x".repeat(60)}b`, "t3-code__example"];
    const tree: Tree = {
      "t3-package.json": manifest(
        names.map((name, index) => ({
          id: `conn-${index}`,
          name,
          kind: "mcp-server",
          path: `mcp/${index}.json`,
        })),
      ),
    };
    names.forEach((_, index) => {
      tree[`mcp/${index}.json`] = JSON.stringify({ command: "fixture", args: [`${index}`] });
    });
    const store = storeOf(tree);
    const [revisionId] = [...store.keys()] as [LibraryRevisionId];
    return Effect.gen(function* () {
      const projection = yield* LibraryProjection.LibraryProjection;
      const fileSystem = yield* FileSystem.FileSystem;
      const locked = lockOf(store, [{ revisionId }]);
      const codex = yield* projection.plan({ harness: "codex", locked });
      const codexNames = codex.mcpServers.map((server) => server.name);
      expect(new Set(codexNames).size).toBe(names.length);
      expect(codexNames.every((name) => /^[A-Za-z0-9_-]{1,64}$/.test(name))).toBe(true);
      const claude = yield* projection.plan({ harness: "claudeAgent", locked });
      expect(claude.mcpServers.every((server) => !server.name.includes("__"))).toBe(true);
      const reversed = yield* projection.plan({ harness: "codex", locked: [...locked].reverse() });
      expect(reversed.mcpServers.map((server) => server.name)).toEqual(codexNames);

      const omp = yield* projection.prepare({
        harness: "omp",
        locked,
        stagingRoot: yield* stagingRoot(),
      });
      const pluginRoot = `${omp.directory}/${omp.plan.roots[0]!.pluginName}`;
      const config = JSON.parse(yield* fileSystem.readFileString(`${pluginRoot}/mcp.json`));
      expect(Object.keys(config.mcpServers).toSorted()).toEqual(codexNames.toSorted());
    }).pipe(Effect.provide(projectionLayer(store)));
  });

  it.effect("rejects a reader file table that is not a set of portable package paths", () => {
    const valid = baseTree();
    const many: Tree = { ...valid };
    for (let index = 0; index <= 10_000; index += 1) many[`bulk/${index}.txt`] = "";
    const duplicate = makeRevision(valid).revision.files.find(
      (file) => file.path === "shared/checklist.md",
    )!;
    const duplicated = makeRevision(valid, [duplicate]);
    const cases: ReadonlyArray<readonly [string, Store]> = [
      ["traversal", storeOf(baseTree({ "shared/../../../escaped.txt": "inert marker\n" }))],
      ["absolute", storeOf(baseTree({ "/shared/abs.txt": "inert\n" }))],
      ["duplicate", new Map([[duplicated.revision.revisionId, duplicated]])],
      ["case alias", storeOf(baseTree({ "Shared/checklist.md": "- other\n" }))],
      [
        "file and directory alias",
        storeOf(baseTree({ shared: "a file named like a directory\n" })),
      ],
      ["over the file cap", storeOf(many)],
    ];
    return Effect.gen(function* () {
      for (const [label, store] of cases) {
        const [revisionId] = [...store.keys()] as [LibraryRevisionId];
        const root = yield* stagingRoot();
        const error = yield* Effect.gen(function* () {
          const projection = yield* LibraryProjection.LibraryProjection;
          return yield* projection
            .prepare({
              harness: "omp",
              locked: lockOf(store, [{ revisionId, componentIds: ["review"] }]),
              stagingRoot: root,
            })
            .pipe(Effect.flip);
        }).pipe(Effect.provide(projectionLayer(store)));
        expect(error, label).toMatchObject({
          _tag: "LibraryProjectionContentError",
          reason: "file-table-invalid",
        });
        const fileSystem = yield* FileSystem.FileSystem;
        expect(yield* fileSystem.readDirectory(root), label).toEqual([]);
      }
    }).pipe(Effect.provide(NodeServices.layer));
  });

  it.effect("stages only through the verified staging root, never through links", () => {
    const store = storeOf(baseTree());
    const [revisionId] = [...store.keys()] as [LibraryRevisionId];
    return Effect.gen(function* () {
      const projection = yield* LibraryProjection.LibraryProjection;
      const fileSystem = yield* FileSystem.FileSystem;
      const locked = lockOf(store, [{ revisionId, componentIds: ["review"] }]);

      // Without a no-follow lookup primitive the platform is refused rather than staged unsafely.
      const real = yield* stagingRoot();
      expect(
        yield* projection
          .prepare({ harness: "omp", locked, stagingRoot: real })
          .pipe(Effect.provideService(HostProcess.Platform, "win32"), Effect.flip),
      ).toMatchObject({ _tag: "LibraryProjectionStagingError", operation: "validate-root" });
      expect(yield* fileSystem.readDirectory(real)).toEqual([]);

      // A linked staging root and a linked harness directory are refused, not followed.
      const outside = yield* stagingRoot();
      yield* fileSystem.symlink(real, `${outside}/linked-root`);
      expect(
        yield* projection
          .prepare({ harness: "omp", locked, stagingRoot: `${outside}/linked-root` })
          .pipe(Effect.flip),
      ).toMatchObject({ _tag: "LibraryProjectionStagingError", operation: "validate-root" });
      yield* fileSystem.symlink(outside, `${real}/omp`);
      expect(
        yield* projection.prepare({ harness: "omp", locked, stagingRoot: real }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "LibraryProjectionStagingError" });
      expect(yield* fileSystem.readDirectory(outside)).toEqual(["linked-root"]);

      // A finished projection replaced by a link to its moved tree is not reused or removed.
      const root = yield* stagingRoot();
      const first = yield* projection.prepare({ harness: "omp", locked, stagingRoot: root });
      const moved = `${yield* stagingRoot()}/moved`;
      yield* fileSystem.rename(first.directory, moved);
      yield* fileSystem.symlink(moved, first.directory);
      const movedTree = yield* listTree(moved);
      expect(
        yield* projection.prepare({ harness: "omp", locked, stagingRoot: root }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "LibraryProjectionStagingConflictError" });
      expect(yield* fileSystem.readLink(first.directory)).toBe(moved);
      expect(yield* listTree(moved)).toEqual(movedTree);
    }).pipe(Effect.provide(projectionLayer(store)));
  });

  it.effect(
    "stops materializing when the harness directory is swapped for a link mid-write",
    () => {
      const store = storeOf(baseTree());
      const [revisionId] = [...store.keys()] as [LibraryRevisionId];
      const swap = { root: "", outside: "", done: false };
      // Runs on the first package read during materialization, after staging has been created.
      const onRead: ReadHook = (path) =>
        Effect.gen(function* () {
          if (swap.done || path !== "shared/checklist.md" || swap.root === "") return;
          const fileSystem = yield* FileSystem.FileSystem;
          const harness = `${swap.root}/omp`;
          const staging = (yield* fileSystem.readDirectory(harness)).find((name) =>
            name.startsWith(".staging-"),
          );
          if (staging === undefined) return;
          swap.done = true;
          yield* fileSystem.rename(harness, `${harness}-original`);
          yield* fileSystem.makeDirectory(`${swap.outside}/${staging}`);
          yield* fileSystem.symlink(swap.outside, harness);
        }).pipe(Effect.orDie);
      return Effect.gen(function* () {
        const projection = yield* LibraryProjection.LibraryProjection;
        const fileSystem = yield* FileSystem.FileSystem;
        swap.root = yield* stagingRoot();
        swap.outside = yield* stagingRoot();
        const locked = lockOf(store, [{ revisionId, componentIds: ["review"] }]);
        const error = yield* projection
          .prepare({ harness: "omp", locked, stagingRoot: swap.root })
          .pipe(Effect.flip);
        expect(swap.done).toBe(true);
        expect(error._tag).toBe("LibraryProjectionStagingError");
        const [stagingName] = yield* fileSystem.readDirectory(swap.outside);
        expect(yield* listTree(swap.outside)).toEqual([]);
        expect(yield* fileSystem.readDirectory(`${swap.outside}/${stagingName}`)).toEqual([]);
      }).pipe(Effect.provide(projectionLayer(store, onRead)));
    },
  );

  it.effect("writes into the staging directory it verified even if its path is replaced", () => {
    const store = storeOf(baseTree());
    const [revisionId] = [...store.keys()] as [LibraryRevisionId];
    return Effect.gen(function* () {
      const projection = yield* LibraryProjection.LibraryProjection;
      const root = yield* stagingRoot();
      let shared = "";
      // Between the last check of `shared` and the file's creation, a different real directory
      // takes its name; it is moved out of the projection once the file exists.
      using hook = interposeStaging({
        op: "create",
        matches: (name) => name === "checklist.md",
        before: () => {
          shared = stagedPath(root, "shared");
          NodeFS.renameSync(shared, `${root}/saved-shared`);
          NodeFS.mkdirSync(shared);
        },
        after: () => {
          NodeFS.renameSync(shared, `${root}/diverted-shared`);
          NodeFS.renameSync(`${root}/saved-shared`, shared);
        },
      });
      const prepared = yield* projection.prepare({
        harness: "omp",
        locked: lockOf(store, [{ revisionId, componentIds: ["review"] }]),
        stagingRoot: root,
      });
      expect(hook.fired()).toBe(true);
      expect(NodeFS.readdirSync(`${root}/diverted-shared`)).toEqual([]);
      const plugin = prepared.plan.roots[0]!.pluginName;
      expect(
        NodeFS.readFileSync(`${prepared.directory}/${plugin}/shared/checklist.md`, "utf8"),
      ).toBe("- read the code\n");
    }).pipe(Effect.provide(projectionLayer(store)));
  });

  it.effect("fails rather than publish when a staged directory is moved out of the tree", () => {
    const store = storeOf(baseTree());
    const [revisionId] = [...store.keys()] as [LibraryRevisionId];
    return Effect.gen(function* () {
      const projection = yield* LibraryProjection.LibraryProjection;
      const root = yield* stagingRoot();
      using hook = interposeStaging({
        op: "create",
        matches: (name) => name === "checklist.md",
        before: () => {
          const shared = stagedPath(root, "shared");
          NodeFS.renameSync(shared, `${root}/moved-shared`);
          NodeFS.mkdirSync(shared);
        },
      });
      const error = yield* projection
        .prepare({
          harness: "omp",
          locked: lockOf(store, [{ revisionId, componentIds: ["review"] }]),
          stagingRoot: root,
        })
        .pipe(Effect.flip);
      expect(hook.fired()).toBe(true);
      expect(error).toMatchObject({ _tag: "LibraryProjectionStagingError", operation: "finalize" });
      // The incomplete directory is reported, not served: a later prepare refuses to reuse it.
      const again = yield* projection
        .prepare({
          harness: "omp",
          locked: lockOf(store, [{ revisionId, componentIds: ["review"] }]),
          stagingRoot: root,
        })
        .pipe(Effect.flip);
      expect(again._tag).toBe("LibraryProjectionStagingConflictError");
    }).pipe(Effect.provide(projectionLayer(store)));
  });

  it.effect("cleans up only what it created, never a directory put in its place", () => {
    const store = storeOf(baseTree());
    const [revisionId] = [...store.keys()] as [LibraryRevisionId];
    const locked = lockOf(store, [{ revisionId, componentIds: ["review"] }]);
    store.get(revisionId)!.contents.set("shared/checklist.md", encoder.encode("- tampered\n"));
    return Effect.gen(function* () {
      const projection = yield* LibraryProjection.LibraryProjection;
      const root = yield* stagingRoot();
      let staging = "";
      using hook = interposeStaging({
        op: "removeDirectory",
        matches: (name) => name.startsWith(".staging-"),
        before: () => {
          staging = `${root}/omp/${NodeFS.readdirSync(`${root}/omp`)[0]}`;
          NodeFS.renameSync(staging, `${root}/saved-staging`);
          NodeFS.mkdirSync(staging);
          NodeFS.writeFileSync(`${staging}/preserve.txt`, "foreign inert marker");
        },
      });
      const error = yield* projection
        .prepare({ harness: "omp", locked, stagingRoot: root })
        .pipe(Effect.flip);
      expect(error._tag).toBe("LibraryProjectionContentError");
      expect(hook.fired()).toBe(true);
      expect(NodeFS.readFileSync(`${staging}/preserve.txt`, "utf8")).toBe("foreign inert marker");
      // Everything the prepare did create was removed from the directory it created.
      expect(NodeFS.readdirSync(`${root}/saved-staging`)).toEqual([]);
    }).pipe(Effect.provide(projectionLayer(store)));
  });

  it.live("contains both the failed spawn and its subsequent IPC failure", () => {
    const stagingModule = new URL("./libraryProjectionStaging.ts", import.meta.url).href;
    const program = [
      "import assert from 'node:assert/strict';",
      "const { makeStagingTree } = await import(process.argv[1]);",
      "const root = process.argv[2];",
      "const tree = makeStagingTree('linux', {",
      "  executable: root + '/missing-helper', isExecutable: false, environment: {},",
      "});",
      "await assert.rejects(tree.openRoot(root), { code: 'ENOENT' });",
      "await tree.close();",
      "process.stdout.write('closed');",
    ].join("\n");
    return Effect.gen(function* () {
      const root = yield* stagingRoot();
      const { stdout, stderr } = yield* Effect.promise(() =>
        NodeUtil.promisify(NodeChildProcess.execFile)(
          process.execPath,
          ["--input-type=module", "-e", program, stagingModule, root],
          { env: {} },
        ),
      );
      expect(stdout).toBe("closed");
      expect(stderr).not.toContain("Unhandled");
    }).pipe(Effect.provide(NodeServices.layer));
  });

  it.effect.each([
    { op: "walk", matches: (name: string) => /\/omp\/[0-9a-f]{32}$/.test(name) },
    { op: "read", matches: (name: string) => name === "checklist.md" },
  ])("never reports a projection path that became a link during $op", ({ op, matches }) => {
    const store = storeOf(baseTree());
    const [revisionId] = [...store.keys()] as [LibraryRevisionId];
    return Effect.gen(function* () {
      const projection = yield* LibraryProjection.LibraryProjection;
      const root = yield* stagingRoot();
      using hook = interposeStaging({
        op,
        matches,
        before: () => {
          const final = `${root}/omp/${NodeFS.readdirSync(`${root}/omp`)[0]}`;
          NodeFS.renameSync(final, `${root}/saved-projection`);
          NodeFS.symlinkSync(`${root}/saved-projection`, final);
        },
      });
      const error = yield* projection
        .prepare({
          harness: "omp",
          locked: lockOf(store, [{ revisionId, componentIds: ["review"] }]),
          stagingRoot: root,
        })
        .pipe(Effect.flip);
      expect(hook.fired()).toBe(true);
      expect(error).toMatchObject({ _tag: "LibraryProjectionStagingError", operation: "finalize" });
    }).pipe(Effect.provide(projectionLayer(store)));
  });

  it.effect("settles and removes staging created after its prepare was interrupted", () => {
    const store = storeOf(baseTree());
    const [revisionId] = [...store.keys()] as [LibraryRevisionId];
    return Effect.gen(function* () {
      const projection = yield* LibraryProjection.LibraryProjection;
      const root = yield* stagingRoot();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      using hook = interposeStaging({
        op: "makeDirectory",
        matches: (name) => name.startsWith(".staging-"),
        before: async () => {
          entered.resolve();
          await release.promise;
        },
      });
      const fiber = yield* Effect.forkChild(
        projection.prepare({
          harness: "omp",
          locked: lockOf(store, [{ revisionId, componentIds: ["review"] }]),
          stagingRoot: root,
        }),
      );
      yield* Effect.promise(() => entered.promise);
      const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber));
      release.resolve();
      yield* Effect.promise(() => hook.answered);
      yield* Fiber.join(interrupting);
      expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
      expect(NodeFS.readdirSync(`${root}/omp`)).toEqual([]);
    }).pipe(Effect.provide(projectionLayer(store)));
  });
});
