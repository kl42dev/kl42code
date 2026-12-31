// @effect-diagnostics nodeBuiltinImport:off - Exclusive links, no-follow reads, inode identity and directory fsync are filesystem boundaries missing from Effect's API.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";

import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  createDeterministicAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPathById,
} from "../attachmentStore.ts";
import type * as FactoryIntakeStore from "./FactoryIntakeStore.ts";

export class FactoryAttachmentCustodyError extends Schema.TaggedError<FactoryAttachmentCustodyError>()(
  "FactoryAttachmentCustodyError",
  {
    reason: Schema.Literals(["invalid", "missing", "mismatch", "corrupt", "untrusted", "io"]),
    index: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export type FactoryIntakeStoreHandle = Effect.Success<ReturnType<typeof FactoryIntakeStore.open>>;

export interface FactoryPendingAttachment {
  readonly pendingId: string;
  readonly sha256: string;
  readonly byteSize: number;
}

export interface FactoryAdmission extends Omit<
  FactoryIntakeStore.FactoryIntakeEnvelope,
  "attachments"
> {
  readonly attachments: ReadonlyArray<FactoryPendingAttachment>;
}

export type FactoryAdmissionResult =
  | {
      readonly outcome: "saved" | "replayed";
      readonly receipt: FactoryIntakeStore.FactoryIntakeReceipt;
      readonly attachments: ReadonlyArray<"available" | "unavailable">;
    }
  | { readonly outcome: "conflict"; readonly receiptId: string };

const CUSTODY_SEGMENT = "factory";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CUSTODY_ID = new RegExp(`^factory-${UUID}$`);
const CLAIM = new RegExp(`^\\.(factory-${UUID})\\.(pending|abandoned)$`);
const TEMP_FILE = new RegExp(`^\\.(factory-${UUID})\\.${UUID}\\.tmp$`);
// Every form the upload route and the preview recorders create; `.part` only names partial uploads.
const PENDING_ID = new RegExp(
  `^${PENDING_ATTACHMENT_THREAD_SEGMENT}-${UUID}(?:-(?!part$)[a-z0-9]{1,10})?$`,
);
const READ_REGULAR =
  NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK;
// All intake handles in the exclusive destination process share the same bounded set of locks.
const admissionLocks = Array.from({ length: 32 }, () => Semaphore.makeUnsafe(1));

type Materialized = "available" | "missing" | "mismatch" | "corrupt";
type ClaimState = "pending" | "abandoned";

const hasCode = (cause: unknown, ...codes: ReadonlyArray<string>) =>
  cause instanceof Error && "code" in cause && codes.includes(String(cause.code));

/** Opens a regular file without following a link or blocking on a FIFO. */
async function openRegular(path: string) {
  let handle: NodeFSP.FileHandle;
  try {
    handle = await NodeFSP.open(path, READ_REGULAR);
  } catch (cause) {
    if (hasCode(cause, "ENOENT", "ENOTDIR")) return "absent" as const;
    if (hasCode(cause, "ELOOP", "EMLINK")) return "irregular" as const;
    throw cause;
  }
  const info = await handle.stat().catch(async (cause: unknown) => {
    await handle.close();
    throw cause;
  });
  if (info.isFile()) return { handle, size: info.size };
  await handle.close();
  return "irregular" as const;
}

/** Bound the read to the observed size and one byte to detect growth. */
async function digestOf(handle: NodeFSP.FileHandle, byteSize: number) {
  const hash = NodeCrypto.createHash("sha256");
  let size = 0;
  for await (const chunk of handle.createReadStream({
    autoClose: false,
    start: 0,
    end: byteSize,
  })) {
    hash.update(chunk as Buffer);
    size += (chunk as Buffer).byteLength;
  }
  return { sha256: hash.digest("hex"), byteSize: size };
}

async function retained(path: string, ref: FactoryPendingAttachment) {
  const opened = await openRegular(path);
  if (opened === "absent") return "absent";
  if (opened === "irregular") return "corrupt";
  try {
    if (opened.size > PROVIDER_SEND_TURN_MAX_FILE_BYTES) return "corrupt";
    const actual = await digestOf(opened.handle, opened.size);
    if (actual.sha256 !== ref.sha256) return "corrupt";
    return actual.byteSize === ref.byteSize ? "available" : "mismatch";
  } finally {
    await opened.handle.close();
  }
}

async function syncDirectory(path: string) {
  const handle = await NodeFSP.open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

const ignoreMissing = (cause: unknown) => {
  if (!hasCode(cause, "ENOENT")) throw cause;
};

const isInvalid = (ref: FactoryPendingAttachment) =>
  !PENDING_ID.test(ref.pendingId) ||
  !/^[0-9a-f]{64}$/.test(ref.sha256) ||
  !Number.isSafeInteger(ref.byteSize) ||
  ref.byteSize < 0 ||
  ref.byteSize > PROVIDER_SEND_TURN_MAX_FILE_BYTES;

/** Inode identities of a path's physical ancestors, starting at its deepest existing one. */
function physicalAncestors(path: string) {
  let existing = NodePath.resolve(path);
  for (;;) {
    try {
      existing = NodeFS.realpathSync.native(existing);
      break;
    } catch (cause) {
      const parent = NodePath.dirname(existing);
      if (!hasCode(cause, "ENOENT") || parent === existing) throw cause;
      existing = parent;
    }
  }
  const identities: string[] = [];
  for (let current = existing; ; current = NodePath.dirname(current)) {
    const info = NodeFS.statSync(current);
    identities.push(`${info.dev}:${info.ino}`);
    if (NodePath.dirname(current) === current) return identities;
  }
}

/** Refuses a custody path that is, contains, or lies inside the ordinary directory by any alias. */
function requireDisjoint(custodyDir: string, attachmentsDir: string) {
  const ordinary = NodeFS.statSync(attachmentsDir);
  if (!ordinary.isDirectory()) throw new Error("The ordinary attachments directory is missing");
  const custody = physicalAncestors(custodyDir);
  const custodyInfo = NodeFS.statSync(custodyDir, { throwIfNoEntry: false });
  if (
    custody.includes(`${ordinary.dev}:${ordinary.ino}`) ||
    (custodyInfo !== undefined &&
      physicalAncestors(attachmentsDir).includes(`${custodyInfo.dev}:${custodyInfo.ino}`))
  ) {
    throw new Error("Custody must be physically separate from the ordinary attachments directory");
  }
}

/**
 * Opens custody for one destination. Recovery deletes only copies whose claims prove them abandoned
 * and that the verified inventory does not reference; other unreferenced copies are kept in `parked`.
 * Call it only while this process exclusively owns the destination, before any admission, and share
 * the handle: a live writer could still be reusing an abandoned copy or filling a claimed temp.
 */
export const openAtExclusiveStartup = Effect.fn("FactoryAttachmentCustody.open")(
  function* (options: {
    readonly attachmentsDir: string;
    readonly custodyDir: string;
    readonly store: FactoryIntakeStoreHandle;
  }) {
    const { store } = options;
    const io = <A>(operation: () => Promise<A>, index?: number) =>
      Effect.tryPromise({
        try: operation,
        catch: (cause) => new FactoryAttachmentCustodyError({ reason: "io", index, cause }),
      });

    const userId = yield* HostProcess.UserId;
    const { created, custodyDir, attachmentsDir, directoryId } = yield* Effect.try({
      try: () => {
        for (const dir of [options.attachmentsDir, options.custodyDir]) {
          if (dir.split(NodePath.sep).includes("..")) throw new Error("Ambiguous directory");
        }
        const custodyDir = NodePath.resolve(options.custodyDir);
        const attachmentsDir = NodePath.resolve(options.attachmentsDir);
        requireDisjoint(custodyDir, attachmentsDir);
        let made = true;
        try {
          NodeFS.mkdirSync(custodyDir, { mode: 0o700 });
        } catch (cause) {
          if (!hasCode(cause, "EEXIST")) throw cause;
          made = false;
        }
        const info = NodeFS.lstatSync(custodyDir);
        if (
          !info.isDirectory() ||
          (userId !== undefined && (info.uid !== userId || (info.mode & 0o077) !== 0))
        ) {
          throw new Error("Custody directory is not a private directory of this user");
        }
        requireDisjoint(custodyDir, attachmentsDir);
        return {
          created: made,
          custodyDir,
          attachmentsDir,
          directoryId: `${info.dev}:${info.ino}`,
        };
      },
      catch: (cause) => new FactoryAttachmentCustodyError({ reason: "untrusted", cause }),
    });
    if (created) yield* io(() => syncDirectory(NodePath.dirname(custodyDir)));

    const inside = (name: string) => NodePath.join(custodyDir, name);
    const claimPath = (id: string, state: ClaimState) => inside(`.${id}.${state}`);

    const referenced = yield* store.stagedReferences();
    const recovery = yield* io(async () => {
      const entries = await NodeFSP.readdir(custodyDir, { withFileTypes: true });
      const names = new Set(entries.map((entry) => entry.name));
      const files = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
      const claims = new Map<string, ClaimState>();
      for (const name of files) {
        const match = CLAIM.exec(name);
        if (match && claims.get(match[1]!) !== "pending") {
          claims.set(match[1]!, match[2] as ClaimState);
        }
      }
      const reclaimed: string[] = [];
      for (const name of files) {
        if (claims.has(TEMP_FILE.exec(name)?.[1] ?? "")) {
          await NodeFSP.unlink(inside(name));
          reclaimed.push(name);
        }
      }
      for (const [id, state] of claims) {
        const unclaim = () =>
          Promise.all([
            NodeFSP.unlink(claimPath(id, "pending")).catch(ignoreMissing),
            NodeFSP.unlink(claimPath(id, "abandoned")).catch(ignoreMissing),
          ]);
        if (referenced.has(id) || !names.has(id)) {
          await unclaim();
        } else if (state === "abandoned" && files.has(id)) {
          await NodeFSP.unlink(inside(id));
          reclaimed.push(id);
          await unclaim();
        }
      }
      if (claims.size > 0) await syncDirectory(custodyDir);
      const parked = [...files]
        .filter((name) => CUSTODY_ID.test(name) && !referenced.has(name))
        .filter((name) => !reclaimed.includes(name))
        .toSorted();
      return { reclaimed, parked };
    });

    /** Marks a copy as possibly referenced before it is published or committed. */
    const claim = async (id: string, touched: Set<string>) => {
      try {
        await NodeFSP.rename(claimPath(id, "abandoned"), claimPath(id, "pending"));
        touched.add(id);
        return;
      } catch (cause) {
        ignoreMissing(cause);
      }
      if (NodeFS.existsSync(inside(id))) return;
      await (
        await NodeFSP.open(claimPath(id, "pending"), "wx", 0o600).catch((cause: unknown) => {
          if (!hasCode(cause, "EEXIST")) throw cause;
          return NodeFSP.open(claimPath(id, "pending"), "r");
        })
      ).close();
      touched.add(id);
    };

    const materialize = async (
      ref: FactoryPendingAttachment,
      id: string,
      touched: Set<string>,
    ): Promise<Materialized> => {
      const target = inside(id);
      const existing = await retained(target, ref);
      if (existing === "available") await claim(id, touched);
      if (existing !== "absent") return existing;
      const source = resolveAttachmentPathById({ attachmentsDir, attachmentId: ref.pendingId });
      const opened = source === null ? "absent" : await openRegular(source);
      if (opened === "absent" || opened === "irregular") return "missing";
      const temp = inside(`.${id}.${NodeCrypto.randomUUID()}.tmp`);
      try {
        if (opened.size !== ref.byteSize) return "mismatch";
        await claim(id, touched);
        await NodeStreamPromises.pipeline(
          opened.handle.createReadStream({ autoClose: false, start: 0, end: ref.byteSize }),
          NodeFS.createWriteStream(temp, { flags: "wx", mode: 0o600, flush: true }),
        );
        // Verify what landed on disk: the original can be replaced or truncated while it is copied.
        if ((await retained(temp, ref)) !== "available") return "mismatch";
        await NodeFSP.chmod(temp, 0o400);
        try {
          await NodeFSP.link(temp, target);
          return "available";
        } catch (cause) {
          if (!hasCode(cause, "EEXIST")) throw cause;
          const winner = await retained(target, ref);
          return winner === "absent" ? "corrupt" : winner;
        }
      } finally {
        await opened.handle.close();
        await NodeFSP.rm(temp, { force: true });
      }
    };

    const lockOf = (input: FactoryAdmission) =>
      admissionLocks[
        NodeCrypto.createHash("sha256")
          .update(
            JSON.stringify([
              directoryId,
              input.environmentId,
              input.sourceNamespace,
              input.requestId,
            ]),
          )
          .digest()[0]! % admissionLocks.length
      ]!;

    /** Settles claims once the receipt is known; a failure leaves them pending, which only keeps bytes. */
    const settle = (ids: Iterable<string>, outcome: "referenced" | "abandoned") =>
      Effect.ignore(
        io(async () => {
          for (const id of ids) {
            await (
              outcome === "abandoned"
                ? NodeFSP.rename(claimPath(id, "pending"), claimPath(id, "abandoned"))
                : NodeFSP.unlink(claimPath(id, "pending"))
            ).catch(ignoreMissing);
            if (outcome === "referenced") {
              await NodeFSP.unlink(claimPath(id, "abandoned")).catch(ignoreMissing);
            }
          }
        }),
      );

    /**
     * Copies each verified pending upload to its deterministic private file, then records the
     * receipt. No intake transaction spans the copies. A retry whose bytes are gone is answered
     * from its receipt and never admitted.
     */
    const admit = Effect.fn("FactoryAttachmentCustody.admit")(function* (input: FactoryAdmission) {
      const refs = input.attachments;
      if (refs.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
        return yield* new FactoryAttachmentCustodyError({ reason: "invalid" });
      }
      const invalid = refs.findIndex(isInvalid);
      if (invalid !== -1) {
        return yield* new FactoryAttachmentCustodyError({ reason: "invalid", index: invalid });
      }
      const envelope: FactoryIntakeStore.FactoryIntakeEnvelope = {
        ...input,
        attachments: refs.map((ref, index) => ({
          stagedId: String(
            createDeterministicAttachmentId(
              CUSTODY_SEGMENT,
              JSON.stringify([
                input.environmentId,
                input.sourceNamespace,
                input.requestId,
                index,
                ref.sha256,
              ]),
            ),
          ),
          sha256: ref.sha256,
          byteSize: ref.byteSize,
        })),
      };
      const ids = envelope.attachments.map((ref) => ref.stagedId);

      const staged = yield* lockOf(input).withPermits(1)(
        Effect.gen(function* () {
          // Validates every intake field before staging, and answers a conflict without copies.
          const earlier = yield* store.replay(envelope);
          if (earlier?.outcome === "conflict") return earlier;

          const touched = new Set<string>();
          const states: Materialized[] = [];
          for (const [index, ref] of refs.entries()) {
            states.push(yield* io(() => materialize(ref, ids[index]!, touched), index));
          }
          if (touched.size > 0) yield* io(() => syncDirectory(custodyDir));

          if (states.every((state) => state === "available")) {
            const result = yield* store.accept(envelope).pipe(
              Effect.tapError(() =>
                store.replay(envelope).pipe(
                  Effect.flatMap((after) =>
                    after === null
                      ? settle(touched, "abandoned")
                      : after.outcome === "replayed"
                        ? settle(ids, "referenced")
                        : Effect.void,
                  ),
                  Effect.ignore,
                ),
              ),
            );
            if (result.outcome === "conflict") return result;
            yield* settle(ids, "referenced");
            return { ...result, attachments: ids.map(() => "available" as const) };
          }

          if (touched.size > 0) {
            const after = yield* store.replay(envelope);
            if (after === null) yield* settle(touched, "abandoned");
            else if (after.outcome === "replayed") yield* settle(ids, "referenced");
          }
          return { outcome: "blocked" as const, states };
        }),
      );
      if (staged.outcome !== "blocked") return staged;
      // This last lookup is read-only. A sibling may have supplied the missing bytes since staging.
      const result = yield* store.replay(envelope);
      if (result === null) {
        const index = staged.states.findIndex((state) => state !== "available");
        return yield* new FactoryAttachmentCustodyError({
          reason: staged.states[index] as Exclude<Materialized, "available">,
          index,
        });
      }
      if (result.outcome === "conflict") return result;
      const attachments = yield* Effect.forEach(refs, (ref, index) =>
        io(() => retained(inside(ids[index]!), ref), index).pipe(
          Effect.map((now) => (now === "available" ? now : ("unavailable" as const))),
        ),
      );
      return { ...result, attachments };
    });

    return { admit, reclaimed: recovery.reclaimed, parked: recovery.parked };
  },
);
