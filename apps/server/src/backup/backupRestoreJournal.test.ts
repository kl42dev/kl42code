// @effect-diagnostics nodeBuiltinImport:off -- Exercises physical path aliases in an isolated home.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { acquireIsolatedHomeFixture } from "../auth/secretStoreIsolation.testkit.ts";
import { isPathInsideHome, LEGACY_DATABASE, REPLACED_BACKUP_PATHS_V2 } from "./backupLayout.ts";
import {
  buildRestoreMovePlan,
  classifyMoveSlot,
  decodeEnvironmentRestoreJournal,
  encodeEnvironmentRestoreJournal,
  MAX_RESTORE_JOURNAL_BYTES,
  restoreOperationDirectory,
  restoreRollbackDirectory,
  restoreStageDirectory,
} from "./backupRestoreJournal.ts";

const operationId = "11111111-2222-4333-8444-555555555555";
const prepare = {
  version: 1,
  phase: "prepare",
  operationId,
  keyId: "01234567-89ab-4cde-8123-456789abcdef",
  originalLayout: "v2",
  replace: true,
  newIdentity: false,
} as const;
const oldFile = { device: "1", inode: "22" };
const newFile = { device: "1", inode: "33" };
const park = { kind: "park", member: "userdata/statev2.sqlite", ...oldFile } as const;
const install = { kind: "install", member: "userdata/statev2.sqlite", ...newFile } as const;
const commit = {
  ...prepare,
  phase: "commit",
  environmentId: "fixture-environment",
  preparedDb: { ...newFile, size: "8192", mtimeNs: "123" },
  moves: [park, install],
} as const;
const journalBytes = (value: unknown) => Buffer.from(JSON.stringify(value) + "\n");

it("round-trips both phases and derives the restore paths from the operation ID", () => {
  for (const journal of [prepare, commit]) {
    const encoded = encodeEnvironmentRestoreJournal(journal);
    expect(encoded.at(-1)).toBe(10);
    expect(decodeEnvironmentRestoreJournal(encoded)).toEqual(journal);
  }
  expect(restoreOperationDirectory(operationId)).toBe(`userdata/.backup-restore/${operationId}`);
  expect(restoreStageDirectory(operationId)).toBe(`userdata/.backup-restore/${operationId}/stage`);
  expect(restoreRollbackDirectory(operationId)).toBe(`backup-rollback-${operationId}`);
});

it("rejects ambiguous, oversized, malformed, or out-of-order journals", () => {
  const invalid = [
    Buffer.from(JSON.stringify(prepare)),
    Buffer.from(" ".repeat(MAX_RESTORE_JOURNAL_BYTES) + journalBytes(prepare).toString()),
    Buffer.from(journalBytes(prepare).toString().replace('"version":1', '"version":1,"version":1')),
    journalBytes({ ...prepare, extra: true }),
    journalBytes({ ...prepare, stageDir: "/elsewhere" }),
    journalBytes({ ...commit, rollbackDir: "/elsewhere" }),
    journalBytes({ ...commit, preparedDb: undefined }),
    journalBytes({ ...prepare, preparedDb: commit.preparedDb }),
    journalBytes({ ...prepare, operationId: operationId.replace("-4333", "-1333") }),
    journalBytes({ ...prepare, keyId: prepare.keyId.replace("-4cde", "-1cde") }),
    journalBytes({ ...commit, preparedDb: { ...commit.preparedDb, size: "08192" } }),
    journalBytes({ ...commit, preparedDb: { ...commit.preparedDb, mtimeNs: "-1" } }),
    journalBytes({ ...commit, moves: [{ ...install, member: "userdata/../private-keys" }] }),
    journalBytes({ ...commit, moves: [{ ...install, device: "100000000000000000000" }] }),
    journalBytes({ ...commit, moves: [{ ...install, inode: "33\n" }] }),
    journalBytes({ ...commit, moves: [park, park, install] }),
    journalBytes({ ...commit, moves: [install, park] }),
  ];
  for (const bytes of invalid) expect(decodeEnvironmentRestoreJournal(bytes)).toBeNull();
});

