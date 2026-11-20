// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { LibraryGithubSource } from "@t3tools/contracts/library";
import type { LibrarySourceInspectionView } from "@t3tools/contracts/librarySource";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as LibrarySources from "./LibrarySources.ts";
import * as PackageLibrary from "./PackageLibrary.ts";
import { planLibraryProjection } from "./libraryProjectionPlan.ts";
import { buildRevision } from "./libraryRevision.ts";
import { resolveSelection } from "./librarySelection.ts";
import { inferLibraryPackage } from "./librarySourceInference.ts";

// An inert, in-memory GitHub: refs, git trees and raw blobs served the way the API and raw origin
// shape them, so the production URL parsing, JSON decoding, blob verification, inference, scan
// and storage all run for real. Nothing here executes fixture content or touches the network.

interface FixtureFile {
  readonly content: string | Uint8Array;
  readonly mode?: "100644" | "100755" | "120000";
}
type FixtureTree = Record<string, FixtureFile | { readonly gitlink: string }>;

const sha1 = (value: Uint8Array | string) =>
  NodeCrypto.createHash("sha1").update(value).digest("hex");
const bytesOf = (content: string | Uint8Array) =>
  typeof content === "string" ? new TextEncoder().encode(content) : content;
const blobSha = (bytes: Uint8Array) =>
  NodeCrypto.createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");

const skill = (name: string, body: string, extra = "") =>
  `---\nname: ${name}\ndescription: Inert fixture skill ${name}.\n${extra}---\n\n${body}\n`;

// Shape of cursor/plugins@93b916d4a1e806507e22f4716b352fa91f2b227e (pstack-static.json): source
// tree with plugin manifests, skills, agents, automations, docs and assets; a generated Claude
// distribution elsewhere in the repository. Contents are synthetic and inert.
const PSTACK: FixtureTree = {
  "pstack/plugin.json": {
    content: JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "pstack",
      version: "0.15.43",
      description: "Inert fixture of a pstack-shaped package.",
      license: "MIT",
    }),
  },
  "pstack/.cursor-plugin/plugin.json": {
    content: JSON.stringify({ name: "pstack", skills: "./skills/", agents: "./agents/" }),
  },
  "pstack/.gitignore": { content: "node_modules\n" },
  "pstack/LICENSE": { content: "MIT fixture\n" },
  "pstack/README.md": { content: "# fixture\n" },
  "pstack/assets/logo.png": { content: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]) },
  "pstack/docs/principles.md": { content: "Shared principles.\n" },
  "pstack/skills/architect/SKILL.md": {
    content: skill("architect", "Read ../docs/principles.md.", "disable-model-invocation: true\n"),
  },
  "pstack/skills/bro/SKILL.md": { content: skill("bro", "Plain skill.") },
  "pstack/skills/ketchup/SKILL.md": {
    content: skill("ketchup", "Follow ../bro/SKILL.md first."),
  },
  "pstack/skills/poteto-mode/SKILL.md": { content: skill("poteto-mode", "Run nothing.") },
  "pstack/skills/poteto-mode/scripts/bootstrap.ts": {
    content: "throw new Error('inert fixture: never executed');\n",
    mode: "100755",
  },
  "pstack/agents/poteto-agent.md": {
    content: "---\nname: poteto-agent\nmodel: inherit\nis_background: true\n---\n",
  },
  "pstack/automations/benny/README.md": { content: "Cursor automation.\n" },
  "pstack/automations/benny/skills/setup-benny/SKILL.md": {
    content: skill("setup-benny", "Automation skill."),
  },
  "pstack/vendor/sub": { gitlink: "c".repeat(40) },
  "harness/pstack/claude-code/.claude-plugin/plugin.json": {
    content: JSON.stringify({ name: "pstack", version: "0.15.43", license: "MIT" }),
  },
  "harness/pstack/claude-code/plugin.json": { content: JSON.stringify({ name: "pstack" }) },
  "harness/pstack/claude-code/skills/bro/SKILL.md": { content: skill("bro", "Plain skill.") },
  "harness/pstack/claude-code/agents/poteto-agent.md": {
    content: "---\nname: poteto-agent\n---\n",
  },
  "harness/pstack/claude-code/docs/principles.md": { content: "Shared principles.\n" },
  "declared/t3-package.json": {
    content: JSON.stringify({
      schemaVersion: 1,
      packageId: "declared-fixture",
      components: [{ id: "lint", kind: "skill", path: "skills/lint" }],
    }),
  },
  "declared/skills/lint/SKILL.md": { content: skill("lint", "Declared.") },
  "single/SKILL.md": { content: skill("single-skill", "One skill.") },
  "single/reference.md": { content: "Reference.\n" },
  "linky/skills/a/SKILL.md": { content: skill("a", "A.") },
  "linky/skills/a/escape": { content: "../../../etc", mode: "120000" },
  "secret/skills/a/SKILL.md": { content: skill("a", "A.") },
  "secret/skills/a/.env": { content: "INERT=1\n" },
  "collide/skills/a/SKILL.md": { content: skill("a", "A.") },
  "collide/docs/A.txt": { content: "A\n" },
  "collide/DOCS/b.txt": { content: "b\n" },
  "README.md": { content: "repository root\n" },
};

