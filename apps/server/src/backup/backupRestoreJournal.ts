import { parseUnambiguousJson } from "@t3tools/contracts/unambiguousJson";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { SecretStoreFileIdentity } from "../auth/secretStoreFiles.ts";
import {
  RESTORE_DIRECTORY_MEMBERS,
  restoreInstallOrder,
  restoreParkOrder,
} from "./backupLayout.ts";

export const MAX_RESTORE_JOURNAL_BYTES = 16 * 1024;
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const uuid = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/),
);
const decimal = Schema.String.check(Schema.isPattern(/^(0|[1-9][0-9]{0,19})$/));
const identity = { device: decimal, inode: decimal };
const header = {
  version: Schema.Literal(1),
  operationId: uuid,
  keyId: uuid,
  originalLayout: Schema.Literals(["empty", "v2"]),
  replace: Schema.Boolean,
  newIdentity: Schema.Boolean,
};
const move = Schema.Struct({
  kind: Schema.Literals(["park", "install"]),
  member: Schema.String,
  ...identity,
});
type RestoreMove = typeof move.Type;

export const EnvironmentRestoreJournalV1 = Schema.Union([
  Schema.Struct({ ...header, phase: Schema.Literal("prepare") }),
  Schema.Struct({
    ...header,
    phase: Schema.Literal("commit"),
    environmentId: Schema.String.check(Schema.isNonEmpty()),
    preparedDb: Schema.Struct({ ...identity, size: decimal, mtimeNs: Schema.optionalKey(decimal) }),
    moves: Schema.Array(move),
  }).check(
    Schema.makeFilter(({ replace, originalLayout, moves }) => {
      const parks = restoreParkOrder();
      const installs = restoreInstallOrder(originalLayout);
      let lastPark = -1;
      let lastInstall = -1;
      for (const { kind, member } of moves) {
        if (kind === "park") {
          const index = parks.indexOf(member);
          if (!replace || lastInstall !== -1 || index <= lastPark) return false;
          lastPark = index;
        } else {
          const index = installs.indexOf(member);
          if (index <= lastInstall) return false;
          lastInstall = index;
        }
      }
      return true;
    }),
  ),
]);
export type EnvironmentRestoreJournalV1 = typeof EnvironmentRestoreJournalV1.Type;
const decode = Schema.decodeUnknownOption(EnvironmentRestoreJournalV1);
const encode = Schema.encodeSync(EnvironmentRestoreJournalV1);
const strict = { onExcessProperty: "error" } as const;

export function decodeEnvironmentRestoreJournal(
  bytes: Uint8Array,
): EnvironmentRestoreJournalV1 | null {
  if (bytes.length > MAX_RESTORE_JOURNAL_BYTES || bytes.at(-1) !== 10) return null;
  try {
    const json = parseUnambiguousJson(textDecoder.decode(bytes));
    return json.ok ? Option.getOrNull(decode(json.value, strict)) : null;
  } catch {
    return null;
  }
}

export function encodeEnvironmentRestoreJournal(journal: EnvironmentRestoreJournalV1): Buffer {
  const bytes = Buffer.from(JSON.stringify(encode(journal, strict)) + "\n");
  if (bytes.length > MAX_RESTORE_JOURNAL_BYTES) throw new Error("Restore journal exceeds 16 KiB.");
  return bytes;
}

export const restoreOperationDirectory = (operationId: string) =>
  `userdata/.backup-restore/${operationId}`;
export const restoreStageDirectory = (operationId: string) =>
  `${restoreOperationDirectory(operationId)}/stage`;
export const restoreRollbackDirectory = (operationId: string) => `backup-rollback-${operationId}`;

export function buildRestoreMovePlan(
  originalLayout: EnvironmentRestoreJournalV1["originalLayout"],
  replace: boolean,
  live: ReadonlyMap<string, SecretStoreFileIdentity>,
  staged: ReadonlyMap<string, SecretStoreFileIdentity>,
): ReadonlyArray<RestoreMove> {
  const moves = (
    kind: RestoreMove["kind"],
    members: ReadonlyArray<string>,
    entries: ReadonlyMap<string, SecretStoreFileIdentity>,
  ) =>
    members.flatMap((member) => {
      const entry = entries.get(member);
      return entry === undefined
        ? []
        : [{ kind, member, device: entry.device, inode: entry.inode }];
    });
  return [
    ...moves("park", replace ? restoreParkOrder() : [], live),
    ...moves("install", restoreInstallOrder(originalLayout), staged),
  ];
}

export function classifyMoveSlot(
  move: RestoreMove,
  observed: {
    readonly homeDevice: string;
    readonly replace: boolean;
    readonly source: SecretStoreFileIdentity | null;
    readonly destination: (SecretStoreFileIdentity & { readonly emptyDirectory?: boolean }) | null;
  },
): { status: "done" | "pending" } | { status: "conflict"; discrepancy: string } {
  const { homeDevice, replace, source, destination } = observed;
  const matches = (slot: SecretStoreFileIdentity | null) =>
    slot?.device === homeDevice && slot.inode === move.inode;
  if (matches(destination)) return { status: "done" };
  if (
    matches(source) &&
    (destination === null ||
      (move.kind === "install" &&
        !replace &&
        destination.device === homeDevice &&
        destination.emptyDirectory === true &&
        RESTORE_DIRECTORY_MEMBERS.includes(move.member)))
  )
    return { status: "pending" };
  return {
    status: "conflict",
    discrepancy: `Cannot ${move.kind} ${move.member} (expected inode ${move.inode} on device ${homeDevice}; source ${source === null ? "absent" : `${source.device}:${source.inode}`}, destination ${destination === null ? "absent" : `${destination.device}:${destination.inode}`}).`,
  };
}
