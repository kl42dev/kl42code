// @effect-diagnostics nodeBuiltinImport:off -- ownership is a process-lifetime local SQLite lock.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as HostProcess from "@t3tools/shared/HostProcess";

import type { PiDurableHostRecord, PiDurableVersionOffer } from "@t3tools/contracts/piDurableHost";

import {
  checkControlPaths,
  checkSocket,
  createStorageRoot,
  ensureLeaseFile,
  HOST_SOCKET_NAME,
  isCorruptHostRecord,
  readHostRecord,
  resolveHostPaths,
  writePrivateFile,
} from "../paths.ts";
import { HostError } from "../protocol/management.ts";
import type { HostLaunchInput } from "../server/hostSupervisor.ts";

export const HOST_BUSY_EXIT = 75;

function currentProcessStart(): string {
  if (HostProcess.Platform.defaultValue() === "linux") {
    const boot = NodeFS.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const stat = NodeFS.readFileSync("/proc/self/stat", "utf8");
    // After comm, starttime is field 22 (index 19).
    const ticks = stat
      .slice(stat.lastIndexOf(")") + 2)
      .trim()
      .split(/\s+/)[19];
    if (ticks === undefined) throw new HostError({ code: "launch-failed" });
    return `linux:${boot}:${ticks}`;
  }
  const start = NodeChildProcess.execFileSync(
    "/bin/ps",
    ["-p", String(process.pid), "-o", "lstart="],
    {
      encoding: "utf8",
      env: { LC_ALL: "C" },
    },
  ).trim();
  if (start.length === 0) throw new HostError({ code: "launch-failed" });
  return `darwin:${start}`;
}

export function acquireHostOwnership(input: HostLaunchInput, offer: PiDurableVersionOffer) {
  const paths = resolveHostPaths(input.paths, input.instanceId);
  checkControlPaths(paths, true);
  ensureLeaseFile(paths.lease);
  const db = new NodeSqlite.DatabaseSync(paths.lease);
  try {
    // Wait briefly for an incumbent already closing its listener to release the same inode.
    db.exec("PRAGMA busy_timeout = 1000;");
    if (db.prepare("PRAGMA journal_mode;").get()?.journal_mode !== "delete") {
      throw new HostError({ code: "unsafe-path" });
    }
    db.exec("BEGIN EXCLUSIVE;");
  } catch (cause) {
    db.close();
    if (cause instanceof Error && "errcode" in cause && cause.errcode === 5) {
      throw new HostError({ code: "starting-or-busy" });
    }
    throw cause;
  }
  try {
    let stale: boolean;
    try {
      stale = readHostRecord(paths) !== undefined;
    } catch (cause) {
      if (!isCorruptHostRecord(cause)) throw cause;
      stale = true;
    }
    createStorageRoot(paths);
    if (stale) NodeFS.unlinkSync(paths.record);
    if (checkSocket(paths.socket, false)) NodeFS.unlinkSync(paths.socket);

    const key = NodeCrypto.randomBytes(32);
    writePrivateFile(paths.key, key);
    const record: PiDurableHostRecord = {
      version: 1,
      instanceId: paths.instanceId,
      storageRoot: paths.storageRoot,
      pid: process.pid,
      processStart: currentProcessStart(),
      socket: HOST_SOCKET_NAME,
      epoch: NodeCrypto.randomUUID(),
      runtime: input.runtime,
      offer,
    };
    return {
      paths,
      key,
      record,
      publish: () => writePrivateFile(paths.record, JSON.stringify(record)),
      release: () => {
        try {
          if (readHostRecord(paths)?.epoch === record.epoch) NodeFS.unlinkSync(paths.record);
        } finally {
          db.close();
        }
      },
    };
  } catch (cause) {
    db.close();
    throw cause;
  }
}