it("orders parks before installs and keeps the primary database last within each group", () => {
  expect(REPLACED_BACKUP_PATHS_V2).toContain("userdata/secrets-v2");
  expect(REPLACED_BACKUP_PATHS_V2).not.toContain("userdata/secrets");
  const live = new Map([
    [park.member, oldFile],
    [LEGACY_DATABASE, oldFile],
    ["userdata/statev2.sqlite-wal", oldFile],
  ]);
  const staged = new Map([
    [install.member, newFile],
    ["userdata/secrets-v2", newFile],
    ["userdata/secrets", newFile],
    ["userdata/attachments", newFile],
  ]);
  expect(
    buildRestoreMovePlan("v2", true, live, staged).map(({ kind, member }) => [kind, member]),
  ).toEqual([
    ["park", "userdata/state.sqlite"],
    ["park", "userdata/statev2.sqlite-wal"],
    ["park", "userdata/statev2.sqlite"],
    ["install", "userdata/secrets-v2"],
    ["install", "userdata/attachments"],
    ["install", "userdata/statev2.sqlite"],
  ]);
  expect(buildRestoreMovePlan("empty", false, live, staged).map((move) => move.member)).toEqual([
    "userdata/secrets",
    "userdata/secrets-v2",
    "userdata/attachments",
    "userdata/statev2.sqlite",
  ]);
});

it("recognizes paired moves across cuts and after the home device number changes", () => {
  const observedOld = { ...oldFile, device: "7" };
  const observedNew = { ...newFile, device: "7" };
  for (const [stage, live, rollback, parkStatus, installStatus] of [
    [observedNew, observedOld, null, "pending", "conflict"],
    [observedNew, null, observedOld, "done", "pending"],
    [null, observedNew, observedOld, "done", "done"],
  ] as const) {
    const observed = { homeDevice: "7", replace: true };
    expect(
      classifyMoveSlot(park, { ...observed, source: live, destination: rollback }).status,
    ).toBe(parkStatus);
    expect(
      classifyMoveSlot(install, { ...observed, source: stage, destination: live }).status,
    ).toBe(installStatus);
  }
  expect(
    classifyMoveSlot(install, {
      homeDevice: "7",
      replace: true,
      source: newFile,
      destination: null,
    }).status,
  ).toBe("conflict");
});

it("allows only an empty managed directory to be removed for a fresh install", () => {
  const observed = {
    homeDevice: "1",
    replace: false,
    source: newFile,
    destination: { ...oldFile, emptyDirectory: true },
  };
  const attachments = { ...install, member: "userdata/attachments" };
  expect(classifyMoveSlot(attachments, observed).status).toBe("pending");
  expect(classifyMoveSlot(attachments, { ...observed, replace: true }).status).toBe("conflict");
  expect(classifyMoveSlot(install, observed)).toMatchObject({
    status: "conflict",
    discrepancy: expect.stringContaining(install.member),
  });
});

it.effect("matches literal and physical home boundaries through aliases and missing leaves", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-restore-home-");
    const { fixtureRoot, baseDir, stateDir } = fixture;
    const alias = NodePath.join(fixtureRoot, "alias");
    const realState = NodePath.join(fixtureRoot, "actual-state");
    NodeFS.mkdirSync(baseDir);
    NodeFS.mkdirSync(realState);
    NodeFS.symlinkSync(baseDir, alias);
    NodeFS.symlinkSync(realState, stateDir);
    expect(isPathInsideHome(NodePath.join(baseDir, "backup-rollback-op", "archive"), baseDir)).toBe(
      true,
    );
    expect(isPathInsideHome(NodePath.join(baseDir, "private-keys", "archive"), baseDir)).toBe(true);
    expect(isPathInsideHome(NodePath.join(alias, "missing", "archive"), baseDir)).toBe(true);
    expect(isPathInsideHome(NodePath.join(realState, "attachments", "archive"), baseDir)).toBe(
      true,
    );
    expect(
      isPathInsideHome(NodePath.join(realState, ".backup-restore", "archive"), baseDir, stateDir),
    ).toBe(true);
    expect(isPathInsideHome(NodePath.join(`${baseDir}2`, "archive"), baseDir)).toBe(false);
    expect(
      isPathInsideHome(NodePath.join(baseDir, "absent", "archive"), NodePath.join(alias, "absent")),
    ).toBe(true);
  }),
);
