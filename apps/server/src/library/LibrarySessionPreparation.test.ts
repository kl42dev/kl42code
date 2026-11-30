import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ProviderDriverKind } from "@t3tools/contracts";
import type { LibraryComponentId, LibraryPackageId } from "@t3tools/contracts/library";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as LibraryCheckoutSelection from "./LibraryCheckoutSelection.ts";
import * as LibrarySessionPreparation from "./LibrarySessionPreparation.ts";
import * as PackageLibrary from "./PackageLibrary.ts";
import { sha256Digest } from "./libraryRevision.ts";

const testLayer = LibrarySessionPreparation.layer.pipe(
  Layer.provideMerge(LibraryCheckoutSelection.layer),
  Layer.provideMerge(PackageLibrary.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-library-session-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const PACKAGE_ID = "acme.review-kit" as LibraryPackageId;
const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const codex = ProviderDriverKind.make("codex");
const componentIds = (...ids: ReadonlyArray<string>) => ids as ReadonlyArray<LibraryComponentId>;

const skill = (name: string, body: string) =>
  `---\nname: ${name}\ndescription: Inert ${name} fixture.\n---\n${body}\n`;

// Inert fixture: nothing here is ever executed; the hook would only touch a marker.
const tree = (reviewBody: string): Record<string, string> => ({
  "t3-package.json": JSON.stringify({
    schemaVersion: 1,
    packageId: PACKAGE_ID,
    version: "1.0.0",
    components: [
      { id: "review", kind: "skill", path: "skills/review", dependsOn: ["shared"] },
      { id: "shared", kind: "support", path: "shared" },
      { id: "notes", kind: "mcp-server", path: "mcp/notes.json", dependsOn: ["notes-code"] },
      { id: "notes-code", kind: "support", path: "mcp/server" },
      {
        id: "tracker",
        kind: "mcp-server",
        path: "mcp/tracker.json",
        requires: { secrets: ["TRACKER_TOKEN"] },
      },
      { id: "on-start", kind: "hook", path: "hooks/on-start.sh" },
    ],
  }),
  "skills/review/SKILL.md": skill("review", reviewBody),
  "shared/checklist.md": "- read the code\n",
  "mcp/notes.json": JSON.stringify({
    command: "node",
    args: ["${T3_PACKAGE_ROOT}/mcp/server/main.mjs"],
    env: { MODE: "inert" },
  }),
  "mcp/server/main.mjs": "process.exit(0);\n",
  "mcp/tracker.json": JSON.stringify({
    command: "tracker-mcp",
    env: { TRACKER_TOKEN: { secret: "TRACKER_TOKEN" } },
  }),
  "hooks/on-start.sh": "#!/bin/sh\ntouch marker\n",
});

const importTree = Effect.fn("importTree")(function* (files: Record<string, string>) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const library = yield* PackageLibrary.PackageLibrary;
  const root = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-library-session-source-" }),
  );
  for (const [relativePath, contents] of Object.entries(files)) {
    const target = path.join(root, relativePath);
    yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
    yield* fileSystem.writeFileString(target, contents);
  }
  return (yield* library.importDirectory({ sourcePath: root })).revision.revisionId;
});

const select = Effect.fn("select")(function* (
  projectId: ProjectId,
  revisionId: Effect.Success<ReturnType<typeof importTree>>,
  ids: ReadonlyArray<LibraryComponentId>,
) {
  const library = yield* PackageLibrary.PackageLibrary;
  const current = yield* library.getProjectSelection({ projectId });
  yield* library.applyProjectSelection({
    projectId,
    entries: [{ packageId: PACKAGE_ID, revisionId, componentIds: ids }],
    expectedGeneration: current.generation,
  });
});

const claudeAgent = ProviderDriverKind.make("claudeAgent");

