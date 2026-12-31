// @effect-diagnostics nodeBuiltinImport:off - Exclusive links, no-follow reads and directory fsync are filesystem boundaries missing from Effect's API.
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

import {
  createDeterministicAttachmentId,
  parseThreadSegmentFromAttachmentId,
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
const CUSTODY_ID = /^factory-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TEMP_FILE = /^\.factory-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;
const NO_FOLLOW = NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW;

type Materialized = "available" | "missing" | "mismatch" | "corrupt";

const hasCode = (cause: unknown, code: string) =>
  cause instanceof Error && "code" in cause && cause.code === code;

async function digestOf(path: string) {
  const hash = NodeCrypto.createHash("sha256");
  let byteSize = 0;
  const handle = await NodeFSP.open(path, NO_FOLLOW);
  try {
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      hash.update(chunk as Buffer);
      byteSize += (chunk as Buffer).byteLength;
    }
  } finally {
    await handle.close();
  }
  return { sha256: hash.digest("hex"), byteSize };
}

async function retained(path: string, ref: FactoryPendingAttachment) {
  try {
    const actual = await digestOf(path);
    return actual.sha256 === ref.sha256 && actual.byteSize === ref.byteSize
      ? "available"
      : "corrupt";
  } catch (cause) {
    return hasCode(cause, "ENOENT") ? "absent" : "corrupt";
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

const isInvalid = (ref: FactoryPendingAttachment) =>
  parseThreadSegmentFromAttachmentId(ref.pendingId) !== PENDING_ATTACHMENT_THREAD_SEGMENT ||
  !/^[0-9a-f]{64}$/.test(ref.sha256) ||
  !Number.isSafeInteger(ref.byteSize) ||
  ref.byteSize < 0 ||
  ref.byteSize > PROVIDER_SEND_TURN_MAX_FILE_BYTES;

/**
 * Opens custody for one destination and reclaims what no receipt references.
 * Call it only while this process exclusively owns the destination at startup, before any
 * admission: a copy published by a still-running claimer is unreferenced until its receipt commits.
 */
export const openAtExclusiveStartup = Effect.fn("FactoryAttachmentCustody.open")(
  function* (options: {
    readonly attachmentsDir: string;
    readonly custodyDir: string;
    readonly store: FactoryIntakeStoreHandle;
  }) {
    const { attachmentsDir, custodyDir, store } = options;
    const io = <A>(operation: () => Promise<A>, index?: number) =>
      Effect.tryPromise({
        try: operation,
        catch: (cause) => new FactoryAttachmentCustodyError({ reason: "io", index, cause }),
      });

    const userId = yield* HostProcess.UserId;
    yield* Effect.try({
      try: () => {
        if (NodePath.resolve(custodyDir) === NodePath.resolve(attachmentsDir)) {
          throw new Error("Custody must not share the ordinary attachments directory");
        }
        try {
          NodeFS.mkdirSync(custodyDir, { mode: 0o700 });
        } catch (cause) {
          if (!hasCode(cause, "EEXIST")) throw cause;
        }
        const info = NodeFS.lstatSync(custodyDir);
        if (
          !info.isDirectory() ||
          (userId !== undefined && (info.uid !== userId || (info.mode & 0o077) !== 0))
        ) {
          throw new Error("Custody directory is not a private directory of this user");
        }
      },
      catch: (cause) => new FactoryAttachmentCustodyError({ reason: "untrusted", cause }),
    });

    const referenced = yield* store.stagedReferences();
    const reclaimed = yield* io(async () => {
      const names = (await NodeFSP.readdir(custodyDir)).filter(
        (name) => TEMP_FILE.test(name) || (CUSTODY_ID.test(name) && !referenced.has(name)),
      );
      for (const name of names) await NodeFSP.unlink(NodePath.join(custodyDir, name));
      await syncDirectory(custodyDir);
      return names;
    });

    const materialize = async (
      ref: FactoryPendingAttachment,
      id: string,
    ): Promise<Materialized> => {
      const target = NodePath.join(custodyDir, id);
      const existing = await retained(target, ref);
      if (existing !== "absent") return existing;
      const source = resolveAttachmentPathById({ attachmentsDir, attachmentId: ref.pendingId });
      const handle = source && (await NodeFSP.open(source, NO_FOLLOW).catch(() => null));
      if (!handle) return "missing";
      const temp = NodePath.join(custodyDir, `.factory-${NodeCrypto.randomUUID()}.tmp`);
      try {
        if ((await handle.stat()).size !== ref.byteSize) return "mismatch";
        await NodeStreamPromises.pipeline(
          handle.createReadStream({ autoClose: false }),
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
          return (await retained(target, ref)) === "available" ? "available" : "corrupt";
        }
      } finally {
        await handle.close();
        await NodeFSP.rm(temp, { force: true });
      }
    };

    /**
     * Copies each verified pending upload to its deterministic private file, then records the
     * receipt. No intake transaction spans the copies; recovery reclaims copies left by a failed
     * commit. A retry whose bytes are gone is answered from its receipt and never admitted.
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
      const states: Materialized[] = [];
      for (const [index, ref] of refs.entries()) {
        states.push(
          yield* io(() => materialize(ref, envelope.attachments[index]!.stagedId), index),
        );
      }
      const blocked = states.findIndex((state) => state !== "available");
      if (blocked === -1) {
        yield* io(() => syncDirectory(custodyDir));
        const result = yield* store.accept(envelope);
        return result.outcome === "conflict"
          ? result
          : { ...result, attachments: states.map(() => "available" as const) };
      }
      const result = yield* store.replay(envelope);
      if (result === null) {
        return yield* new FactoryAttachmentCustodyError({
          reason: states[blocked] as Exclude<Materialized, "available">,
          index: blocked,
        });
      }
      return result.outcome === "conflict"
        ? result
        : {
            ...result,
            attachments: states.map((state) => (state === "available" ? state : "unavailable")),
          };
    });

    return { admit, reclaimed };
  },
);
