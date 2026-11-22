import type { ScopedProjectRef } from "@t3tools/contracts";
import { fileDisplayName } from "@t3tools/shared/path";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { Settings2Icon } from "lucide-react";

import { cn } from "../../lib/utils";
import { ProjectFavicon } from "../ProjectFavicon";
import { projectSettingsSearchFor } from "../settings/settingsScope";
import { useSettingsProjectGroups } from "../settings/useSettingsProjectGroups";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";

/** The thread's own project, opening Project settings on exactly its checkout. */
export function ThreadDetailsProjectRow({ projectRef }: { projectRef: ScopedProjectRef }) {
  const gt = useGT();
  const groups = useSettingsProjectGroups();
  const search = projectSettingsSearchFor(groups, projectRef);
  const group = search ? groups.find((candidate) => candidate.projectKey === search.project) : null;
  const member = group?.memberProjects.find(
    (candidate) => candidate.physicalProjectKey === search?.checkout,
  );
  if (!search || !group || !member) return null;
  const sharesEnvironment = group.memberProjects.some(
    (candidate) => candidate !== member && candidate.environmentId === member.environmentId,
  );
  // Grouped checkouts read alike, so name the one this thread runs in.
  const checkout =
    group.memberProjects.length > 1
      ? [member.environmentLabel, sharesEnvironment ? fileDisplayName(member.workspaceRoot) : null]
          .filter(Boolean)
          .join(" · ")
      : "";
  const label = gt("Project settings for {project}", {
    project: checkout ? `${group.displayName} (${checkout})` : group.displayName,
  });
  return (
    <ThreadDetailsControl
      part="row"
      render={<Link to="/settings/projects" search={search} />}
      aria-label={label}
      title={label}
    >
      <ProjectFavicon project={group} className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <span className={cn("min-w-0 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
        {group.displayName}
      </span>
      {checkout ? (
        <span
          className={cn(
            "min-w-0 truncate font-normal text-muted-foreground",
            THREAD_DETAILS_PANEL_LABEL_CLASS,
          )}
        >
          {checkout}
        </span>
      ) : null}
      <Settings2Icon className={cn("ms-auto", THREAD_DETAILS_PANEL_ICON_CLASS)} aria-hidden />
    </ThreadDetailsControl>
  );
}
