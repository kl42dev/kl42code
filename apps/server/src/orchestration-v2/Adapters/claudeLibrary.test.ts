// @effect-diagnostics nodeBuiltinImport:off -- executes only an inert Node cwd/argv fixture.
import * as NodeChildProcess from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { claudeLibraryMcpServers, claudeSessionLibrary } from "./claudeLibrary.ts";

const server = {
  name: "t3lib-fixture",
  command: process.execPath,
  args: [
    "-e",
    "process.stdout.write(JSON.stringify({cwd:process.cwd(),args:process.argv.slice(1)}))",
  ],
  cwd: "/fixture",
  env: {},
};

it.each([
  { ...server, env: { TOKEN: { secretRef: "unresolved" } } },
  { ...server, command: "relative-command" },
  { ...server, cwd: "relative-cwd" },
])("refuses unresolved or nonabsolute Library process inputs", (invalid) => {
  assert.throws(() =>
    claudeSessionLibrary({
      library: { harness: "claudeAgent", plugins: [], mcpServers: [invalid] },
    }),
  );
});

it.each(["t3-code", "t3-code__shadow", "fixture__ambiguous", "t3lib-fixture"])(
  "refuses MCP name collisions before starting any process: %s",
  (name) => {
    const library = claudeSessionLibrary({
      library: { harness: "claudeAgent", plugins: [], mcpServers: [server, { ...server, name }] },
    });
    assert.throws(() => claudeLibraryMcpServers(library));
  },
);

it.effect("preserves MCP cwd and literal metacharacters without shell expansion", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-library-cwd-'$-" });
    const cwd = yield* fs.realPath(directory);
    const literal = 'a space " $(echo must-not-expand) \\ $HOME ;';
    const library = claudeSessionLibrary({
      library: {
        harness: "claudeAgent",
        plugins: [],
        mcpServers: [{ ...server, cwd, args: [...server.args, literal] }],
      },
    });
    const config = claudeLibraryMcpServers(library)[server.name];
    assert.isDefined(config);
    if (config?.type !== "stdio") return assert.fail("Expected stdio MCP input");
    const result = NodeChildProcess.execFileSync(config.command, config.args ?? [], {
      encoding: "utf8",
      env: config.env,
    });
    assert.deepEqual(JSON.parse(result), { cwd, args: [literal] });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
