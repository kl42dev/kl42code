// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's realPath can preserve the caller's spelling.
import * as NodeFSP from "node:fs/promises";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

export interface ResolvedPath {
  readonly path: string;
  readonly missing: number;
}

export const nativeRealPath = (file: string) =>
  Effect.tryPromise({
    try: () => NodeFSP.realpath(file),
    catch: (cause) =>
      PlatformError.systemError({
        _tag: (cause as NodeJS.ErrnoException).code === "ENOENT" ? "NotFound" : "Unknown",
        module: "FileSystem",
        method: "realPath",
        pathOrDescriptor: file,
        cause,
      }),
  });

export const realPathThroughExisting = Effect.fn("ResolvedPaths.realPathThroughExisting")(
  function* (path: Path.Path, value: string) {
    const missing: Array<string> = [];
    let ancestor = value;
    while (true) {
      const real = yield* nativeRealPath(ancestor).pipe(Effect.option);
      if (Option.isSome(real)) {
        if (missing.length === 0) return { path: real.value, missing: 0 };
        const tail = path.normalize(missing.join(path.sep));
        return {
          path: path.join(real.value, tail),
          missing: tail.split(path.sep).filter((part) => part !== "." && part !== "..").length,
        };
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return null;
      missing.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  },
);

const isAscii = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0x7f) return false;
  }
  return true;
};

const foldPathCaseAndNfc = (value: string): string =>
  isAscii(value)
    ? value.toLowerCase()
    : value.normalize("NFC").toLowerCase().toUpperCase().normalize("NFC").toLowerCase();

export function isWithinExactRoot(
  path: Path.Path,
  candidate: string,
  root: string,
  foldCaseAndNfc = false,
): boolean {
  const lhs = foldCaseAndNfc ? foldPathCaseAndNfc(candidate) : candidate;
  const rhs = foldCaseAndNfc ? foldPathCaseAndNfc(root) : root;
  return lhs === rhs || lhs.startsWith(rhs.endsWith(path.sep) ? rhs : rhs + path.sep);
}

export function isWithinResolvedRoot(
  path: Path.Path,
  candidate: ResolvedPath,
  root: ResolvedPath,
  ignoreCase: boolean | "always",
): boolean {
  if (ignoreCase === "always") {
    return isWithinExactRoot(path, candidate.path, root.path, true);
  }
  if (!ignoreCase || (candidate.missing === 0 && root.missing === 0)) {
    return isWithinExactRoot(path, candidate.path, root.path);
  }
  const components = (value: string) => {
    const anchor = path.parse(value).root;
    return [anchor, ...value.slice(anchor.length).split(path.sep).filter(Boolean)];
  };
  const candidateParts = components(candidate.path);
  const rootParts = components(root.path);
  const existing = candidateParts.length - candidate.missing;
  return rootParts.every((part, index) => {
    const actual = candidateParts[index];
    if (actual === undefined) return false;
    return index < existing ? actual === part : actual.toLowerCase() === part.toLowerCase();
  });
}
