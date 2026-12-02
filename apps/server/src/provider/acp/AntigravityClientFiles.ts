import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import { openMediaFile, readMediaFileBytes } from "../../assets/MediaFile.ts";
import type { ServerInternalPathGuard } from "../../auth/serverInternalPaths.ts";
import { nativeRealPath } from "../../workspace/resolvedPaths.ts";

const CLIENT_FILE_MAX_BYTES = 8 * 1024 * 1024;

function isInsideRoot(path: Path.Path, root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Resolve all symlinks, including the final component, before checking workspace containment. */
const resolveClientFilePath = Effect.fn("AntigravityClientFiles.resolveClientFilePath")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly allowedRoots: ReadonlyArray<string>;
    readonly requestPath: string;
  }) {
    const { path } = input;
    const resolved = path.resolve(input.requestPath);
    const outside = EffectAcpErrors.AcpRequestError.invalidParams(
      `Path '${input.requestPath}' is outside the session workspace.`,
    );
    // Canonicalize the deepest existing ancestor, so a link above missing directories cannot escape.
    let candidate = resolved;
    const missingSuffix: Array<string> = [];
    let real: string;
    while (true) {
      const canonical = yield* nativeRealPath(candidate).pipe(Effect.option);
      if (Option.isSome(canonical)) {
        real = path.join(canonical.value, ...missingSuffix);
        break;
      }
      // Walk up only past missing entries, never dangling or unreadable links.
      const entryExists = yield* input.fileSystem.readLink(candidate).pipe(
        Effect.as(true),
        Effect.catch(() => input.fileSystem.exists(candidate)),
        Effect.orElseSucceed(() => true),
      );
      const parent = path.dirname(candidate);
      if (entryExists || parent === candidate) return yield* outside;
      missingSuffix.unshift(path.basename(candidate));
      candidate = parent;
    }
    const roots = yield* Effect.forEach(input.allowedRoots, (root) =>
      nativeRealPath(root).pipe(Effect.orElseSucceed(() => root)),
    );
    if (!roots.some((root) => isInsideRoot(path, root, real))) {
      return yield* outside;
    }
    return real;
  },
);

export const readAntigravityClientTextFile = Effect.fn("AntigravityClientFiles.readTextFile")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly allowedRoots: ReadonlyArray<string>;
    readonly request: EffectAcpSchema.ReadTextFileRequest;
    readonly internalPathGuard?: ServerInternalPathGuard | undefined;
  }): Effect.fn.Return<EffectAcpSchema.ReadTextFileResponse, EffectAcpErrors.AcpError> {
    const outsideWorkspace = EffectAcpErrors.AcpRequestError.invalidParams(
      `Path '${input.request.path}' is outside the session workspace.`,
    );
    if (
      input.internalPathGuard !== undefined &&
      input.internalPathGuard.isProtectedCanonicalPath(input.path.resolve(input.request.path))
    ) {
      return yield* outsideWorkspace;
    }
    const filePath = yield* resolveClientFilePath({ ...input, requestPath: input.request.path });
    if (
      input.internalPathGuard !== undefined &&
      input.internalPathGuard.isProtectedCanonicalPath(filePath)
    ) {
      return yield* outsideWorkspace;
    }
    const bytes = yield* Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* openMediaFile(
          filePath,
          input.internalPathGuard === undefined ? undefined : { guard: input.internalPathGuard },
        ).pipe(
          Effect.mapError((error) => {
            const code =
              error.cause instanceof Error && "code" in error.cause
                ? (error.cause as { code?: unknown }).code
                : undefined;
            if (code === "ENOENT") {
              return EffectAcpErrors.AcpRequestError.resourceNotFound(
                `File '${input.request.path}' not found.`,
              );
            }
            return EffectAcpErrors.AcpRequestError.internalError(
              `Could not read '${input.request.path}'.`,
            );
          }),
        );
        if (opened === null) {
          return yield* EffectAcpErrors.AcpRequestError.invalidParams(
            `File '${input.request.path}' is not a readable text file under ${CLIENT_FILE_MAX_BYTES} bytes.`,
          );
        }
        if (opened.info.size < 0n || opened.info.size > BigInt(CLIENT_FILE_MAX_BYTES)) {
          return yield* EffectAcpErrors.AcpRequestError.invalidParams(
            `File '${input.request.path}' is not a readable text file under ${CLIENT_FILE_MAX_BYTES} bytes.`,
          );
        }
        return yield* readMediaFileBytes(filePath, opened, Number(opened.info.size)).pipe(
          Effect.mapError(() =>
            EffectAcpErrors.AcpRequestError.internalError(
              `Could not read '${input.request.path}'.`,
            ),
          ),
        );
      }),
    );
    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () =>
        EffectAcpErrors.AcpRequestError.invalidParams(
          `File '${input.request.path}' is not a UTF-8 text file.`,
        ),
    });
    if (text.includes("\0")) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `File '${input.request.path}' contains binary data.`,
      );
    }
    const line = input.request.line ?? undefined;
    const limit = input.request.limit ?? undefined;
    if (line === undefined && limit === undefined) {
      return { content: text };
    }
    // ACP lines are 1-indexed. `limit` is a line count.
    const lines = text.split("\n");
    const start = Math.max(0, (line ?? 1) - 1);
    const end = limit === undefined ? lines.length : Math.min(lines.length, start + limit);
    return { content: lines.slice(start, end).join("\n") };
  },
);
