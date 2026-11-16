import type { EnvironmentId } from "@t3tools/contracts";

import { filesystemEnvironment, useFilesystemReadAccess } from "~/state/filesystem";
import { useDebouncedValue } from "~/state/queries";
import { useEnvironmentQuery } from "~/state/query";
import { composerLocalPathItems } from "./wsLocalPaths";

const LOCAL_PATH_BROWSE_DEBOUNCE_MS = 120;

/** WS: `@` suggestions for an absolute or `~/` path on this computer's server. */
export function useWsComposerLocalPaths(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
  readonly partialPath: string | null;
}) {
  const debouncedPath = useDebouncedValue(input.partialPath, LOCAL_PATH_BROWSE_DEBOUNCE_MS);
  const access = useFilesystemReadAccess(input.partialPath === null ? null : input.environmentId);
  const browse = useEnvironmentQuery(
    access.canReadFiles && debouncedPath !== null && debouncedPath === input.partialPath
      ? filesystemEnvironment.browse({
          environmentId: input.environmentId,
          input: { partialPath: debouncedPath, includeFiles: true },
        })
      : null,
  );
  if (input.partialPath === null) return { items: [], isPending: false };
  return {
    items: composerLocalPathItems({
      result: debouncedPath === input.partialPath ? browse.data : null,
      environmentId: input.environmentId,
      cwd: input.cwd,
      query: input.partialPath,
    }),
    isPending: access.isPending || debouncedPath !== input.partialPath || browse.isPending,
  };
}