interface Request {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

function makeGithub(initial: {
  readonly refs: Record<string, string>;
  readonly commits: Record<string, FixtureTree>;
}) {
  const refs = { ...initial.refs };
  const requests: Array<Request> = [];
  const overrides: {
    raw?: (path: string, bytes: Uint8Array) => Uint8Array;
    rateLimited?: boolean;
    truncated?: boolean;
    truncatedLevel?: boolean;
    sizeOverride?: number;
    blockRaw?: { started: Deferred.Deferred<void>; interrupted: { value: boolean } };
  } = {};
  const trees = new Map<string, ReadonlyArray<Record<string, unknown>>>();
  const recursive = new Map<string, ReadonlyArray<Record<string, unknown>>>();
  const raw = new Map<string, Uint8Array>();

  for (const [commit, tree] of Object.entries(initial.commits)) {
    const treeSha = (dir: string) => (dir === "" ? commit : sha1(`tree:${commit}:${dir}`));
    const dirs = new Set<string>([""]);
    for (const path of Object.keys(tree)) {
      const parts = path.split("/");
      for (let index = 1; index < parts.length; index += 1)
        dirs.add(parts.slice(0, index).join("/"));
    }
    const entryOf = (path: string, relative: string): Record<string, unknown> => {
      const value = tree[path];
      if (value === undefined)
        return { path: relative, mode: "040000", type: "tree", sha: treeSha(path) };
      if ("gitlink" in value)
        return { path: relative, mode: "160000", type: "commit", sha: value.gitlink };
      const bytes = bytesOf(value.content);
      raw.set(`${commit}/${path}`, bytes);
      return {
        path: relative,
        mode: value.mode ?? "100644",
        type: "blob",
        sha: blobSha(bytes),
        size: bytes.byteLength,
        url: "https://api.github.com/ignored",
      };
    };
    for (const dir of dirs) {
      const prefix = dir === "" ? "" : `${dir}/`;
      const children = new Set<string>();
      const all: Array<Record<string, unknown>> = [];
      for (const path of [...dirs, ...Object.keys(tree)]) {
        if (path === dir || !path.startsWith(prefix)) continue;
        const relative = path.slice(prefix.length);
        if (!relative.includes("/")) children.add(path);
        all.push(entryOf(path, relative));
      }
      trees.set(
        treeSha(dir),
        [...children].map((path) => entryOf(path, path.slice(prefix.length))),
      );
      recursive.set(treeSha(dir), all);
    }
  }

  const json = (value: unknown) => ({
    status: 200,
    rateLimited: false,
    body: new TextEncoder().encode(JSON.stringify(value)),
  });
  const status = (code: number) => ({ status: code, rateLimited: false, body: new Uint8Array() });

  const transport = LibrarySources.LibraryGithubTransport.of({
    get: (request) =>
      Effect.gen(function* () {
        requests.push({ url: request.url, headers: request.headers });
        const respond = (response: LibrarySources.LibraryGithubResponse) =>
          response.body.byteLength > request.maxBytes
            ? Effect.fail(new LibrarySources.LibraryGithubSourceError({ reason: "source-limit" }))
            : Effect.succeed(response);
        if (overrides.rateLimited)
          return { status: 403, rateLimited: true, body: new Uint8Array() };
        const url = new URL(request.url);
        if (url.origin === LibrarySources.GITHUB_API_ORIGIN) {
          const commitMatch = /^\/repos\/fixture-org\/plugins\/commits\/(.+)$/.exec(url.pathname);
          if (commitMatch) {
            const ref = commitMatch[1]!.split("/").map(decodeURIComponent).join("/");
            const commit = refs[ref];
            return yield* respond(
              commit === undefined
                ? status(422)
                : { status: 200, rateLimited: false, body: new TextEncoder().encode(commit) },
            );
          }
          const treeMatch = /^\/repos\/fixture-org\/plugins\/git\/trees\/([0-9a-f]{40})$/.exec(
            url.pathname,
          );
          if (treeMatch) {
            const deep = url.search === "?recursive=1";
            const entries = (deep ? recursive : trees).get(treeMatch[1]!);
            if (entries === undefined) return yield* respond(status(404));
            return yield* respond(
              json({
                sha: treeMatch[1],
                url: "https://api.github.com/ignored",
                truncated: deep ? overrides.truncated === true : overrides.truncatedLevel === true,
                tree: entries.map((entry) =>
                  overrides.sizeOverride !== undefined && entry.type === "blob"
                    ? { ...entry, size: overrides.sizeOverride }
                    : entry,
                ),
              }),
            );
          }
          return yield* respond(status(404));
        }
        const rawMatch = /^\/fixture-org\/plugins\/([0-9a-f]{40})\/(.+)$/.exec(url.pathname);
        if (rawMatch === null) return yield* respond(status(404));
        if (overrides.blockRaw) {
          const block = overrides.blockRaw;
          yield* Deferred.succeed(block.started, undefined);
          return yield* Effect.never.pipe(
            Effect.onInterrupt(() => Effect.sync(() => (block.interrupted.value = true))),
          );
        }
        const path = rawMatch[2]!.split("/").map(decodeURIComponent).join("/");
        const bytes = raw.get(`${rawMatch[1]}/${path}`);
        if (bytes === undefined) return yield* respond(status(404));
        return yield* respond({
          status: 200,
          rateLimited: false,
          body: overrides.raw ? overrides.raw(path, bytes) : bytes,
        });
      }),
  });
  return { transport, requests, refs, overrides };
}

const C1 = "1".repeat(40);
const C2 = "2".repeat(40);
const C3 = "3".repeat(40);

const setup = (github: ReturnType<typeof makeGithub>) =>
  Effect.gen(function* () {
    const context = yield* LibrarySources.layer.pipe(
      Layer.provideMerge(PackageLibrary.layer),
      Layer.provide(Layer.succeed(LibrarySources.LibraryGithubTransport, github.transport)),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "library-sources-" })),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer)),
      Layer.fresh,
      Layer.build,
    );
    return {
      sources: Context.get(context, LibrarySources.LibrarySources),
      library: Context.get(context, PackageLibrary.PackageLibrary),
      fs: Context.get(context, FileSystem.FileSystem),
      config: Context.get(context, ServerConfig.ServerConfig),
    };
  });