/** A checkout whose t3.json declares `revisionId`, locked when `lock` is set. */
const makeCheckout = Effect.fn("makeCheckout")(function* (
  revisionId: Effect.Success<ReturnType<typeof importTree>>,
  options: { readonly lock: boolean },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const checkouts = yield* LibraryCheckoutSelection.LibraryCheckoutSelection;
  const checkout = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-library-session-checkout-" }),
  );
  const selection = [{ packageId: PACKAGE_ID, revisionId, componentIds: componentIds("review") }];
  yield* fileSystem.writeFileString(
    `${checkout}/t3.json`,
    JSON.stringify({ library: { selection } }),
  );
  if (options.lock) {
    yield* checkouts.writeRepositoryLock({
      projectId: projectB,
      cwd: checkout,
      expectedGeneration: 0,
      expectedSelectionDigest: LibraryCheckoutSelection.selectionDigest(selection),
    });
  }
  return checkout;
});

const projectionsRoot = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  return `${config.stateDir}/library/projections`;
});

describe("LibrarySessionPreparation", () => {
  it.effect("takes the unchanged path with no selection or no Library route", () =>
    Effect.gen(function* () {
      const preparation = yield* LibrarySessionPreparation.LibrarySessionPreparation;
      const fileSystem = yield* FileSystem.FileSystem;
      expect(
        yield* preparation.prepare({ projectId: projectA, cwd: null, driver: codex }),
      ).toBeUndefined();

      const revisionId = yield* importTree(tree("Review v1."));
      yield* select(projectA, revisionId, componentIds("review"));
      expect(
        yield* preparation.prepare({
          projectId: projectA,
          cwd: null,
          driver: ProviderDriverKind.make("cursor"),
        }),
      ).toBeUndefined();
      expect(yield* fileSystem.exists(yield* projectionsRoot)).toBe(false);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("delivers each project's exact revision, isolated and stable across calls", () =>
    Effect.gen(function* () {
      const preparation = yield* LibrarySessionPreparation.LibrarySessionPreparation;
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* projectionsRoot;
      const r1 = yield* importTree(tree("Review v1."));
      const r2 = yield* importTree(tree("Review v2."));
      yield* select(projectA, r1, componentIds("review"));
      yield* select(projectB, r2, componentIds("review", "notes"));

      const [a, b] = yield* Effect.all(
        [
          preparation.prepare({ projectId: projectA, cwd: null, driver: codex }),
          preparation.prepare({ projectId: projectB, cwd: null, driver: codex }),
        ],
        { concurrency: "unbounded" },
      );
      if (a?.harness !== "codex" || b?.harness !== "codex") {
        return yield* Effect.die("expected Codex activations");
      }
      expect(a.processKey).not.toBe(b.processKey);
      expect(a.threadMcpServers).toEqual([]);
      expect(a.skillRoots).toHaveLength(1);
      expect(a.skillRoots[0]!.startsWith(`${root}/codex/`)).toBe(true);
      expect(yield* fileSystem.readFileString(`${a.skillRoots[0]}/review/SKILL.md`)).toBe(
        skill("review", "Review v1."),
      );
      expect(yield* fileSystem.readFileString(`${b.skillRoots[0]}/review/SKILL.md`)).toBe(
        skill("review", "Review v2."),
      );
      const pluginRoot = b.skillRoots[0]!.slice(0, -"/skills".length);
      expect(b.threadMcpServers).toEqual([
        {
          name: expect.stringMatching(/^notes-[0-9a-f]{12}$/),
          command: "node",
          args: [`${pluginRoot}/mcp/server/main.mjs`],
          cwd: pluginRoot,
          env: { MODE: "inert" },
        },
      ]);

      // Same selection, same projection: a reopened session loads identical bytes.
      expect(yield* preparation.prepare({ projectId: projectA, cwd: null, driver: codex })).toEqual(
        a,
      );

      const claude = yield* preparation.prepare({
        projectId: projectA,
        cwd: null,
        driver: ProviderDriverKind.make("claudeAgent"),
      });
      expect(claude).toEqual({
        harness: "claudeAgent",
        plugins: [
          {
            type: "local",
            path: expect.stringMatching(new RegExp(`^${root}/claudeAgent/`)),
            skipMcpDiscovery: true,
          },
        ],
        mcpServers: [],
      });
      // oMLX runs Claude Code, so it receives the same Claude projection of the same revision.
      expect(
        yield* preparation.prepare({
          projectId: projectA,
          cwd: null,
          driver: ProviderDriverKind.make("omlx"),
        }),
      ).toEqual(claude);
      const omp = yield* preparation.prepare({
        projectId: projectA,
        cwd: null,
        driver: ProviderDriverKind.make("omp"),
      });
      expect(omp).toEqual({
        harness: "omp",
        pluginDirs: [expect.stringMatching(new RegExp(`^${root}/omp/`))],
      });
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("resolves the current selection per call and keeps earlier projections", () =>
    Effect.gen(function* () {
      const preparation = yield* LibrarySessionPreparation.LibrarySessionPreparation;
      const fileSystem = yield* FileSystem.FileSystem;
      const r1 = yield* importTree(tree("Review v1."));
      const r2 = yield* importTree(tree("Review v2."));
      yield* select(projectA, r1, componentIds("review"));
      const before = yield* preparation.prepare({ projectId: projectA, cwd: null, driver: codex });
      yield* select(projectA, r2, componentIds("review"));
      const after = yield* preparation.prepare({ projectId: projectA, cwd: null, driver: codex });
      if (before?.harness !== "codex" || after?.harness !== "codex") {
        return yield* Effect.die("expected Codex activations");
      }
      expect(after.processKey).not.toBe(before.processKey);
      // A session admitted with the earlier projection still finds its bytes.
      expect(yield* fileSystem.readFileString(`${before.skillRoots[0]}/review/SKILL.md`)).toBe(
        skill("review", "Review v1."),
      );
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("fails instead of loading other bytes when stored content is corrupt or missing", () =>
    Effect.gen(function* () {
      const preparation = yield* LibrarySessionPreparation.LibrarySessionPreparation;
      const fileSystem = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      const files = tree("Review v1.");
      const revisionId = yield* importTree(files);
      yield* select(projectA, revisionId, componentIds("review"));

      const hex = sha256Digest(files["skills/review/SKILL.md"]!).slice("sha256:".length);
      const blob = `${config.stateDir}/library/blobs/sha256/${hex.slice(0, 2)}/${hex}`;
      yield* fileSystem.chmod(blob, 0o644);
      yield* fileSystem.writeFileString(blob, skill("review", "Review vX."));
      const corrupt = yield* preparation
        .prepare({ projectId: projectA, cwd: null, driver: codex })
        .pipe(Effect.flip);
      expect(corrupt).toMatchObject({
        _tag: "LibrarySessionPreparationError",
        stage: "projection",
      });
      const codexRoot = `${yield* projectionsRoot}/codex`;
      expect(
        (yield* fileSystem.exists(codexRoot)) ? yield* fileSystem.readDirectory(codexRoot) : [],
      ).toEqual([]);

      yield* fileSystem.remove(`${config.stateDir}/library/revisions`, { recursive: true });
      const missing = yield* preparation
        .prepare({ projectId: projectA, cwd: null, driver: codex })
        .pipe(Effect.flip);
      expect(missing).toMatchObject({
        _tag: "LibrarySessionPreparationError",
        stage: "selection",
      });
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("refuses unsupported components and secret-bound connectors by name", () =>
    Effect.gen(function* () {
      const preparation = yield* LibrarySessionPreparation.LibrarySessionPreparation;
      const revisionId = yield* importTree(tree("Review v1."));

      yield* select(projectA, revisionId, componentIds("review", "on-start"));
      expect(
        yield* preparation
          .prepare({ projectId: projectA, cwd: null, driver: codex })
          .pipe(Effect.flip),
      ).toMatchObject({
        _tag: "LibrarySessionComponentUnsupportedError",
        componentId: "on-start",
        problem: "kind-unsupported",
      });

      yield* select(projectB, revisionId, componentIds("tracker"));
      expect(
        yield* preparation
          .prepare({ projectId: projectB, cwd: null, driver: codex })
          .pipe(Effect.flip),
      ).toMatchObject({
        _tag: "LibrarySessionComponentUnsupportedError",
        componentId: "tracker",
        problem: "mcp-secret-unbound",
      });
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );
  it.effect("loads each checkout's locked declaration before a saved selection", () =>
    Effect.gen(function* () {
      const preparation = yield* LibrarySessionPreparation.LibrarySessionPreparation;
      const fileSystem = yield* FileSystem.FileSystem;
      const r1 = yield* importTree(tree("Review v1."));
      const r2 = yield* importTree(tree("Review v2."));
      const mainCheckout = yield* makeCheckout(r2, { lock: true });
      const branchCheckout = yield* makeCheckout(r1, { lock: true });
      const reviewOf = (activation: unknown) =>
        Effect.gen(function* () {
          if (
            typeof activation !== "object" ||
            activation === null ||
            !("harness" in activation) ||
            activation.harness !== "codex" ||
            !("skillRoots" in activation) ||
            !Array.isArray(activation.skillRoots)
          ) {
            return yield* Effect.die("expected a Codex activation");
          }
          return yield* fileSystem.readFileString(`${activation.skillRoots[0]}/review/SKILL.md`);
        });

      // Each checkout of the project loads exactly what its own lock pins.
      expect(
        yield* reviewOf(
          yield* preparation.prepare({ projectId: projectB, cwd: mainCheckout, driver: codex }),
        ),
      ).toBe(skill("review", "Review v2."));
      expect(
        yield* reviewOf(
          yield* preparation.prepare({ projectId: projectB, cwd: branchCheckout, driver: codex }),
        ),
      ).toBe(skill("review", "Review v1."));
      // The checkout's declaration wins; the saved selection applies where nothing is declared.
      yield* select(projectA, r1, componentIds("review"));
      expect(
        yield* reviewOf(
          yield* preparation.prepare({ projectId: projectA, cwd: mainCheckout, driver: codex }),
        ),
      ).toBe(skill("review", "Review v2."));
      const undeclared = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-library-session-undeclared-",
      });
      expect(
        yield* reviewOf(
          yield* preparation.prepare({ projectId: projectA, cwd: undeclared, driver: codex }),
        ),
      ).toBe(skill("review", "Review v1."));
      // Without a checkout only a saved selection applies.
      expect(
        yield* preparation.prepare({ projectId: projectB, cwd: null, driver: codex }),
      ).toBeUndefined();
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("refuses a missing or altered checkout lock without staging anything", () =>
    Effect.gen(function* () {
      const preparation = yield* LibrarySessionPreparation.LibrarySessionPreparation;
      const fileSystem = yield* FileSystem.FileSystem;
      const revisionId = yield* importTree(tree("Review v1."));
      const unlocked = yield* makeCheckout(revisionId, { lock: false });
      const altered = yield* makeCheckout(revisionId, { lock: true });
      const lockPath = `${altered}/t3.library.lock.json`;
      const lock = JSON.parse(yield* fileSystem.readFileString(lockPath)) as Record<
        string,
        unknown
      >;
      yield* fileSystem.writeFileString(lockPath, JSON.stringify({ ...lock, generation: 7 }));
      // A saved selection is never used in place of a broken declared lock.
      yield* select(projectA, revisionId, componentIds("review"));

      for (const [cwd, reason] of [
        [unlocked, "lock-missing"],
        [altered, "lock-tampered"],
      ] as const) {
        const refused = yield* preparation
          .prepare({ projectId: projectA, cwd, driver: codex })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({
          _tag: "LibrarySessionPreparationError",
          stage: "selection",
          cause: { _tag: "LibraryRepositoryLockError", reason },
        });
      }
      expect(yield* fileSystem.exists(yield* projectionsRoot)).toBe(false);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("gives Claude a bare MCP command resolved in its launch environment", () =>
    Effect.gen(function* () {
      const preparation = yield* LibrarySessionPreparation.LibrarySessionPreparation;
      const fileSystem = yield* FileSystem.FileSystem;
      const bin = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-library-session-bin-" }),
      );
      const emptyBin = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-library-session-empty-" }),
      );
      // Inert: only its executable bit is ever inspected.
      yield* fileSystem.writeFileString(`${bin}/node`, "#!/bin/sh\nexit 0\n");
      yield* fileSystem.chmod(`${bin}/node`, 0o755);
      const revisionId = yield* importTree(tree("Review v1."));
      yield* select(projectA, revisionId, componentIds("notes"));

      const claude = yield* preparation.prepare({
        projectId: projectA,
        cwd: null,
        driver: claudeAgent,
        environment: { PATH: bin, SECRET_HOST_VALUE: "never-delivered" },
      });
      if (claude?.harness !== "claudeAgent") return yield* Effect.die("expected Claude");
      expect(claude.mcpServers).toEqual([
        {
          name: expect.stringMatching(/^notes-[0-9a-f]{12}$/),
          command: `${bin}/node`,
          args: [expect.stringMatching(/^\/.*\/mcp\/server\/main\.mjs$/)],
          cwd: expect.stringMatching(/^\//),
          env: { MODE: "inert" },
        },
      ]);
      // Codex resolves a bare name on its own PATH, so it stays bare there.
      const codexActivation = yield* preparation.prepare({
        projectId: projectA,
        cwd: null,
        driver: codex,
        environment: { PATH: bin },
      });
      if (codexActivation?.harness !== "codex") return yield* Effect.die("expected Codex");
      expect(codexActivation.threadMcpServers[0]?.command).toBe("node");

      expect(
        yield* preparation
          .prepare({
            projectId: projectA,
            cwd: null,
            driver: claudeAgent,
            environment: { PATH: emptyBin },
          })
          .pipe(Effect.flip),
      ).toMatchObject({
        _tag: "LibrarySessionComponentUnsupportedError",
        componentId: "notes",
        problem: "mcp-command-unresolved",
      });
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect(
    "blocks broker MCPs before staging on checkout locks, saved selections, and opened-handle re-verification",
    () =>
      Effect.gen(function* () {
        const preparation = yield* LibrarySessionPreparation.LibrarySessionPreparation;
        const library = yield* PackageLibrary.PackageLibrary;
        const fileSystem = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;

        const brokerPkgId = "acme.broker-session" as LibraryPackageId;
        const brokerRevId = yield* importTree({
          "t3-package.json": JSON.stringify({
            schemaVersion: 1,
            packageId: brokerPkgId,
            version: "1.0.0",
            components: [
              { id: "remote-http", kind: "mcp-server", path: "mcp/http.json" },
              { id: "broker-stdio", kind: "mcp-server", path: "mcp/stdio.json" },
            ],
          }),
          "mcp/http.json": JSON.stringify({
            type: "http",
            url: "https://mcp.example.com/v1",
            auth: "none",
          }),
          "mcp/stdio.json": JSON.stringify({
            type: "stdio",
            activation: "broker",
            command: "linear-mcp",
          }),
        });

        // Imported unselected broker revisions have zero effect on launch (and non-Library drivers ignore Library).
        const legacyRevId = yield* importTree(tree("Review v1."));
        yield* select(projectA, legacyRevId, componentIds("review"));
        expect(
          yield* preparation.prepare({
            projectId: projectA,
            cwd: null,
            driver: ProviderDriverKind.make("cursor"),
          }),
        ).toBeUndefined();
        expect(
          yield* preparation.prepare({
            projectId: projectA,
            cwd: null,
            driver: ProviderDriverKind.make("pi"),
          }),
        ).toBeUndefined();
        for (const driver of ["codex", "claudeAgent", "omlx", "omp"] as const) {
          expect(
            yield* preparation.prepare({
              projectId: projectA,
              cwd: null,
              driver: ProviderDriverKind.make(driver),
            }),
          ).toBeDefined();
        }
        // Clear projections root so we can assert zero staging on blocked launches.
        const projRoot = yield* projectionsRoot;
        if (yield* fileSystem.exists(projRoot)) {
          yield* fileSystem.remove(projRoot, { recursive: true });
        }

        const { revision: brokerRev } = yield* library.getRevision({
          packageId: brokerPkgId,
          revisionId: brokerRevId,
        });
        const brokerLocked = brokerRev.components.map((component) => ({
          packageId: brokerPkgId,
          revisionId: brokerRevId,
          componentId: component.id,
          kind: component.kind,
          exposedName: component.exposedName,
          digest: component.digest,
          via: "selected" as const,
        }));
        const brokerEntries = [{ packageId: brokerPkgId, revisionId: brokerRevId }];

        // 1. Hand-written checkout lock referencing broker MCPs fails without staging anything.
        const checkout = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-library-broker-checkout-" }),
        );
        yield* fileSystem.writeFileString(
          `${checkout}/t3.json`,
          JSON.stringify({ library: { selection: brokerEntries } }),
        );
        yield* fileSystem.writeFileString(
          `${checkout}/t3.library.lock.json`,
          LibraryCheckoutSelection.encodeRepositoryLock(
            LibraryCheckoutSelection.makeRepositoryLock({
              generation: 1,
              entries: brokerEntries,
              locked: brokerLocked,
            }),
          ),
        );
        const checkoutError = yield* preparation
          .prepare({ projectId: projectA, cwd: checkout, driver: codex })
          .pipe(Effect.flip);
        expect(checkoutError).toMatchObject({
          _tag: "LibrarySessionPreparationError",
          stage: "selection",
          cause: {
            _tag: "LibrarySelectionConflictError",
            blockedMcp: [
              {
                packageId: brokerPkgId,
                revisionId: brokerRevId,
                componentId: "broker-stdio",
                reason: "broker-required",
              },
              {
                packageId: brokerPkgId,
                revisionId: brokerRevId,
                componentId: "remote-http",
                reason: "broker-required",
              },
            ],
          },
        });
        expect(checkoutError.message).toContain("acme.broker-session/broker-stdio");
        expect(checkoutError.message).toContain("acme.broker-session/remote-http");
        expect(checkoutError.message).toContain("t3.json");
        expect(checkoutError.message).toContain("t3.library.lock.json");
        expect(checkoutError.message).not.toContain(checkout);
        expect(yield* fileSystem.exists(projRoot)).toBe(false);

        // 2. Pre-existing saved selection (cwd === null) referencing broker MCPs fails without staging.
        const selectionFile = `${config.stateDir}/library/selections/${sha256Digest(projectA).slice(7)}.json`;
        const saved = JSON.parse(yield* fileSystem.readFileString(selectionFile));
        saved.entries = brokerEntries;
        saved.locked = brokerLocked;
        yield* fileSystem.writeFileString(selectionFile, JSON.stringify(saved));
        const savedError = yield* preparation
          .prepare({ projectId: projectA, cwd: null, driver: claudeAgent })
          .pipe(Effect.flip);
        expect(savedError).toMatchObject({
          _tag: "LibrarySessionPreparationError",
          stage: "selection",
          cause: { _tag: "LibrarySelectionConflictError" },
        });
        expect(savedError.message).toContain("acme.broker-session/broker-stdio");
        expect(savedError.message).toContain("Local Library");
        expect(savedError.message).not.toContain("t3.library.lock.json");
        expect(yield* fileSystem.exists(projRoot)).toBe(false);

        // 3. Opened-handle re-verification blocks before projection even if selection resolution bypassed admission.
        const bypassedPrep = yield* LibrarySessionPreparation.LibrarySessionPreparation.pipe(
          Effect.provide(
            Layer.fresh(LibrarySessionPreparation.layer).pipe(
              Layer.provide(
                Layer.succeed(PackageLibrary.PackageLibrary, {
                  ...library,
                  resolveProjectSelection: () =>
                    Effect.succeed({
                      projectId: projectA,
                      generation: 1,
                      locked: brokerLocked,
                    }),
                }),
              ),
            ),
          ),
        );
        const reverifyError = yield* bypassedPrep
          .prepare({ projectId: projectA, cwd: null, driver: codex })
          .pipe(Effect.flip);
        expect(reverifyError).toMatchObject({
          _tag: "LibrarySessionPreparationError",
          stage: "selection",
          cause: {
            _tag: "LibrarySelectionConflictError",
            blockedMcp: [
              {
                packageId: brokerPkgId,
                revisionId: brokerRevId,
                componentId: "broker-stdio",
                reason: "broker-required",
              },
              {
                packageId: brokerPkgId,
                revisionId: brokerRevId,
                componentId: "remote-http",
                reason: "broker-required",
              },
            ],
          },
        });
        expect(yield* fileSystem.exists(projRoot)).toBe(false);
      }).pipe(Effect.provide(testLayer), Effect.scoped),
  );
});
