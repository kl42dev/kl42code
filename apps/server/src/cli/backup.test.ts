import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { Command } from "effect/cli";
import * as SqlClient from "effect/sql/SqlClient";

import { backupCommand } from "./backup.ts";

it.effect("restores to an empty home without replacement or identity flags", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-backup-cli-test-" });
    const source = path.join(root, "source");
    const target = path.join(root, "target");
    const archive = path.join(root, "archive.t3backup");
    const passphraseFile = path.join(root, "passphrase");
    const state = path.join(source, "userdata");
    yield* fs.makeDirectory(state, { recursive: true });
    yield* fs.writeFileString(path.join(state, "environment-id"), "fixture-environment\n");
    yield* fs.writeFileString(passphraseFile, (yield* random.uuidV4()) + "\n", { mode: 0o600 });
    yield* SqlClient.SqlClient.use((sql) => sql`CREATE TABLE fixture (title TEXT)`).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: path.join(state, "statev2.sqlite") })),
    );

    const run = Command.runWith(backupCommand, { version: "test" });
    yield* run(["create", archive, "--base-dir", source, "--passphrase-file", passphraseFile]);
    yield* run(["restore", archive, "--base-dir", target, "--passphrase-file", passphraseFile]);

    assert.equal(
      yield* fs.readFileString(path.join(target, "userdata", "environment-id")),
      "fixture-environment\n",
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