const fixture = () =>
  makeGithub({
    refs: { main: C1, "feature/x": C1, release: C2, "release/v1": C1 },
    commits: {
      [C1]: PSTACK,
      [C2]: PSTACK,
      [C3]: { ...PSTACK, "pstack/docs/new.md": { content: "new\n" } },
    },
  });
const url = (rest: string) => `https://github.com/fixture-org/plugins/tree/${rest}`;
const github = (rest: string, layout: LibraryGithubSource["layout"] = "package") => ({
  source: { kind: "github" as const, url: url(rest), layout },
});
const componentById = (view: LibrarySourceInspectionView, id: string) =>
  view.components.find((component) => component.id === id);
const notice = (view: LibrarySourceInspectionView, code: string) =>
  view.notices.find((entry) => entry.code === code);

it.effect(
  "imports an inspected pstack-style subtree at its exact commit without executing or reshaping it",
  () =>
    Effect.gen(function* () {
      const gh = fixture();
      const { sources, library, fs, config } = yield* setup(gh);
      const view = yield* sources.inspect(github("main/pstack"));

      expect(view.source).toEqual({
        kind: "github",
        owner: "fixture-org",
        repo: "plugins",
        ref: "main",
        commit: C1,
        path: "pstack",
        layout: "package",
      });
      expect(view.manifest).toBe("generated");
      expect(view.summary.packageId).toBe("pstack");
      expect(view.summary.version).toBe("0.15.43");
      // Only the selected subtree: nothing from the Claude distribution or the repository root.
      expect(view.files.every((file) => !file.path.startsWith("harness/"))).toBe(true);
      expect(view.files.some((file) => file.path === "README.md")).toBe(true);
      expect(view.files.find((file) => file.path.endsWith("bootstrap.ts"))?.executable).toBe(true);
      expect(view.excluded).toEqual(["vendor/sub"]);

      expect(componentById(view, "ketchup")?.closure).toEqual([
        "bro",
        "ketchup",
        "support-assets",
        "support-docs",
        "support-gitignore",
        "support-license",
        "support-readme-md",
      ]);
      expect(componentById(view, "agent-poteto-agent")?.kind).toBe("agent");
      expect(componentById(view, "support-automations")).toBeUndefined();
      expect(notice(view, "agents-unsupported")?.paths).toEqual(["agents/poteto-agent.md"]);
      expect(notice(view, "automations-unsupported")?.paths).toEqual(["automations"]);
      expect(notice(view, "nested-skills")?.paths).toEqual([
        "automations/benny/skills/setup-benny/SKILL.md",
      ]);
      expect(notice(view, "executable-content")?.paths).toEqual([
        "skills/poteto-mode/scripts/bootstrap.ts",
      ]);
      expect(notice(view, "gitlinks-skipped")?.paths).toEqual(["vendor/sub"]);

      const omp = view.compatibility.find((entry) => entry.harness === "omp")!;
      const codex = view.compatibility.find((entry) => entry.harness === "codex")!;
      expect(omp.components.find((c) => c.componentId === "architect")).toMatchObject({
        status: "unsupported",
        problem: "omp-strict-frontmatter",
      });
      expect(omp.components.find((c) => c.componentId === "bro")?.status).toBe("projected");
      expect(codex.components.find((c) => c.componentId === "architect")?.status).toBe("projected");
      expect(codex.components.find((c) => c.componentId === "agent-poteto-agent")?.problem).toBe(
        "kind-unsupported",
      );

      // Fixed origins, no credentials, and blob downloads only by exact commit.
      for (const request of gh.requests) {
        expect([LibrarySources.GITHUB_API_ORIGIN, LibrarySources.GITHUB_RAW_ORIGIN]).toContain(
          new URL(request.url).origin,
        );
        expect(Object.keys(request.headers).toSorted()).toEqual([
          "accept",
          "user-agent",
          "x-github-api-version",
        ]);
        if (request.url.startsWith(LibrarySources.GITHUB_RAW_ORIGIN)) {
          expect(request.url).toContain(`/fixture-org/plugins/${C1}/pstack/`);
        }
      }

      expect(yield* library.listPackages()).toEqual([]);
      const imported = yield* sources.import({
        source: view.source,
        expectedRevisionId: view.summary.revisionId,
        confirmed: true,
      });
      expect(imported.summary.revisionId).toBe(view.summary.revisionId);
      expect(imported.summary.importedAt).not.toBeNull();
      const stored = yield* library.readRevisionFile({
        packageId: imported.summary.packageId,
        revisionId: imported.summary.revisionId,
        path: "skills/poteto-mode/scripts/bootstrap.ts",
      });
      expect(new TextDecoder().decode(stored)).toBe(
        "throw new Error('inert fixture: never executed');\n",
      );
      const provenance = yield* fs.readFileString(
        `${config.stateDir}/library/revisions/pstack/${view.summary.revisionId.slice(7)}.local.json`,
      );
      expect(JSON.parse(provenance).source).toEqual(view.source);
    }).pipe(Effect.scoped),
);

