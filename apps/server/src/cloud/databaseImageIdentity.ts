// @effect-diagnostics nodeBuiltinImport:off -- Shared by the raw launcher and archive publication.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { readSmallServiceFile, replaceFileDurably, syncDirectory } from "./serviceFiles.ts";

export const isDatabaseImageIdentity = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);

export function readDatabaseImageIdentity(canonicalDatabasePath: string): string | undefined {
  const contents = readSmallServiceFile(`${canonicalDatabasePath}.image-id`, 64);
  if (contents === undefined) return undefined;
  const identity = contents.trim();
  if (!isDatabaseImageIdentity(identity))
    throw new Error("The database image identity is invalid.");
  return identity;
}

/** The caller holds home ownership and an exclusive layout lease for this physical directory. */
export async function writeDatabaseImageIdentity(
  canonicalDatabasePath: string,
  identity = NodeCrypto.randomUUID() as string,
): Promise<string> {
  await replaceFileDurably(`${canonicalDatabasePath}.image-id`, `${identity}\n`);
  return identity;
}

/** Revert only after archive publication has undone every move, with the same exclusive lease. */
export async function revertDatabaseImageIdentity(
  canonicalDatabasePath: string,
  previous: string | undefined,
): Promise<void> {
  if (previous !== undefined) {
    await writeDatabaseImageIdentity(canonicalDatabasePath, previous);
    return;
  }
  await NodeFSP.rm(`${canonicalDatabasePath}.image-id`, { force: true });
  await syncDirectory(NodePath.dirname(canonicalDatabasePath));
}
