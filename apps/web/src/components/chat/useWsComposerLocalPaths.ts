import { type EnvironmentId, FILESYSTEM_BROWSE_WITH_FILES_LIMIT } from "@t3tools/contracts";

import { filesystemEnvironment, useFilesystemReadAccess } from "~/state/filesystem";
import { useDebouncedValue } from "~/state/queries";
import { useEnvironmentQuery } from "~/state/query";
import { composerLocalPathItems, composerLocalPathQuery } from "./wsLocalPaths";

const LOCAL_PATH_BROWSE_DEBOUNCE_MS = 120;

/** WS: `@` suggestions for an absolute or `~/` path on this computer's server. */
export function useWsComposerLocalPaths(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
  /** The raw `@` query, spaces still escaped; null when not browsing host paths. */
  readonly query: string | null;
}) {
  const debouncedQuery = useDebouncedValue(input.query, LOCAL_PATH_BROWSE_DEBOUNCE_MS);
  const settled = debouncedQuery !== null && debouncedQuery === input.query;
  const partialPath = settled ? composerLocalPathQuery(debouncedQuery, true) : null;
  const access = useFilesystemReadAccess(input.query === null ? null : input.environmentId);
  const browse = useEnvironmentQuery(
    access.canReadFiles && partialPath !== null
      ? filesystemEnvironment.browse({
          environmentId: input.environmentId,
          input: { partialPath, includeFiles: true },
        })
      : null,
  );
  if (input.query === null) return { items: [], isPending: false, footer: null };
  const result = settled ? (browse.data ?? null) : null;
  return {
    items: composerLocalPathItems({
      result,
      environmentId: input.environmentId,
      cwd: input.cwd,
      query: input.query,
    }),
    isPending: access.isPending || !settled || browse.isPending,
    footer:
      result?.truncated === true
        ? `Showing the first ${FILESYSTEM_BROWSE_WITH_FILES_LIMIT}. Keep typing to narrow.`
        : null,
  };
}