it.effect("fails a stale preview instead of importing a moved ref or different bytes", () =>
  Effect.gen(function* () {
    const gh = fixture();
    const { sources, library } = yield* setup(gh);
    const view = yield* sources.inspect(github("main/pstack"));
    gh.refs.main = C3;
    const moved = yield* sources
      .import({ source: view.source, expectedRevisionId: view.summary.revisionId, confirmed: true })
      .pipe(Effect.flip);
    expect(moved.reason).toBe("source-changed");

    const pinned = yield* sources.inspect(github(`${C1}/pstack`));
    expect(pinned.source.ref).toBe(C1);
    const changed = yield* sources
      .import({
        source: { ...pinned.source, commit: C3, ref: C3 },
        expectedRevisionId: pinned.summary.revisionId,
        confirmed: true,
      })
      .pipe(Effect.flip);
    expect(changed.reason).toBe("source-changed");
    expect(yield* library.listPackages()).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect("recognizes the author's Claude distribution only when it is chosen", () =>
  Effect.gen(function* () {
    const { sources } = yield* setup(fixture());
    const plain = yield* sources.inspect(github("main/harness/pstack/claude-code"));
    expect(plain.summary.packageId).toBe("pstack");
    expect(notice(plain, "claude-distribution")).toBeUndefined();

    const claude = yield* sources.inspect(
      github("main/harness/pstack/claude-code", "claude-distribution"),
    );
    expect(claude.summary.packageId).toBe("pstack-claude");
    expect(claude.source.layout).toBe("claude-distribution");
    expect(notice(claude, "claude-distribution")?.paths).toEqual([".claude-plugin/plugin.json"]);
    expect(claude.files.some((file) => file.path === ".claude-plugin/plugin.json")).toBe(true);
    expect(claude.summary.revisionId).not.toBe(plain.summary.revisionId);

    const mismatch = yield* sources
      .inspect(github("main/pstack", "claude-distribution"))
      .pipe(Effect.flip);
    expect(mismatch.reason).toBe("layout-mismatch");
  }).pipe(Effect.scoped),
);

it.effect("keeps a declared manifest and places a single skill where harnesses discover it", () =>
  Effect.gen(function* () {
    const { sources } = yield* setup(fixture());
    const declared = yield* sources.inspect(github("main/declared"));
    expect(declared.manifest).toBe("declared");
    expect(declared.summary.packageId).toBe("declared-fixture");
    expect(notice(declared, "generated-manifest")).toBeUndefined();

    const single = yield* sources.inspect(github("main/single"));
    expect(single.summary.packageId).toBe("single-skill");
    expect(single.files.map((file) => file.path)).toEqual([
      "skills/single-skill/SKILL.md",
      "skills/single-skill/reference.md",
      "t3-package.json",
    ]);
    expect(notice(single, "rerooted")?.paths).toEqual(["skills/single-skill"]);
  }).pipe(Effect.scoped),
);

it.effect("resolves slash refs, reports ambiguity and missing refs or paths", () =>
  Effect.gen(function* () {
    const gh = fixture();
    const { sources } = yield* setup(gh);
    const slash = yield* sources.inspect(github("feature/x/pstack"));
    expect(slash.source).toMatchObject({ ref: "feature/x", path: "pstack", commit: C1 });
    // `release` and `release/v1` both resolve, so the split of `release/v1/pstack` is ambiguous.
    expect((yield* sources.inspect(github("release/v1/pstack")).pipe(Effect.flip)).reason).toBe(
      "ref-ambiguous",
    );
    expect((yield* sources.inspect(github("nope/pstack")).pipe(Effect.flip)).reason).toBe(
      "ref-not-found",
    );
    expect(
      (yield* sources.inspect(github(`${C2.replace(/2/g, "9")}/pstack`)).pipe(Effect.flip)).reason,
    ).toBe("ref-not-found");
    expect((yield* sources.inspect(github("main/missing")).pipe(Effect.flip)).reason).toBe(
      "path-not-found",
    );
    expect((yield* sources.inspect(github("main/README.md")).pipe(Effect.flip)).reason).toBe(
      "path-not-found",
    );
  }).pipe(Effect.scoped),
);

it.effect(
  "rejects malformed and credential-bearing URLs before any request, without echoing them",
  () =>
    Effect.gen(function* () {
      const gh = fixture();
      const { sources } = yield* setup(gh);
      for (const bad of [
        "http://github.com/fixture-org/plugins/tree/main",
        "https://gitlab.com/fixture-org/plugins/tree/main",
        "https://www.github.com/fixture-org/plugins/tree/main",
        "https://user:ghp_inertFixtureToken@github.com/fixture-org/plugins/tree/main",
        "https://github.com/fixture-org/plugins/tree/main?token=ghp_inertFixtureToken",
        "https://github.com/fixture-org/plugins/tree/main#ghp_inertFixtureToken",
        "https://github.com:8443/fixture-org/plugins/tree/main",
        "https://github.com/fixture-org/plugins",
        "https://github.com/fixture-org/plugins/blob/main/pstack/README.md",
        "https://github.com/fixture-org/plugins/tree/main/../secret",
        "https://github.com/fixture-org/plugins/tree/main/%2e%2e/secret",
        "https://github.com/fixture-org/plugins/tree/main/pstack%2Fskills",
        "https://github.com/fixture-org/plugins/tree/main\\pstack",
        "https://github.com/-bad-/plugins/tree/main",
        "https://github.com/fixture-org/plugins.git/tree/main",
        "https://github.com/fixture-org/plugins/tree/.hidden",
        "not a url",
      ]) {
        const error = yield* sources
          .inspect({ source: { kind: "github", url: bad, layout: "package" } })
          .pipe(Effect.flip);
        expect(error.reason).toBe("url-invalid");
        expect(JSON.stringify(error)).not.toContain("ghp_");
        expect(error.message).not.toContain("ghp_");
      }
      expect(gh.requests).toEqual([]);
    }).pipe(Effect.scoped),
);

it.effect(
  "rejects unsafe entries, oversized listings, tampered blobs and rate limits without storing",
  () =>
    Effect.gen(function* () {
      const gh = fixture();
      const { sources, library } = yield* setup(gh);
      const reason = (rest: string) =>
        sources.inspect(github(rest)).pipe(
          Effect.flip,
          Effect.map((error) => error.reason),
        );
      expect(yield* reason("main/linky")).toBe("source-invalid");
      expect(yield* reason("main/secret")).toBe("source-invalid");

      gh.overrides.truncated = true;
      expect(yield* reason("main/pstack")).toBe("source-limit");
      gh.overrides.truncated = false;
      // A truncated parent may omit the requested folder; that is a limit, not a missing path.
      gh.overrides.truncatedLevel = true;
      expect(yield* reason("main/pstack")).toBe("source-limit");
      gh.overrides.truncatedLevel = false;

      const beforeCollision = gh.requests.length;
      expect(yield* reason("main/collide")).toBe("source-invalid");
      expect(
        gh.requests
          .slice(beforeCollision)
          .some((request) => request.url.startsWith(LibrarySources.GITHUB_RAW_ORIGIN)),
      ).toBe(false);

      gh.overrides.sizeOverride = 1024 * 1024;
      const before = gh.requests.length;
      expect(yield* reason("main/pstack")).toBe("source-limit");
      expect(
        gh.requests
          .slice(before)
          .some((request) => request.url.startsWith(LibrarySources.GITHUB_RAW_ORIGIN)),
      ).toBe(false);
      delete gh.overrides.sizeOverride;

      gh.overrides.raw = (path, bytes) =>
        path.endsWith("bro/SKILL.md")
          ? bytes.map((byte, index) => (index === 0 ? 0x2b : byte))
          : bytes;
      expect(yield* reason("main/pstack")).toBe("source-invalid");
      gh.overrides.raw = (path, bytes) =>
        path.endsWith("bro/SKILL.md") ? new Uint8Array(bytes.byteLength + 64) : bytes;
      expect(yield* reason("main/pstack")).toBe("source-limit");
      delete gh.overrides.raw;

      gh.overrides.rateLimited = true;
      expect(yield* reason("main/pstack")).toBe("rate-limited");
      expect(yield* library.listPackages()).toEqual([]);
    }).pipe(Effect.scoped),
);

it.effect("stops downloads when the request is interrupted or stalls, and stores nothing", () =>
  Effect.gen(function* () {
    const gh = fixture();
    const { sources, library } = yield* setup(gh);
    const started = yield* Deferred.make<void>();
    const interrupted = { value: false };
    gh.overrides.blockRaw = { started, interrupted };
    const fiber = yield* sources.inspect(github("main/pstack")).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    const exit = yield* Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)));
    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(interrupted.value).toBe(true);
    expect(yield* library.listPackages()).toEqual([]);

    // A transport that never answers is bounded by the whole-operation deadline.
    const stalled = yield* Deferred.make<void>();
    const stalledInterrupted = { value: false };
    gh.overrides.blockRaw = { started: stalled, interrupted: stalledInterrupted };
    const pending = yield* sources.inspect(github("main/pstack")).pipe(Effect.forkChild);
    yield* Deferred.await(stalled);
    yield* TestClock.adjust(LibrarySources.OPERATION_TIMEOUT);
    const timedOut = yield* Fiber.join(pending).pipe(Effect.flip);
    expect(timedOut.reason).toBe("source-unreachable");
    expect(stalledInterrupted.value).toBe(true);
    expect(yield* library.listPackages()).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect("live transport stays on fixed origins, never follows redirects and caps bodies", () =>
  Effect.gen(function* () {
    const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
    const errorBody = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new Uint8Array(1024)),
    });
    const responses: Array<Response> = [
      new Response(null, { status: 302, headers: { location: "https://example.invalid/" } }),
      new Response("x".repeat(65)),
      new Response(errorBody, { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
      new Response("1".repeat(40)),
    ];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), init });
      return responses.shift()!;
    }) as typeof globalThis.fetch;
    const context = yield* LibrarySources.layerTransport.pipe(
      Layer.provide(FetchHttpClient.layer),
      Layer.build,
    );
    const transport = Context.get(context, LibrarySources.LibraryGithubTransport);
    const get = (url: string, maxBytes = 64) =>
      transport
        .get({ url, headers: { accept: "*/*" }, maxBytes })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, fakeFetch));

    expect((yield* get("https://example.invalid/x").pipe(Effect.flip)).reason).toBe("url-invalid");
    expect(seen).toEqual([]);
    expect((yield* get(`${LibrarySources.GITHUB_API_ORIGIN}/repos/a/b`)).status).toBe(302);
    expect(seen[0]!.init).toMatchObject({ redirect: "manual", credentials: "omit" });
    expect(
      (yield* get(`${LibrarySources.GITHUB_RAW_ORIGIN}/a/b/c/file`).pipe(Effect.flip)).reason,
    ).toBe("source-limit");
    expect(yield* get(`${LibrarySources.GITHUB_API_ORIGIN}/repos/a/b`)).toMatchObject({
      status: 403,
      rateLimited: true,
    });
    // An unread error body is aborted, and so released by fetch, when the exchange ends.
    expect(seen[2]!.init?.signal?.aborted).toBe(true);
    const ok = yield* get(`${LibrarySources.GITHUB_API_ORIGIN}/repos/a/b`);
    expect(new TextDecoder().decode(ok.body)).toBe("1".repeat(40));
    expect(seen.every((request) => !new Headers(request.init?.headers).has("authorization"))).toBe(
      true,
    );
  }).pipe(Effect.scoped),
);

