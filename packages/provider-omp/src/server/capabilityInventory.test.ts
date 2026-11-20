import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { readOmpCapabilityInventory, readOmpProjectedInventory } from "./capabilityInventory.ts";

it.effect(
  "separates OMP project declarations and pinned projections from unsupported runtime inventory",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(`${root}/plugin`);
      yield* fs.makeDirectory(`${root}/project-a/.omp`, { recursive: true });
      yield* fs.makeDirectory(`${root}/project-b`);
      yield* fs.writeFileString(
        `${root}/plugin/plugin.json`,
        '{"name":"kit","code":"private-code"}',
      );
      yield* fs.writeFileString(
        `${root}/plugin/mcp.json`,
        '{"mcpServers":{"notes":{"command":"private-command","env":{"KEY":"private-key"}}}}',
      );
      yield* fs.writeFileString(
        `${root}/project-a/.omp/mcp.json`,
        '{"mcpServers":{"local":{"url":"https://private.invalid"}}}',
      );
      const first = yield* readOmpCapabilityInventory(
        `${root}/project-a`,
        `--plugin-dir=${root}/plugin`,
      );
      const other = yield* readOmpCapabilityInventory(`${root}/project-b`, "");
      const projected = yield* readOmpProjectedInventory([`${root}/plugin`], "fixture-session");
      assert.deepEqual(
        first.mcp.entries.map((entry) => entry.name),
        ["local"],
      );
      assert.deepEqual(
        first.plugins.entries.map((entry) => [entry.name, entry.state]),
        [["kit", "configured"]],
      );
      assert.deepEqual(other.mcp.entries, []);
      assert.deepEqual(other.plugins.entries, []);
      assert.equal(other.mcp.coverage, "unsupported");
      assert.deepEqual(
        projected.mcp.entries.map((entry) => [entry.name, entry.state, entry.scope]),
        [["kit:notes", "projected", "session"]],
      );
      assert.equal(projected.plugins.sessionId, "fixture-session");
      assert.notInclude(JSON.stringify([first, other, projected]), "private");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
