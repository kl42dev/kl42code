import type { LibraryContentDigest } from "@t3tools/contracts/library";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import type { PackageLibrary } from "../library/PackageLibrary.ts";
import {
  planSkillMaterializationDescriptors,
  type LibraryMaterializeRef,
} from "../library/librarySkillMaterializationPlan.ts";
import type * as Worker from "./SkillMutationWorker.ts";
import { SkillOperationExecutorError } from "./SkillOperationObservation.ts";
import type { CopyProvenanceKind } from "./skillCopyProvenance.ts";
import type { CopyLibraryPublishPlan, CopyLibrarySource } from "./skillMutationWorkerMain.ts";
import * as Archive from "./skillTreeArchive.ts";

export type CopyPlan = CopyLibraryPublishPlan;

export type CopyPacketFailureReason =
  | "revision-not-found"
  | "revision-corrupt"
  | "component-not-found"
  | "not-skill"
  | "invalid-input"
  | "invalid-frontmatter"
  | "unsupported-layout"
  | "unsafe-path"
  | "limit"
  | "library-storage-error"
  | "worker-unavailable";

export interface PreparedCopyPacket {
  readonly copyPlan: CopyPlan;
  readonly provenanceKind: CopyProvenanceKind;
  readonly portableDigest: string | null;
  readonly descriptorDigest: LibraryContentDigest;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly executableCount: number;
  readonly archiveBytes: number;
}

export interface CopyPacketDependencies {
  readonly library: PackageLibrary["Service"];
  readonly worker: Worker.SkillMutationWorker["Service"];
}

export interface ReviewedCopyPacketExpectation {
  readonly ref: LibraryMaterializeRef;
  readonly spaceHint?: string;
  readonly provenanceKind: CopyProvenanceKind;
  readonly portableDigest: string | null;
  readonly descriptorDigest: LibraryContentDigest;
  readonly fileCount: number;
  readonly totalBytes: number;
}

function mapLibraryReadError(error: { readonly _tag: string }): CopyPacketFailureReason {
  switch (error._tag) {
    case "LibraryRevisionNotFoundError":
      return "revision-not-found";
    case "LibraryRevisionCorruptError":
      return "revision-corrupt";
    case "LibraryRevisionFileNotFoundError":
      return "unsupported-layout";
    default:
      return "library-storage-error";
  }
}

export const buildCopyPacket = Effect.fn("skillCopyPacket.buildCopyPacket")(function* (
  deps: CopyPacketDependencies,
  ref: LibraryMaterializeRef,
  spaceHint: string | undefined,
): Effect.fn.Return<PreparedCopyPacket, CopyPacketFailureReason> {
  const opened = yield* deps.library
    .openRevision({
      packageId: ref.packageId,
      revisionId: ref.revisionId,
    })
    .pipe(Effect.mapError(mapLibraryReadError));

  // R-73: validate all component, path, and size/count limits purely from descriptors before any read.
  const planned = planSkillMaterializationDescriptors({
    revision: opened.revision,
    componentId: ref.componentId,
  });
  if (!planned.ok) {
    return yield* Effect.fail(planned.reason);
  }

  const source: CopyLibrarySource = {
    blobsDir: opened.blobsDir,
    packageId: ref.packageId,
    revisionId: ref.revisionId,
    componentId: ref.componentId,
    ...(spaceHint === undefined ? {} : { spaceHint }),
    files: planned.plan.files.map(({ relativePath, descriptor }) => ({
      path: relativePath,
      sha256: descriptor.sha256,
      size: descriptor.size,
      executable: descriptor.executable,
    })),
  };

  const prepared = yield* deps.worker
    .prepareCopy(source)
    .pipe(Effect.mapError(() => "worker-unavailable" as const));

  if (!prepared.ok) {
    return yield* Effect.fail(prepared.reason);
  }

  const executableCount = planned.plan.files.filter((file) => file.descriptor.executable).length;

  return {
    copyPlan: {
      kind: "library",
      descriptorDigest: prepared.descriptorDigest,
      source,
    },
    provenanceKind: prepared.provenanceKind,
    portableDigest: prepared.portableDigest,
    descriptorDigest: prepared.descriptorDigest,
    fileCount: prepared.fileCount,
    totalBytes: prepared.totalBytes,
    executableCount,
    archiveBytes: planned.plan.entryPaths.reduce(
      (size, path) => size + Archive.skillTreeArchiveRecordByteLength(Buffer.byteLength(path), 0),
      Archive.SKILL_TREE_ARCHIVE_HEADER_BYTES + prepared.totalBytes,
    ),
  };
});

export const prepareCopyPacketForReview = Effect.fn("skillCopyPacket.prepareCopyPacketForReview")(
  function* (
    deps: CopyPacketDependencies,
    expected: ReviewedCopyPacketExpectation,
  ): Effect.fn.Return<PreparedCopyPacket, SkillOperationExecutorError> {
    const packetResult = yield* Effect.result(
      buildCopyPacket(deps, expected.ref, expected.spaceHint),
    );
    if (Result.isFailure(packetResult)) {
      return yield* new SkillOperationExecutorError({
        reason: packetResult.failure === "worker-unavailable" ? "placement-unavailable" : "changed",
      });
    }
    const packet = packetResult.success;
    if (
      packet.descriptorDigest !== expected.descriptorDigest ||
      packet.provenanceKind !== expected.provenanceKind ||
      packet.portableDigest !== expected.portableDigest ||
      packet.fileCount !== expected.fileCount ||
      packet.totalBytes !== expected.totalBytes
    ) {
      return yield* new SkillOperationExecutorError({ reason: "changed" });
    }
    return packet;
  },
);
