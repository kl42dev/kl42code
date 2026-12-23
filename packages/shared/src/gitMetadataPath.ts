// @effect-diagnostics nodeBuiltinImport:off -- The same path check runs inside standalone provider hooks.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const GIT_METADATA_APPROVAL_REASON = "Targets Git metadata.";

// Keep this factory self-contained so injected extensions can run it without T3 imports.
function makeGitMetadataPath(
  fileSystem: Pick<typeof NodeFS, "lstatSync" | "realpathSync">,
  path: Pick<typeof NodePath, "basename" | "dirname" | "isAbsolute" | "resolve" | "sep">,
) {
  const componentPattern = /^(?:\.git|git~1)[. ]*(?::[\s\S]*)?$/i;
  const separator = path.sep === "\\" ? /[\\/]/ : "/";

  function isGitMetadataComponent(component: string): boolean {
    return componentPattern.test(component);
  }

  function canonicalTarget(target: string, workingDirectory: string): string | undefined {
    // Pass the spelling to realpath before collapsing parent segments across links.
    let candidate = path.isAbsolute(target) ? target : workingDirectory + path.sep + target;
    const missingSegments: string[] = [];
    while (true) {
      try {
        return path.resolve(fileSystem.realpathSync.native(candidate), ...missingSegments);
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null | undefined)?.code !== "ENOENT")
          return undefined;
      }
      try {
        fileSystem.lstatSync(candidate);
        return undefined;
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null | undefined)?.code !== "ENOENT")
          return undefined;
      }
      const parent = path.dirname(candidate);
      if (parent === candidate) return undefined;
      missingSegments.unshift(path.basename(candidate));
      candidate = parent;
    }
  }

  function presentsGitMetadata(target: unknown, workingDirectory?: string | null): boolean {
    if (
      typeof target !== "string" ||
      target.trim().length === 0 ||
      target.includes("\0") ||
      /^~|^[a-z][a-z0-9+.-]*:\/|^(?:[\\/]?|[\\/]{2}[?.][\\/])[a-z]:/i.test(target)
    ) {
      return false;
    }
    if (target.split(separator).some(isGitMetadataComponent)) return true;
    if (typeof workingDirectory !== "string" || workingDirectory.trim().length === 0) return false;
    return (
      canonicalTarget(target, workingDirectory)?.split(separator).some(isGitMetadataComponent) ??
      false
    );
  }

  function overlay(
    baseDecision: "allow" | "ask" | "deny",
    presentedTargets: ReadonlyArray<unknown>,
    workingDirectory?: string | null,
  ): "allow" | "ask" | "deny" {
    return baseDecision === "allow" &&
      presentedTargets.some((target) => presentsGitMetadata(target, workingDirectory))
      ? "ask"
      : baseDecision;
  }

  return { isGitMetadataComponent, presentsGitMetadata, overlay };
}

export const { isGitMetadataComponent, presentsGitMetadata, overlay } = makeGitMetadataPath(
  NodeFS,
  NodePath,
);

export const GIT_METADATA_EXTENSION_SOURCE =
  "const { overlay: overlayGitMetadataEdit } = (" +
  makeGitMetadataPath.toString() +
  ")(NodeFS, NodePath);";

export const GIT_METADATA_GLOB_PATTERNS = [
  ".git",
  ".giT",
  ".gIt",
  ".gIT",
  ".Git",
  ".GiT",
  ".GIt",
  ".GIT",
].flatMap((component) => [
  component,
  component + "/**",
  "**/" + component,
  "**/" + component + "/**",
]);
