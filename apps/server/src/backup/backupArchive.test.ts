// @effect-diagnostics nodeBuiltinImport:off -- Exercise native streams and permissions on temporary files.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

import * as NodeCryptoServices from "@effect/platform-node/NodeCrypto";
import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { expect, vi } from "vite-plus/test";

import { observeLocalKey } from "../auth/LocalKeyStore.ts";
import { makeForSealedStagingDirectory } from "../auth/ServerSecretStore.ts";
import { openSecretStoreHome } from "../auth/secretStoreFiles.ts";
import { seedLayoutKey } from "../auth/secretStoreIsolation.testkit.ts";
import {
  authenticateRecord,
  bufferRecordSource,
  sealRecordStream,
} from "../auth/SecretStoreFormat.ts";
import { assertDisposableCanonicalPath } from "../config.ts";
import {
  authenticateBackupArchive,
  probeArchiveEnvelope,
  withAuthenticatedBackupArchive,
  writeBackupArchive,
} from "./backupCrypto.ts";
import { backupMemberTotal, isBackupMemberName } from "./backupLayout.ts";
import {
  extractBackupTar,
  materializeBackupTar,
  packBackupTar,
  verifyBackupTar,
} from "./backupTar.ts";

vi.mock("node:fs/promises", { spy: true });
vi.mock("node:os", { spy: true });

const metadata = {
  formatVersion: 1,
  serverVersion: "test",
  environmentId: "fixture-environment",
  maxMigrationId: 0,
  migrations: [],
} as const;

async function temporaryDirectory() {
  const parent = assertDisposableCanonicalPath(NodeOS.tmpdir(), "TMPDIR");
  const root = await NodeFSP.mkdtemp(NodePath.join(parent, "t3-archive-test-"));
  const path = assertDisposableCanonicalPath(root, "fixtureRoot");
  return {
    path,
    [Symbol.asyncDispose]: () => NodeFSP.rm(path, { recursive: true, force: true }),
  };
}