it.effect("live transport fails a stalled response or body at its deadline and aborts it", () =>
  Effect.gen(function* () {
    for (const phase of ["headers", "body"] as const) {
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => (markStarted = resolve));
      let signal: AbortSignal | undefined;
      const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        signal = init?.signal ?? undefined;
        markStarted();
        if (phase === "headers") {
          return await new Promise<Response>((_resolve, reject) =>
            signal!.addEventListener("abort", () => reject(new Error("inert abort")), {
              once: true,
            }),
          );
        }
        return new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) }));
      }) as typeof globalThis.fetch;
      const context = yield* LibrarySources.layerTransport.pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.build,
      );
      const transport = Context.get(context, LibrarySources.LibraryGithubTransport);
      const fiber = yield* transport
        .get({ url: `${LibrarySources.GITHUB_API_ORIGIN}/repos/a/b`, headers: {}, maxBytes: 64 })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, fakeFetch), Effect.forkChild);
      yield* Effect.promise(() => started);
      yield* TestClock.adjust(LibrarySources.REQUEST_TIMEOUT);
      expect((yield* Fiber.join(fiber).pipe(Effect.flip)).reason).toBe("source-unreachable");
      expect(signal?.aborted).toBe(true);
    }
  }).pipe(Effect.scoped),
);

