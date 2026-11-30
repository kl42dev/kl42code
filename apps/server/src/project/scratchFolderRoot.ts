import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import type * as Path from "effect/Path";

/** Where No project threads keep their folders, whether or not this T3 home allows them. */
export const scratchFolderRoot = (baseDir: string, path: Path.Path) =>
  path.resolve(baseDir, "scratch");

const normalizeForScratchComparison = (
  directory: string,
  path: Path.Path,
  platform: NodeJS.Platform,
): string => {
  const normalized = normalizeProjectPathForComparison(path.resolve(directory));
  return platform === "darwin" || platform === "win32" ? normalized.toLowerCase() : normalized;
};

/**
 * Pure lexical comparison against the T3 home's Scratch folder root. Resolves both paths with the
 * same Path service, applies shared project-path comparison normalization, and folds case on
 * macOS and Windows without touching the filesystem.
 */
export const isScratchFolderRoot = (
  workspaceRoot: string,
  baseDir: string,
  path: Path.Path,
  platform: NodeJS.Platform,
): boolean =>
  normalizeForScratchComparison(workspaceRoot, path, platform) ===
  normalizeForScratchComparison(scratchFolderRoot(baseDir, path), path, platform);
