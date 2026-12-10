import { getRouteApi, useLocation, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { useRightPanelStore } from "../../rightPanelStore";
import { useQuietThreadShell } from "../../state/entities";
import { SkillsManager } from "../skills/SkillsManager";
import { skillsSearchAnchor } from "../skills/skillsRouteSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsSearchTarget } from "./settingsLayout";

const route = getRouteApi("/_chat/settings/skills");

export function SkillsSettings() {
  const gt = useGT();
  const navigate = useNavigate();
  const search = route.useSearch();
  const threadId = search.thread;
  const hash = useLocation({ select: (location) => location.hash });
  const { scope, environment } = useSettingsScope();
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
  const thread = useQuietThreadShell(
    environmentId && search.thread ? { environmentId, threadId: search.thread } : null,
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
            {search.thread ? (
              <p className="text-sm wrap-anywhere text-muted-foreground">
                {gt("Thread")} · {thread?.title ?? search.thread}
              </p>
            ) : null}
            <SkillsManager
              context={{
                environmentId,
                savedThreadId: search.thread ?? null,
                draftProjectId: search.draftProject ?? singleMember?.id ?? null,
                isScratch: false,
                fileViewer: search.thread ? "thread" : "none",
                requestedTab:
                  search.tab ??
                  (search.connectScope
                    ? "connect"
                    : search.localPackageFilter
                      ? "library"
                      : search.thread
                        ? "thread"
                        : search.draftProject || projectScope
                          ? "project"
                          : "environment"),
                ...(search.driver ? { requestedDriver: search.driver } : {}),
                ...(search.packageTools ? { packageTools: true } : {}),
                ...(search.connectScope ? { connectScope: search.connectScope } : {}),
              }}
              {...(groupProjectIds ? { groupProjectIds } : {})}
              {...(search.instance ? { draftInstanceId: search.instance } : {})}
              {...(search.localPackageFilter
                ? { localPackageFilter: search.localPackageFilter }
                : {})}
              onOpenFile={
                threadId
                  ? (file) => {
                      if (file.kind !== "thread") return;
                      const ref = { environmentId: file.environmentId, threadId: file.threadId };
                      useRightPanelStore.getState().openFile(ref, file.path);
                      void navigate({ to: "/$environmentId/$threadId", params: ref });
                    }
                  : undefined
              }
            />
          </div>
        )}
      </SettingsSearchTarget>
    </SettingsPageContainer>
  );
}
