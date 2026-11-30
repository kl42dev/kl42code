// @effect-diagnostics nodeBuiltinImport:off - Tests simulate the native spelling of case-distinct paths.
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { makeIsServerInternalPath } from "./serverInternalPaths.ts";

vi.mock("node:fs/promises", { spy: true });

it.effect.each(["present", "missing"] as const)(
  "uses native case for existing paths when the secrets root is %s",
  (secretsRoot) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const secrets = config.secretsDir;
      const sibling = path.join(config.stateDir, "SECRETS");
      const secretFile = path.join(secrets, "key.json");
      const siblingFile = path.join(sibling, "public.json");
      const variant = path.join(config.stateDir, "Secrets");
      const diskPaths = new Map([
        [config.stateDir, config.stateDir],
        [sibling, sibling],
        [siblingFile, siblingFile],
      ]);
      if (secretsRoot === "present") {
        diskPaths.set(secrets, secrets);
        diskPaths.set(secretFile, secretFile);
        diskPaths.set(path.join(variant, "key.json"), secretFile);
      }
      using _native = vi.spyOn(NodeFSP, "realpath").mockImplementation((async (target: string) => {
        const onDisk = diskPaths.get(target);
        if (onDisk !== undefined) return onDisk;
        throw Object.assign(new Error("Path does not exist in the fixture"), { code: "ENOENT" });
      }) as typeof NodeFSP.realpath);
      const internal = yield* makeIsServerInternalPath;
      assert.deepEqual(
        yield* Effect.forEach(
          [
            secretFile,
            path.join(variant, "key.json"),
            siblingFile,
            path.join(sibling, "missing.json"),
            path.join(variant, "missing.json"),
          ],
          internal,
        ),
        [true, true, false, false, true],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerConfig.layerTest("/repo", { prefix: "t3-internal-paths-" }),
          Layer.succeed(HostProcess.Platform, "darwin"),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

it.effect("blocks the journal store and aliases to it within state", () =>
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const library = path.join(stateDir, "library");
    const undo = path.join(library, "undo");
    const alias = path.join(stateDir, "alias");
    yield* fs.makeDirectory(undo, { recursive: true });
    yield* fs.writeFileString(path.join(undo, "payload"), "fixture");
    yield* fs.symlink(undo, alias);
    const internal = yield* makeIsServerInternalPath;
    assert.deepEqual(
      yield* Effect.forEach(
        [
          undo,
          path.join(undo, "payload"),
          path.join(alias, "payload"),
          path.join(undo, "missing"),
          path.join(library, "undo-sibling"),
          path.join(library, "authority"),
          path.join(library, "personal-cache"),
        ],
        internal,
      ),
      [true, true, true, true, false, false, false],
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerConfig.layerTest("/repo", { prefix: "t3-internal-paths-" }),
        Layer.succeed(HostProcess.Platform, "linux"),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);
