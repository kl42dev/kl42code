import type { LibraryContentDigest } from "@t3tools/contracts/library";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import type { PackageLibrary } from "../library/PackageLibrary.ts";
import {
  planSkillMaterialization,
  type LibraryMaterializeRef,
} from "../library/librarySkillMaterializationPlan.ts";
import type { SkillMutationTree } from "./SkillMutationTree.ts";
import type * as Worker from "./SkillMutationWorker.ts";
import { SkillOperationExecutorError } from "./SkillOperationObservation.ts";
import {
  estimateCopyUndoArchiveBytes,
  type CopyProvenanceFileInput,
  type CopyProvenanceKind,
} from "./skillCopyProvenance.ts";

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export type CopyPlan = Parameters<SkillMutationTree["Service"]["publishCopy"]>[3];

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
  readonly undoEstimatedBytes: number;
  readonly undoLimitBytes: number;
  readonly undoAvailable: boolean;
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

function decodeUtf8Strict(bytes: Uint8Array): string | null {
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    return null;
  }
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

  const component = opened.revision.components.find((entry) => entry.id === ref.componentId);
  if (component === undefined) {
    return yield* Effect.fail("component-not-found" as const);
  }
  if (component.kind !== "skill") {
    return yield* Effect.fail("not-skill" as const);
  }
  const skillMdPackagePath = `${component.path}/SKILL.md`;
  if (!opened.revision.files.some((file) => file.path === skillMdPackagePath)) {
    return yield* Effect.fail("unsupported-layout" as const);
  }

  const rawSkillMdBytes = yield* opened
    .readFile(skillMdPackagePath)
    .pipe(Effect.mapError(mapLibraryReadError));
  const skillMdText = decodeUtf8Strict(rawSkillMdBytes);
  if (skillMdText === null) {
    return yield* Effect.fail("invalid-frontmatter" as const);
  }

  const planned = planSkillMaterialization({
    revision: opened.revision,
    componentId: ref.componentId,
    skillMdText,
  });
  if (!planned.ok) {
    return yield* Effect.fail(planned.reason);
  }

  const inputFiles: Array<CopyProvenanceFileInput> = [];
  for (const plannedFile of planned.plan.files) {
    const bytes =
      plannedFile.relativePath === "SKILL.md"
        ? rawSkillMdBytes
        : yield* opened
            .readFile(plannedFile.descriptor.path)
            .pipe(Effect.mapError(mapLibraryReadError));
    inputFiles.push({
      path: plannedFile.relativePath,
      bytes,
      executable: plannedFile.descriptor.executable,
    });
  }

  const prepared = yield* deps.worker
    .prepareCopy({
      packageId: ref.packageId,
      revisionId: ref.revisionId,
      componentId: ref.componentId,
      ...(spaceHint === undefined ? {} : { spaceHint }),
      files: inputFiles,
    })
    .pipe(Effect.mapError(() => "worker-unavailable" as const));

  if (!prepared.ok) {
    return yield* Effect.fail(prepared.reason);
  }

  const finalFiles = inputFiles.map((file) =>
    file.path === "SKILL.md" ? { ...file, bytes: prepared.skillMdBytes } : file,
  );
  const executableCount = finalFiles.filter((file) => file.executable).length;
  const undoEstimate = estimateCopyUndoArchiveBytes(
    finalFiles.map((file) => ({ path: file.path, size: file.bytes.byteLength })),
  );

  return {
    copyPlan: {
      descriptorDigest: prepared.descriptorDigest,
      files: finalFiles,
    },
    provenanceKind: prepared.provenanceKind,
    portableDigest: prepared.portableDigest,
    descriptorDigest: prepared.descriptorDigest,
    fileCount: prepared.fileCount,
    totalBytes: prepared.totalBytes,
    executableCount,
    undoEstimatedBytes: undoEstimate.estimatedBytes,
    undoLimitBytes: undoEstimate.limitBytes,
    undoAvailable: undoEstimate.undoAvailable,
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