function tarMember(name: string, type: string, body: Buffer, size = body.length) {
  const header = Buffer.alloc(512);
  header.write(name);
  header.write("0000600\0", 100);
  header.write(size.toString(8).padStart(11, "0") + "\0", 124);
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

const portableMetadata = { ...metadata, formatVersion: 2, secretStoreFormat: 2 } as const;

function inventoriedTar(
  files: ReadonlyMap<string, Buffer>,
  manifestMetadata: typeof metadata | typeof portableMetadata = metadata,
  wrongDigestFor?: string,
) {
  const sha256 = Array.from(files, ([name, body]) => ({
    name,
    digest:
      name === wrongDigestFor
        ? "0".repeat(64)
        : NodeCrypto.createHash("sha256").update(body).digest("hex"),
  }));
  return fixtureTar(
    ...Array.from(files, ([name, body]) => tarMember(name, "0", body)),
    tarMember("manifest.json", "0", Buffer.from(JSON.stringify({ ...manifestMetadata, sha256 }))),
  );
}

const goldenPassphrase = Redacted.make("public golden fixture");
const goldenArchive = Buffer.from(
  "VDNCQUNLVVABERERERERERERERERERERESIiIiIiIiIiIiIiInsKHQMr8rRwDnbCkKk0p7KYPr0EPJCKlGOyOQ2V5WJG4ssMtcFEc2nSqN3go1kbj8f8Te0EzfPdT+WmbxVwYUiu+zt/+F/UaUVwUzmSXT9NLNZUrgT8geAeLtnQyc/2Yekuq4rJshJZk2WCUxyPN5ta0h8XYvApxTRhnrcbswl6w9Wd66p5yfppfos+QGWPbLIRimQFmPoqwALlbZ4pPb/zSib2hKS7jIYqjTICJoTNeC405NnHbQflfiNUDUDVwbNHmUG/uPWvUKf0fcXPhV4KP/bT8V2vC7tsoFaetWHwr5Pg2WAktt7B9rioYWMRo+VPwJy7bYtbnwQ80cN9STD2MiN9ukRHRWoQ6rnBjhUfWahER3fpdpAEHycUir4JvGMhOSQBuEOzoEW/3R8NrA6mmOqUIagvl6e4D6AhX3FMOvw4GZ+jbIdvDqlgR4WoCCXj85IrNpjfbguc2yAqMe3xiraIy4GPjCN8lWLggRl2ttZBC3D1SLySVNg1fIPlbau/MKNFchQvBBf0QbbtuhhM3EkMpYkbuqvjVsitQZ1fBxRBMz2+KidUN5NvGr/wL2FuZuJRkpfIjfZUL4CpBkGumhaRyUTRcIHh7UEvYL3TjhZ44zsOiUMy82c=",
  "base64",
);
const databaseName = "userdata/statev2.sqlite";
const identityName = "userdata/environment-id";
const legacyRecord = "userdata/secrets/golden.bin";
const portableRecord = "userdata/secrets-v2/golden.bin";

function goldenFiles(record: string) {
  return new Map([
    [databaseName, Buffer.from([0, 2, 255])],
    [identityName, Buffer.from(metadata.environmentId)],
    [record, Buffer.from([1, 0, 254])],
  ]);
}

async function writeTarSources(directory: string, files: ReadonlyMap<string, Buffer>) {
  return Promise.all(
    Array.from(files, async ([name, body], index) => {
      const path = NodePath.join(directory, String(index));
      await NodeFSP.writeFile(path, body);
      return { name, path };
    }),
  );
}

function readInput(directory: string) {
  return {
    archivePath: NodePath.join(directory, "archive"),
    capturePath: NodePath.join(directory, "captured"),
    passphrase: goldenPassphrase,
  };
}

it.each(["TMPDIR", "fixtureRoot"])(
  "refuses a codec fixture %s inside a runtime tree",
  async (label) => {
    await using fixture = await temporaryDirectory();
    const home = NodePath.join(fixture.path, "home");
    const scratch = NodePath.join(fixture.path, "scratch");
    const runtime = NodePath.join(home, ".t3", "userdata");
    const generated = NodePath.join(runtime, "generated");
    await NodeFSP.mkdir(generated, { recursive: true });
    await NodeFSP.mkdir(scratch);
    using _home = vi
      .spyOn(NodeOS, "userInfo")
      .mockReturnValue({ ...NodeOS.userInfo(), homedir: home });
    using tmpdir = vi.spyOn(NodeOS, "tmpdir").mockReturnValue(scratch);
    using mkdtemp = vi.spyOn(NodeFSP, "mkdtemp").mockClear();
    if (label === "TMPDIR") {
      tmpdir.mockReturnValue(runtime);
    } else {
      mkdtemp.mockResolvedValueOnce(generated);
    }
    await expect(async () => {
      await using candidate = await temporaryDirectory();
      return candidate.path;
    }).rejects.toThrow(`Test isolation refuses live T3 home path for ${label}`);
    expect(mkdtemp).toHaveBeenCalledTimes(label === "TMPDIR" ? 0 : 1);
  },
);

it.effect(
  "keeps the pinned V1 tar bytes and verifies the golden archive without reopening its name",
  () =>
    Effect.flatMap(HostProcess.Platform, (platform) =>
      Effect.promise(async () => {
        await using temp = await temporaryDirectory();
        const input = readInput(temp.path);
        const output = NodePath.join(temp.path, "contents");
        await NodeFSP.writeFile(input.archivePath, goldenArchive);
        const entries = await writeTarSources(temp.path, goldenFiles(legacyRecord));
        const packed = Buffer.concat(await Array.fromAsync(packBackupTar(entries, metadata)));
        expect(NodeCrypto.createHash("sha256").update(packed).digest("hex")).toBe(
          "8dc5df9350bc4d46261256c3045767e55e2ea9d411c5a9546ce778ed535f865e",
        );
        const manifest = await withAuthenticatedBackupArchive(input, async (archive) => {
          const captured = await NodeFSP.readFile(input.capturePath);
          expect(captured.equals(goldenArchive)).toBe(true);
          if (platform !== "win32") {
            expect((await NodeFSP.stat(input.capturePath)).mode & 0o777).toBe(0o400);
          }
          await NodeFSP.rename(input.archivePath, input.archivePath + ".original");
          await NodeFSP.writeFile(input.archivePath, "replacement");
          return verifyBackupTar(archive, output);
        });
        expect(manifest).toMatchObject(metadata);
        expect(manifest.sha256.map(({ name }) => name)).toEqual([
          ...goldenFiles(legacyRecord).keys(),
        ]);
        expect((await NodeFSP.readdir(NodePath.join(output, "userdata"))).toSorted()).toEqual([
          "environment-id",
          "statev2.sqlite",
        ]);
        expect(await NodeFSP.readdir(temp.path)).not.toContain("captured");
      }),
    ),
);

it("writes the exact portable V2 outer and inner frames and hashes sealed bytes", async () => {
  await using temp = await temporaryDirectory();
  const input = readInput(temp.path);
  const files = goldenFiles(portableRecord);
  const clear = files.get(portableRecord)!;
  files.delete(portableRecord);
  const entries = await writeTarSources(temp.path, files);
  await writeBackupArchive(input.archivePath, input.passphrase, {
    formatVersion: 2,
    pack: (seal) =>
      packBackupTar(
        [
          ...entries,
          {
            name: portableRecord,
            size: clear.length + 41,
            stream: () =>
              seal(portableRecord, {
                clearSize: clear.length,
                authenticate: async (consume) => {
                  await consume(clear.subarray(0, 1));
                  await consume(clear.subarray(1));
                },
              }),
          },
        ],
        portableMetadata,
      ),
  });
  const envelope = await NodeFSP.readFile(input.archivePath);
  expect(envelope.subarray(0, 9)).toEqual(Buffer.from("T3BACKUP\x02"));
  const salt = envelope.subarray(9, 25);
  const root = NodeCrypto.scryptSync(Redacted.value(input.passphrase), salt, 32, {
    N: 2 ** 17,
    r: 8,
    p: 1,
    maxmem: 160 * 1024 ** 2,
  });
  const derive = (info: string) => Buffer.from(NodeCrypto.hkdfSync("sha256", root, salt, info, 32));
  const outer = NodeCrypto.createDecipheriv(
    "aes-256-gcm",
    derive("t3backup/v2/outer"),
    envelope.subarray(25, 37),
  );
  outer.setAAD(envelope.subarray(0, 37));
  outer.setAuthTag(envelope.subarray(-16));
  const tar = NodeZlib.gunzipSync(
    Buffer.concat([outer.update(envelope.subarray(37, -16)), outer.final()]),
  );
  expect(tar.subarray(2048, 2048 + portableRecord.length).toString()).toBe(portableRecord);
  const inner = tar.subarray(2560, 2560 + 41 + clear.length);
  expect(inner.subarray(0, 5)).toEqual(Buffer.from("T3BR\x02"));
  expect(inner.readBigUInt64BE(17)).toBe(BigInt(clear.length));
  const nameLength = Buffer.alloc(4);
  nameLength.writeUInt32BE(Buffer.byteLength(portableRecord));
  const record = NodeCrypto.createDecipheriv(
    "aes-256-gcm",
    derive("t3backup/v2/records"),
    inner.subarray(5, 17),
  );
  record.setAAD(Buffer.concat([inner.subarray(0, 25), nameLength, Buffer.from(portableRecord)]));
  record.setAuthTag(inner.subarray(-16));
  expect(
    Buffer.concat([record.update(inner.subarray(25, -16)), record.final()]).equals(clear),
  ).toBe(true);
  const digest = NodeCrypto.createHash("sha256").update(inner).digest("hex");
  const manifestText = tar.subarray(3584, tar.indexOf(0, 3584)).toString();
  expect(JSON.parse(manifestText)).toMatchObject({
    ...portableMetadata,
    sha256: [
      { name: databaseName, digest: expect.stringMatching(/^[0-9a-f]{64}$/) },
      { name: identityName, digest: expect.stringMatching(/^[0-9a-f]{64}$/) },
      { name: portableRecord, digest },
    ],
  });
  expect(tar.subarray(3072, 3085).toString()).toBe("manifest.json");
  await expect(
    withAuthenticatedBackupArchive(input, (archive) =>
      verifyBackupTar(archive, NodePath.join(temp.path, "contents")),
    ),
  ).resolves.toMatchObject(portableMetadata);
  expect(
    (await NodeFSP.readdir(NodePath.join(temp.path, "contents", "userdata"))).toSorted(),
  ).toEqual(["environment-id", "statev2.sqlite"]);
});

it.each(["inner authentication", "member splice", "version mismatch", "empty V2"] as const)(
  "checks %s inside a valid V2 outer frame",
  async (kind) => {
    await using temp = await temporaryDirectory();
    const input = readInput(temp.path);
    const files = goldenFiles(portableRecord);
    const clear = files.get(portableRecord)!;
    files.delete(portableRecord);
    await writeBackupArchive(input.archivePath, input.passphrase, {
      formatVersion: 2,
      pack: async function* (seal) {
        if (kind === "inner authentication" || kind === "member splice") {
          const sealed = Buffer.concat(
            await Array.fromAsync(
              seal(kind === "member splice" ? "userdata/secrets-v2/other.bin" : portableRecord, {
                clearSize: clear.length,
                authenticate: (consume) => consume(clear),
              }),
            ),
          );
          if (kind === "inner authentication") sealed[sealed.length - 1]! ^= 1;
          files.set(portableRecord, sealed);
        }
        yield* inventoriedTar(files, kind === "version mismatch" ? metadata : portableMetadata);
      },
    });
    const verify = withAuthenticatedBackupArchive(input, (archive) =>
      verifyBackupTar(archive, NodePath.join(temp.path, "contents")),
    );
    if (kind === "empty V2") {
      await expect(verify).resolves.toMatchObject(portableMetadata);
      await expect(
        authenticateBackupArchive(input.archivePath, input.passphrase, input.capturePath + ".gz"),
      ).rejects.toMatchObject({ reason: "version" });
      expect(await NodeFSP.readdir(temp.path)).not.toContain("captured.gz");
    } else {
      await expect(verify).rejects.toMatchObject({
        reason: kind === "version mismatch" ? "manifest" : "record_authentication",
      });
    }
  },
);

it.each([
  ["V1", 1],
  ["V2", 2],
  ["missing", "read"],
  ["bad magic", "format"],
  ["short", "format"],
  ["unsupported", "version"],
] as const)("probes the %s envelope without materializing it", async (scenario, result) => {
  await using temp = await temporaryDirectory();
  const { archivePath } = readInput(temp.path);
  const bytes = Buffer.from(goldenArchive);
  if (scenario === "bad magic") bytes[0] = 0;
  if (scenario === "V2") bytes[8] = 2;
  if (scenario === "unsupported") bytes[8] = 3;
  if (scenario !== "missing") {
    await NodeFSP.writeFile(archivePath, scenario === "short" ? bytes.subarray(0, 37) : bytes);
  }
  if (typeof result === "number")
    await expect(probeArchiveEnvelope(archivePath)).resolves.toBe(result);
  else
    await expect(async () => probeArchiveEnvelope(archivePath)).rejects.toMatchObject({
      reason: result,
    });
  expect(await NodeFSP.readdir(temp.path)).toEqual(scenario === "missing" ? [] : ["archive"]);
});

it.effect.each(["V1", "V2", "empty V2", "inner tag", "late digest", "record abort"] as const)(
  "materializes %s through a private sealed staging store",
  (scenario) =>
    Effect.gen(function* () {
      const temp = yield* Effect.acquireDisposable(Effect.promise(temporaryDirectory));
      const input = readInput(temp.path);
      const stage = NodePath.join(temp.path, "stage");
      const state = NodePath.join(stage, "userdata");
      const records = NodePath.join(state, "secrets-v2");
      yield* Effect.promise(() => NodeFSP.mkdir(records, { recursive: true, mode: 0o700 }));
      seedLayoutKey(stage);
      const lifetime = yield* Effect.acquireDisposable(Effect.sync(() => new DisposableStack()));
      const home = lifetime.use(openSecretStoreHome(stage, state));
      const directory = lifetime.use(home.state.directory("secrets-v2"))!;
      const key = lifetime.use(observeLocalKey(home)).key!;
      const store = yield* makeForSealedStagingDirectory({ directory, key });
      yield* Effect.promise(async () => {
        const clear = NodeCrypto.randomBytes(2 * 64 * 1024 + 17);
        const clearMarker = "synthetic-clear-record-marker";
        clear.write(clearMarker);
        const files = goldenFiles(scenario === "V1" ? legacyRecord : portableRecord);
        const nested = "userdata/attachments/fixture/nested.txt";
        files.set(nested, Buffer.from("fixture attachment"));
        if (scenario === "V1") {
          files.set(legacyRecord, clear);
          await writeBackupArchive(input.archivePath, input.passphrase, inventoriedTar(files));
        } else {
          files.delete(portableRecord);
          await writeBackupArchive(input.archivePath, input.passphrase, {
            formatVersion: 2,
            pack: async function* (seal) {
              if (scenario !== "empty V2") {
                const sealed = Buffer.concat(
                  await Array.fromAsync(
                    seal(portableRecord, {
                      clearSize: clear.length,
                      authenticate: (consume) => consume(clear),
                    }),
                  ),
                );
                if (scenario === "inner tag") sealed[sealed.length - 1]! ^= 1;
                files.set(portableRecord, sealed);
              }
              yield* inventoriedTar(
                files,
                portableMetadata,
                scenario === "late digest" ? portableRecord : undefined,
              );
            },
          });
        }
        const abort = new AbortController();
        const borrowed: Uint8Array[] = [];
        const materialize = () =>
          withAuthenticatedBackupArchive(input, (archive) =>
            materializeBackupTar(
              archive,
              stage,
              (name, size, produce) =>
                store
                  .sealSecret(name, size, (write) =>
                    produce((chunk) =>
                      write(chunk).pipe(
                        Effect.tap(() =>
                          Effect.sync(() => {
                            borrowed.push(chunk);
                            if (scenario === "record abort") abort.abort();
                          }),
                        ),
                      ),
                    ),
                  )
                  .pipe(
                    scenario === "record abort"
                      ? Effect.ensuring(Effect.sync(() => settled.resolve()))
                      : (effect) => effect,
                  ),
              abort.signal,
            ),
          );
        const settled = Promise.withResolvers<void>();
        if (scenario === "record abort") {
          await expect(materialize()).rejects.toMatchObject({ reason: "tar" });
          await settled.promise;
          expect(await NodeFSP.readdir(records)).toEqual([]);
          return;
        }
        if (scenario === "inner tag" || scenario === "late digest") {
          const failure = await materialize().catch((cause: unknown) => cause);
          expect(failure).toMatchObject({
            reason: scenario === "inner tag" ? "record_authentication" : "manifest",
          });
          const diagnostics = NodeUtil.inspect(failure, { depth: 8, getters: true });
          expect(diagnostics.includes(Redacted.value(input.passphrase))).toBe(false);
          expect(diagnostics.includes(clearMarker)).toBe(false);
          expect(diagnostics.includes(key.bytes.toString("hex"))).toBe(false);
          if (scenario === "inner tag") expect(await NodeFSP.readdir(records)).toEqual([]);
        } else {
          await expect(materialize()).resolves.toMatchObject(
            scenario === "V1" ? metadata : portableMetadata,
          );
          expect(await NodeFSP.readFile(NodePath.join(stage, nested))).toEqual(files.get(nested));
          for (const directory of [
            "userdata",
            "userdata/attachments",
            "userdata/attachments/fixture",
          ])
            expect((await NodeFSP.stat(NodePath.join(stage, directory))).mode & 0o777).toBe(0o700);
          expect(await NodeFSP.readFile(NodePath.join(stage, databaseName))).toEqual(
            files.get(databaseName),
          );
          expect((await NodeFSP.stat(NodePath.join(stage, databaseName))).mode & 0o777).toBe(0o600);
          expect(await NodeFSP.readdir(records)).toEqual(
            scenario === "empty V2" ? [] : ["golden.bin"],
          );
          if (scenario !== "empty V2") {
            expect(borrowed.length).toBeGreaterThan(0);
            expect(borrowed.every((chunk) => chunk.every((byte) => byte === 0))).toBe(true);
            const bytes = await NodeFSP.readFile(NodePath.join(records, "golden.bin"));
            expect(bytes.subarray(0, 5)).toEqual(Buffer.from("T3SR\x02"));
            const chunks: Buffer[] = [];
            await authenticateRecord(
              key,
              "golden.bin",
              bufferRecordSource(bytes),
              async (chunk) => {
                chunks.push(Buffer.from(chunk));
              },
            );
            expect(Buffer.concat(chunks).equals(clear)).toBe(true);
          }
        }
        expect((await NodeFSP.readdir(state)).toSorted()).toEqual([
          "attachments",
          "environment-id",
          "secrets-v2",
          "statev2.sqlite",
        ]);
        expect(await NodeFSP.readdir(temp.path)).toEqual(["archive", "stage"]);
      });
    }).pipe(Effect.provide(NodeCryptoServices.layer)),
);

it.effect("rejects a sealed record with fewer bytes than its declared size", () =>
  Effect.gen(function* () {
    const key = { id: "01234567-89ab-4cde-8123-456789abcdef", bytes: Buffer.alloc(32) };
    const error = yield* sealRecordStream(
      key,
      "fixture.bin",
      2,
      (consume) => consume(Buffer.of(1)),
      () => Effect.void,
    ).pipe(Effect.flip);
    expect(error).toMatchObject({ reason: "record_corrupt" });
  }),
);

it.each([
  [legacyRecord, 1, true],
  [legacyRecord, 2, false],
  [portableRecord, 1, false],
  [portableRecord, 2, true],
  ["userdata/secrets/.bin", 1, false],
  ["userdata/secrets-v2/.bin", 2, false],
  ["userdata/secrets-v2/nested/record.bin", 2, false],
  ["userdata/secrets-v2/record.tmp", 2, false],
  ["userdata/secret-store-layout.json", 2, false],
  ["userdata/environment-restore-journal.json", 2, false],
  ["private-keys/server-secret-store-key.v1", 2, false],
  ["userdata/.secret-store-transition/staging/record.bin", 2, false],
  ["userdata/secret-request-files/delivery", 2, false],
] as const)("checks the namespace for %s in V%s", (name, version, allowed) => {
  expect(isBackupMemberName(name, version)).toBe(allowed);
});

it("allows only the fixed frame overhead past the V2 clear record limit", () => {
  expect(backupMemberTotal(portableRecord, 16 * 1024 ** 2 + 41, 0, 2)).toBe(16 * 1024 ** 2 + 41);
  expect(backupMemberTotal(portableRecord, 16 * 1024 ** 2 + 42, 0, 2)).toBeUndefined();
  expect(backupMemberTotal(portableRecord, 40, 0, 2)).toBeUndefined();
  expect(backupMemberTotal(legacyRecord, 16 * 1024 ** 2 + 1, 0)).toBeUndefined();
});

it.each([
  [79_105_452_405, "read", 1],
  [79_105_452_406, "archive_size", 0],
] as const)(
  "preflights an envelope reporting %s bytes without copying it",
  async (size, reason, tailReads) => {
    await using temp = await temporaryDirectory();
    const input = readInput(temp.path);
    await NodeFSP.writeFile(input.archivePath, goldenArchive);
    await using file = await NodeFSP.open(input.archivePath, "r");
    const stat = await file.stat();
    const read = file.read.bind(file);
    using _stat = vi.spyOn(file, "stat").mockResolvedValue({ ...stat, size, isFile: () => true });
    using reads = vi
      .spyOn(file, "read")
      .mockImplementationOnce(read)
      .mockRejectedValue(new Error("Fixture tail read"));
    using open = vi.spyOn(NodeFSP, "open").mockResolvedValueOnce(file);
    await expect(withAuthenticatedBackupArchive(input, async () => {})).rejects.toMatchObject({
      reason,
    });
    expect(reads).toHaveBeenCalledTimes(1 + tailReads);
    expect(open.mock.calls.filter(([target]) => target === input.capturePath)).toHaveLength(0);
    expect(await NodeFSP.readdir(temp.path)).toEqual(["archive"]);
  },
);

it.each([
  ["wrong passphrase", "authentication"],
  ["changed outer tag", "authentication"],
  ["unknown outer version", "version"],
  ["stopped after first authentication", "aborted"],
  ["second pass returned without its tag", "authentication"],
] as const)("refuses %s and removes the encrypted capture", async (failure, reason) => {
  await using temp = await temporaryDirectory();
  const input = readInput(temp.path);
  const envelope = Buffer.from(goldenArchive);
  if (failure === "changed outer tag") envelope[envelope.length - 1]! ^= 1;
  if (failure === "unknown outer version") envelope[8] = 3;
  await NodeFSP.writeFile(input.archivePath, envelope);
  const abort = new AbortController();
  const consume = vi.fn(async (archive: Parameters<typeof verifyBackupTar>[0]) => {
    if (failure === "stopped after first authentication") {
      abort.abort();
      return verifyBackupTar(archive, NodePath.join(temp.path, "contents"), abort.signal);
    }
    return undefined;
  });
  await expect(
    withAuthenticatedBackupArchive(
      {
        ...input,
        passphrase:
          failure === "wrong passphrase" ? Redacted.make("different fixture") : input.passphrase,
        signal: abort.signal,
      },
      consume,
    ),
  ).rejects.toMatchObject({ reason });
  expect(consume).toHaveBeenCalledTimes(
    failure === "stopped after first authentication" ||
      failure === "second pass returned without its tag"
      ? 1
      : 0,
  );
  expect(await NodeFSP.readdir(temp.path)).toEqual(["archive"]);
});

it.each([
  ["PAX traversal", "entry"],
  ["folded aliases", "entry"],
  ["oversized record", "record_size"],
] as const)("refuses authenticated V2 %s", async (scenario, reason) => {
  await using temp = await temporaryDirectory();
  const input = readInput(temp.path);
  const empty = Buffer.alloc(0);
  const pax = " path=userdata/secrets-v2/../outside.bin\n";
  await writeBackupArchive(input.archivePath, input.passphrase, {
    formatVersion: 2,
    pack: () => {
      switch (scenario) {
        case "PAX traversal":
          return fixtureTar(
            tarMember("PaxHeaders/path", "x", Buffer.from(`${Buffer.byteLength(pax) + 2}${pax}`)),
            tarMember("PaxPath", "0", empty),
          );
        case "folded aliases":
          return fixtureTar(
            tarMember("userdata/themes/ſample.json", "0", empty),
            tarMember("userdata/themes/sample.json", "0", empty),
          );
        case "oversized record":
          return fixtureTar(tarMember(portableRecord, "0", empty, 16 * 1024 ** 2 + 42));
      }
    },
  });
  const contents = NodePath.join(temp.path, "contents");
  await expect(
    withAuthenticatedBackupArchive(input, (archive) => verifyBackupTar(archive, contents)),
  ).rejects.toMatchObject({ reason });
  await expect(NodeFSP.stat(NodePath.join(contents, portableRecord))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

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
      const identity = NodePath.join(temp.path, "identity");
      const name = `userdata/secrets/${"a".repeat(140)}.bin`;
      await NodeFSP.writeFile(file, contents);
      await NodeFSP.writeFile(identity, metadata.environmentId);

      await writeBackupArchive(
        archive,
        passphrase,
        packBackupTar(
          [
            { name: "userdata/statev2.sqlite", path: file },
            { name: "userdata/environment-id", path: identity },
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
  ["header read failure", "read"],
  ["stream read failure", "read"],
  ["stream abort", "aborted"],
])("reports an authentication %s accurately and cleans up output", async (failure, reason) => {
  await using temp = await temporaryDirectory();
  const archive = NodePath.join(temp.path, "snapshot.t3backup");
  const authenticated = NodePath.join(temp.path, "authenticated.gz");
  const passphrase = Redacted.make(NodeCrypto.randomUUID());
  await writeBackupArchive(archive, passphrase, fixtureTar());

  await using input = await NodeFSP.open(archive, "r");
  using _open = vi.spyOn(NodeFSP, "open").mockResolvedValueOnce(input);
  const signal = new AbortController();
  const readError = Object.assign(new Error("fixture input failure"), { code: "EIO" });
  if (failure === "header read failure") {
    vi.spyOn(input, "read").mockRejectedValueOnce(readError);
  } else {
    const createReadStream = input.createReadStream.bind(input);
    vi.spyOn(input, "createReadStream").mockImplementationOnce((options) => {
      const stream = createReadStream(options);
      if (failure === "stream abort") signal.abort();
      else stream.destroy(readError);
      return stream;
    });
  }

  await expect(
    authenticateBackupArchive(archive, passphrase, authenticated, signal.signal),
  ).rejects.toMatchObject({ reason });
  expect(await NodeFSP.readdir(temp.path)).toEqual(["snapshot.t3backup"]);
});

it("reports an authentication output write failure and cleans up output", async () => {
  await using temp = await temporaryDirectory();
  const archive = NodePath.join(temp.path, "snapshot.t3backup");
  const authenticated = NodePath.join(temp.path, "authenticated.gz");
  const passphrase = Redacted.make(NodeCrypto.randomUUID());
  await writeBackupArchive(archive, passphrase, fixtureTar());

  await using input = await NodeFSP.open(archive, "r");
  await using output = await NodeFSP.open(authenticated, "wx", 0o600);
  using _open = vi
    .spyOn(NodeFSP, "open")
    .mockResolvedValueOnce(input)
    .mockResolvedValueOnce(output);
  const createWriteStream = output.createWriteStream.bind(output);
  using _write = vi.spyOn(output, "createWriteStream").mockImplementationOnce((options) => {
    const stream = createWriteStream(options);
    vi.spyOn(stream, "_write").mockImplementationOnce((_chunk, _encoding, callback) => {
      callback(Object.assign(new Error("fixture output failure"), { code: "EIO" }));
    });
    return stream;
  });

  await expect(authenticateBackupArchive(archive, passphrase, authenticated)).rejects.toMatchObject(
    {
      reason: "write",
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
  expect((await NodeFSP.readdir(temp.path)).toSorted()).toEqual([
    "authenticated.gz",
    "snapshot.t3backup",
  ]);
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

it.each([
  ["userdata/environment-id", 4096 + 1],
  ["userdata/settings.json", 16 * 1024 ** 2 + 1],
])("rejects oversized %s before writing the member", async (name, size) => {
  await using temp = await temporaryDirectory();
  const archive = NodePath.join(temp.path, "snapshot.t3backup");
  const authenticated = NodePath.join(temp.path, "authenticated.gz");
  const extracted = NodePath.join(temp.path, "out");
  const passphrase = Redacted.make(NodeCrypto.randomUUID());
  const files = new Map([
    ["userdata/statev2.sqlite", Buffer.from("database fixture")],
    ["userdata/environment-id", Buffer.from(metadata.environmentId)],
    [name, NodeCrypto.randomBytes(size)],
  ]);
  await writeBackupArchive(archive, passphrase, inventoriedTar(files));
  await authenticateBackupArchive(archive, passphrase, authenticated);
  await expect(extractBackupTar(authenticated, extracted)).rejects.toMatchObject({
    reason: "entry",
  });
  await expect(NodeFSP.stat(NodePath.join(extracted, name))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("refuses to pack an oversized configuration member", async () => {
  await using temp = await temporaryDirectory();
  const file = NodePath.join(temp.path, "settings");
  await NodeFSP.writeFile(file, Buffer.alloc(16 * 1024 ** 2 + 1));
  const tar = packBackupTar([{ name: "userdata/settings.json", path: file }], metadata);
  try {
    await expect(tar.next()).rejects.toMatchObject({ reason: "entry" });
  } finally {
    await tar.return(undefined);
  }
});

it.each([
  ["userdata/environment-id.recovery", 4096],
  ["userdata/anonymous-id", 4096],
  ["userdata/secrets/fixture.bin", 16 * 1024 ** 2],
  ["userdata/themes/fixture.json", 16 * 1024 ** 2],
  ["userdata/statev2.sqlite", 32 * 1024 ** 3],
  ["userdata/attachments/fixture.bin", 32 * 1024 ** 3],
  ["userdata/library/blobs/fixture", 32 * 1024 ** 3],
])("enforces both byte budgets for %s", (name, limit) => {
  const total = 64 * 1024 ** 3;
  expect(backupMemberTotal(name, limit, total - limit)).toBe(total);
  expect(backupMemberTotal(name, limit + 1, 0)).toBeUndefined();
  expect(backupMemberTotal(name, 1, total)).toBeUndefined();
});

it.each([
  ["case-folded file names", "Example.txt", "example.txt"],
  ["uppercase sharp S and ASCII aliases", "ẞample.txt", "ssample.txt"],
  ["case-folded parent directories", "Reports/first.txt", "reports/second.txt"],
  ["a file also used as a directory", "reports", "reports/nested.txt"],
])("refuses %s before creating any extracted file", async (_kind, first, second) => {
  await using temp = await temporaryDirectory();
  const archive = NodePath.join(temp.path, "snapshot.t3backup");
  const authenticated = NodePath.join(temp.path, "authenticated.gz");
  const extracted = NodePath.join(temp.path, "out");
  const passphrase = Redacted.make(NodeCrypto.randomUUID());
  await writeBackupArchive(
    archive,
    passphrase,
    inventoriedTar(
      new Map([
        ["userdata/statev2.sqlite", Buffer.from("database fixture")],
        ["userdata/environment-id", Buffer.from(metadata.environmentId)],
        [`userdata/attachments/${first}`, Buffer.from("first fixture")],
        [`userdata/attachments/${second}`, Buffer.from("second fixture")],
      ]),
    ),
  );
  await authenticateBackupArchive(archive, passphrase, authenticated);
  const error = await extractBackupTar(authenticated, extracted).catch((error: unknown) => error);
  expect(error).toMatchObject({ reason: "entry" });
  await expect(NodeFSP.stat(extracted)).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses to pack names that collide on case-insensitive volumes", async () => {
  await using temp = await temporaryDirectory();
  const file = NodePath.join(temp.path, "fixture");
  await NodeFSP.writeFile(file, "fixture");
  const tar = packBackupTar(
    ["Example.txt", "example.txt"].map((name) => ({
      name: `userdata/attachments/${name}`,
      path: file,
    })),
    metadata,
  );
  try {
    const error = await tar.next().catch((error: unknown) => error);
    expect(error).toMatchObject({ reason: "entry" });
  } finally {
    await tar.return(undefined);
  }
});
