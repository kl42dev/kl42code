import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { readRepositoryInstructions } from "./readRepositoryInstructions.ts";

const layer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-repo-instructions-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

describe("readRepositoryInstructions", () => {
  it.effect(
    "blocks protected roots and hard-link aliases while reading ordinary repository instructions",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;

        const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-repo-instr-cwd-" });
        const protectedSecret = path.join(config.stateDir, "secrets", "repo-instr-secret.txt");
        yield* fs.makeDirectory(path.dirname(protectedSecret), { recursive: true });
        yield* fs.writeFileString(protectedSecret, "REPO_INSTR_SECRET");

        const hardlinkedAgents = path.join(repoDir, "AGENTS.md");
        yield* fs.link(protectedSecret, hardlinkedAgents);
        assert.strictEqual(yield* readRepositoryInstructions(repoDir, "AGENTS.md"), "");

        const privateKeysDir = path.join(config.baseDir, "private-keys");
        yield* fs.makeDirectory(privateKeysDir, { recursive: true });
        yield* fs.writeFileString(path.join(privateKeysDir, "CLAUDE.md"), "PRIVATE_KEY_RULES");
        assert.strictEqual(yield* readRepositoryInstructions(privateKeysDir, "CLAUDE.md"), "");

        const ordinarySource = path.join(repoDir, "rules.md");
        yield* fs.writeFileString(ordinarySource, "  Use focused tests.  \n");
        const ordinaryClaude = path.join(repoDir, "CLAUDE.md");
        yield* fs.link(ordinarySource, ordinaryClaude);
        assert.strictEqual(
          yield* readRepositoryInstructions(repoDir, "CLAUDE.md"),
          "Use focused tests.",
        );
      }).pipe(Effect.provide(layer)),
  );
});