it("a generated manifest keeps a bare skills folder's shared files and ignores listing order", () => {
  const entry = (path: string, content: string) => ({
    path,
    bytes: bytesOf(content),
    executable: false,
  });
  const generated = (entries: ReadonlyArray<ReturnType<typeof entry>>) => {
    const inferred = inferLibraryPackage({ entries, layout: "package", fallbackName: "bare" });
    if (!inferred.ok) throw new Error(inferred.reason);
    return inferred.files;
  };
  const withAgents = [
    entry("agents/two.md", "two"),
    entry("skills/lint/SKILL.md", skill("lint", "Lint.")),
    entry("agents/one.md", "one"),
  ];
  expect(generated(withAgents.toReversed())).toEqual(generated(withAgents));

  const files = generated([
    entry("lint/SKILL.md", skill("lint", "Read ../docs/rules.md.")),
    entry("docs/rules.md", "Required support.\n"),
    entry("README.md", "Bare folder.\n"),
  ]);
  const built = buildRevision({
    files: files.map((entry) => entry.file),
    manifestBytes: files.find((entry) => entry.file.path === "t3-package.json")!.bytes,
  });
  if (!built.ok) throw new Error(JSON.stringify(built.problem));
  const revision = built.revision;
  // Re-rooting keeps `../docs/rules.md` resolvable: the shared files move with the skills.
  expect(revision.components.find((component) => component.id === "lint")?.closure).toEqual([
    "lint",
    "support-docs",
    "support-readme-md",
  ]);
  const { locked } = resolveSelection(
    [{ packageId: revision.packageId, revisionId: revision.revisionId }],
    () => revision,
  );
  for (const harness of ["codex", "claudeAgent", "omp"] as const) {
    const planned = planLibraryProjection({
      harness,
      locked: locked.map((entry) => ({ entry, revision })),
      secretBindings: {},
      readText: (_revisionId, path) =>
        new TextDecoder().decode(files.find((entry) => entry.file.path === path)?.bytes),
    });
    if (!planned.ok) throw new Error(planned.failure.reason);
    expect(planned.plan.components.find((c) => c.componentId === "lint")?.status).toBe("projected");
    const emitted = planned.plan.roots.flatMap((root) => root.files.map((file) => file.path));
    expect(emitted).toContain("skills/docs/rules.md");
    expect(emitted).toContain("skills/README.md");
  }
});
