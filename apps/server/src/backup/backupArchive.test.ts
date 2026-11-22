// @effect-diagnostics nodeBuiltinImport:off -- Exercise native streams and permissions on temporary files.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { expect } from "vite-plus/test";

import { authenticateBackupArchive, writeBackupArchive } from "./backupCrypto.ts";
import { extractBackupTar, packBackupTar } from "./backupTar.ts";

const metadata = {
  formatVersion: 1,
  serverVersion: "test",
  environmentId: "fixture-environment",
  maxMigrationId: 0,
  migrations: [],
} as const;

async function temporaryDirectory() {
  const path = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-archive-test-"));
  return {
    path,
    [Symbol.asyncDispose]: () => NodeFSP.rm(path, { recursive: true, force: true }),
  };
}

function tarMember(name: string, type: string, body: Buffer) {
  const header = Buffer.alloc(512);
  header.write(name);
  header.write("0000600\0", 100);
  header.write(body.length.toString(8).padStart(11, "0") + "\0", 124);
  header.fill(32, 148, 156);
  header.write(type, 156);
  header.write("userdata/settings.json", 157);
  header.write("ustar\x0000", 257);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148);
  const padding = Buffer.alloc((512 - (body.length % 512)) % 512);
  return [header, body, padding];
}

async function* fixtureTar(...entries: ReadonlyArray<Buffer[]>) {
  for (const entry of entries) yield* entry;
  yield Buffer.alloc(1024);
}

it.effect("streams a backup with binary contents and a long member name", () =>
  Effect.flatMap(HostProcess.Platform, (platform) =>
    Effect.promise(async () => {
      await using temp = await temporaryDirectory();
      const archive = NodePath.join(temp.path, "snapshot.t3backup");
      const authenticated = NodePath.join(temp.path, "authenticated.gz");
      const extracted = NodePath.join(temp.path, "out");
      const passphrase = Redacted.make(NodeCrypto.randomUUID());
      const contents = NodeCrypto.randomBytes(1024 * 1024 + 11);
      const file = NodePath.join(temp.path, "data");
      const name = `userdata/secrets/${"a".repeat(140)}.bin`;
      await NodeFSP.writeFile(file, contents);

      await writeBackupArchive(
        archive,
        passphrase,
        packBackupTar(
          [
            { name: "userdata/statev2.sqlite", path: file },
            { name: "userdata/environment-id", path: file },
            { name, path: file },
          ],
          metadata,
        ),
      );
      await authenticateBackupArchive(archive, passphrase, authenticated);
      const manifest = await extractBackupTar(authenticated, extracted);

      expect(manifest.sha256).toContainEqual({
        name,
        digest: NodeCrypto.createHash("sha256").update(contents).digest("hex"),
      });
      const restored = NodePath.join(extracted, name);
      expect((await NodeFSP.readFile(restored)).equals(contents)).toBe(true);
      if (platform !== "win32") {
        expect((await NodeFSP.stat(archive)).mode & 0o777).toBe(0o600);
        expect((await NodeFSP.stat(restored)).mode & 0o777).toBe(0o600);
        expect((await NodeFSP.stat(NodePath.dirname(restored))).mode & 0o777).toBe(0o700);
      }
    }),
  ),
);

it("rejects an incorrect passphrase and a changed authentication tag", async () => {
  await using temp = await temporaryDirectory();
  const archive = NodePath.join(temp.path, "snapshot.t3backup");
  const passphrase = Redacted.make(NodeCrypto.randomUUID());
  await writeBackupArchive(archive, passphrase, fixtureTar());

  const authenticated = NodePath.join(temp.path, "authenticated.gz");
  await expect(
    authenticateBackupArchive(archive, Redacted.make(NodeCrypto.randomUUID()), authenticated),
  ).rejects.toMatchObject({ reason: "authentication" });
  expect(await NodeFSP.readdir(temp.path)).toEqual(["snapshot.t3backup"]);

  const encrypted = await NodeFSP.readFile(archive);
  encrypted[encrypted.length - 1] = encrypted[encrypted.length - 1]! ^ 1;
  await NodeFSP.writeFile(archive, encrypted);
  await expect(authenticateBackupArchive(archive, passphrase, authenticated)).rejects.toMatchObject(
    {
      reason: "authentication",
    },
  );
  expect(await NodeFSP.readdir(temp.path)).toEqual(["snapshot.t3backup"]);
});

it.each([
  ["traversal", "userdata/attachments/../../escape", "0"],
  ["symbolic link", "userdata/attachments/link", "2"],
  ["hard link", "userdata/attachments/link", "1"],
])("rejects an authenticated %s entry before writing it", async (_kind, name, type) => {
  await using temp = await temporaryDirectory();
  const archive = NodePath.join(temp.path, "snapshot.t3backup");
  const authenticated = NodePath.join(temp.path, "authenticated.gz");
  const passphrase = Redacted.make(NodeCrypto.randomUUID());
  await writeBackupArchive(archive, passphrase, fixtureTar(tarMember(name, type, Buffer.alloc(0))));
  await authenticateBackupArchive(archive, passphrase, authenticated);

  await expect(
    extractBackupTar(authenticated, NodePath.join(temp.path, "out")),
  ).rejects.toMatchObject({ reason: "entry" });
  expect(await NodeFSP.readdir(temp.path)).toEqual(["authenticated.gz", "snapshot.t3backup"]);
});

it("rejects a member that disagrees with the authenticated manifest", async () => {
  await using temp = await temporaryDirectory();
  const archive = NodePath.join(temp.path, "snapshot.t3backup");
  const authenticated = NodePath.join(temp.path, "authenticated.gz");
  const passphrase = Redacted.make(NodeCrypto.randomUUID());
  const database = "userdata/statev2.sqlite";
  const identity = "userdata/environment-id";
  const body = Buffer.from(metadata.environmentId);
  const manifest = Buffer.from(
    JSON.stringify({
      ...metadata,
      sha256: [
        { name: database, digest: "0".repeat(64) },
        { name: identity, digest: NodeCrypto.createHash("sha256").update(body).digest("hex") },
      ],
    }),
  );
  await writeBackupArchive(
    archive,
    passphrase,
    fixtureTar(
      tarMember(database, "0", Buffer.from("fixture")),
      tarMember(identity, "0", body),
      tarMember("manifest.json", "0", manifest),
    ),
  );
  await authenticateBackupArchive(archive, passphrase, authenticated);
  await expect(
    extractBackupTar(authenticated, NodePath.join(temp.path, "out")),
  ).rejects.toMatchObject({ reason: "manifest" });
});
