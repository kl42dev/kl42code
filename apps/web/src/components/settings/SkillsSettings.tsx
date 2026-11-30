import { getRouteApi, useLocation } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { useProject, useQuietThreadShell } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { SkillsManager } from "../skills/SkillsManager";
import { skillsSearchAnchor } from "../skills/skillsRouteSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsSearchTarget } from "./settingsLayout";

const route = getRouteApi("/_chat/settings/skills");

export function SkillsSettings() {
  const gt = useGT();
  const search = route.useSearch();
  const hash = useLocation({ select: (location) => location.hash });
  const { scope, environment } = useSettingsScope();
  const { environments } = useEnvironments();
  const environmentId =
    (scope.kind === "environment" || scope.kind === "checkout" || scope.kind === "project"
      ? scope.environmentId
      : null) ??
    environment?.environmentId ??
    scope.environmentIds[0] ??
    null;
  const anchor = skillsSearchAnchor(hash) ? hash.replace(/^#/, "") : undefined;
  const projectScope = scope.kind === "checkout" || scope.kind === "project";
  const singleMember =
    scope.kind === "checkout"
      ? scope.checkout
      : scope.kind === "project" && scope.members.length === 1
        ? scope.members[0]
        : undefined;
  const groupProjectIds =
    scope.kind === "project" && !singleMember && !search.thread && !search.draftProject
      ? scope.members.map((member) => member.id)
      : undefined;
  const label =
    environments.find((entry) => entry.environmentId === environmentId)?.label ?? environmentId;
  const thread = useQuietThreadShell(
    environmentId && search.thread ? { environmentId, threadId: search.thread } : null,
  );
  const draftProject = useProject(
    environmentId && !search.thread && search.draftProject
      ? { environmentId, projectId: search.draftProject }
      : null,
  );
  return (
    <SettingsPageContainer
      width="expanded"
      showScopeSentence={!search.thread && !search.draftProject}
    >
      <SettingsSearchTarget id={anchor}>
        {environmentId === null ? (
          <p className="text-sm text-muted-foreground">
            {gt("Choose an environment to browse skills.")}
          </p>
        ) : (
          <div className="min-w-0 space-y-3">
            <p className="text-sm wrap-anywhere text-muted-foreground">
              {search.thread ? (
                <>
                  {gt("Thread")} · {thread?.title ?? search.thread} ·{" "}
                </>
              ) : search.draftProject ? (
                <>
                  {gt("Project")} · {draftProject?.title ?? search.draftProject} ·{" "}
                </>
              ) : null}
              {gt("Environment")} · {label}
            </p>
            <SkillsManager
              context={{
                environmentId,
                savedThreadId: search.thread ?? null,
                draftProjectId: search.draftProject ?? singleMember?.id ?? null,
                isScratch: false,
                requestedTab:
                  search.tab ??
                  (search.thread
                    ? "thread"
                    : search.draftProject || projectScope
                      ? "project"
                      : "environment"),
                ...(search.driver ? { requestedDriver: search.driver } : {}),
                ...(search.packageTools ? { packageTools: true } : {}),
              }}
              {...(groupProjectIds ? { groupProjectIds } : {})}
              {...(search.instance ? { draftInstanceId: search.instance } : {})}
            />
          </div>
        )}
      </SettingsSearchTarget>
    </SettingsPageContainer>
  );
}
