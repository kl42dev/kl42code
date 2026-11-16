import type { EnvironmentId, FilesystemBrowseResult } from "@t3tools/contracts";

import type { ComposerCommandItem } from "./ComposerCommandMenu";

// WS: a service sharing the desktop app's T3 home records the same environment ID, so it
// shares this computer's filesystem whatever address the connection uses.
export function isThisComputersServer(input: {
  readonly environmentId: EnvironmentId;
  readonly hostEnvironmentId: string | null;
  readonly isDesktopRenderer: boolean;
}): boolean {
  return (
    input.isDesktopRenderer &&
    input.hostEnvironmentId !== null &&
    input.environmentId === input.hostEnvironmentId
  );
}

/** The host path an `@` query names when it is absolute or under the home directory. */
export function composerLocalPathQuery(query: string, isDesktopRenderer: boolean): string | null {
  if (!isDesktopRenderer) return null;
  const trimmed = query.trim();
  return trimmed.startsWith("/") || trimmed === "~" || trimmed.startsWith("~/") ? trimmed : null;
}

export function composerLocalPathItems(input: {
  readonly result: FilesystemBrowseResult | null;
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
  readonly query: string;
}): ComposerCommandItem[] {
  const searchTarget = { environmentId: input.environmentId, cwd: input.cwd, query: input.query };
  return (input.result?.entries ?? []).map((entry) => {
    const pathKind = entry.kind ?? "directory";
    return {
      id: `path:${pathKind}:${entry.fullPath}`,
      type: "path",
      path: entry.fullPath,
      pathKind,
      searchTarget,
      label: entry.name,
      description: input.result?.parentPath ?? "",
    };
  });
}
