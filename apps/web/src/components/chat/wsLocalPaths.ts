import { filterFilesystemBrowseEntries } from "@t3tools/client-runtime/state/filesystem";
import type { EnvironmentId, FilesystemBrowseResult } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";
import type { ComposerCommandItem } from "./ComposerCommandMenu";

// WS: a service sharing the desktop app's T3 home records the same environment ID, so it
// shares this computer's filesystem whatever address the connection uses.
// The ID is the identity: a same-ID relay or SSH connection is deliberately local too.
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

/** Spaces in an `@` path query are shell-escaped (`Application\ Support`). */
export function escapeLocalPathQuery(path: string): string {
  return path.replaceAll(" ", "\\ ");
}

function unescapeLocalPathQuery(query: string): string {
  return query.replaceAll("\\ ", " ");
}

/** The host path an `@` query names when it is absolute or under the home directory. */
export function composerLocalPathQuery(query: string, isDesktopRenderer: boolean): string | null {
  if (!isDesktopRenderer) return null;
  if (!(query.startsWith("/") || query === "~" || query.startsWith("~/"))) return null;
  return unescapeLocalPathQuery(query);
}

export type ComposerPathSearchMode = "workspace" | "local" | "pending";

/**
 * Which search answers a path `@` query. While the desktop host ID lookup is unsettled, an
 * absolute or `~` query might still turn out local, so it shows neither result set.
 */
export function composerPathSearchMode(input: {
  readonly localPathQuery: string | null;
  readonly isLocalTarget: boolean;
  readonly hostEnvironmentIdSettled: boolean;
}): ComposerPathSearchMode {
  if (input.localPathQuery === null) return "workspace";
  if (input.isLocalTarget) return "local";
  return input.hostEnvironmentIdSettled ? "workspace" : "pending";
}

export function composerLocalPathItems(
  input: {
    readonly result: FilesystemBrowseResult | null;
    readonly environmentId: EnvironmentId;
    readonly cwd: string | null;
    /** The raw trigger query, spaces still escaped. */
    readonly query: string;
  },
  resolve: MessageResolver = m,
): ComposerCommandItem[] {
  const { result, query } = input;
  if (result === null) return [];
  const searchTarget = { environmentId: input.environmentId, cwd: input.cwd, query };
  const directoryQuery = query === "~" ? "~/" : query.slice(0, query.lastIndexOf("/") + 1);
  const path = unescapeLocalPathQuery(query);
  const leaf = query === "~" ? "" : path.slice(path.lastIndexOf("/") + 1);
  const entries = filterFilesystemBrowseEntries(result.entries, leaf).visibleEntries;
  const items: ComposerCommandItem[] = entries.map((entry) => {
    const pathKind = entry.kind ?? "directory";
    return {
      id: `path:${pathKind}:${entry.fullPath}`,
      type: "path",
      path: entry.fullPath,
      pathKind,
      searchTarget,
      local: {
        openQuery:
          pathKind === "directory" ? `${directoryQuery}${escapeLocalPathQuery(entry.name)}/` : null,
      },
      label: entry.name,
      description: result.parentPath,
    };
  });
  if (leaf !== "") return items;
  return [
    {
      id: `path:directory-confirm:${result.parentPath}`,
      type: "path",
      path: result.parentPath,
      pathKind: "directory",
      searchTarget,
      local: { openQuery: null },
      label: resolve(msg("Use this folder")),
      description: result.parentPath,
    },
    ...items,
  ];
}
