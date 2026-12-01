import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { SkillsLaunchContext } from "@t3tools/client-runtime/skillsManager";
import { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";

import { useEnvironments } from "../../state/environments";
import { useSettingsEnvironmentMenu } from "../settings/components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { useSettingsEnvironmentFilter } from "../settings/settings-environment-filter";
import { openSettings } from "../settings/settings-navigation";
import { SkillsManagerView } from "./SkillsManagerView";
import { isAnySkillsDraftDirty } from "./skillsDrafts";
import { confirmSkillsDiscard } from "./skillsLeaveGuard";
import { useSkillsManager, type SkillsRouteParams } from "./useSkillsManager";

const FALLBACK_ENVIRONMENT_ID = EnvironmentId.make("none");

function sameSelectedIds(
  a: ReadonlySet<EnvironmentId> | null,
  b: ReadonlySet<EnvironmentId> | null,
): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

/** Settings page route (`Settings → Skills` and deep-linked `Settings → Library`). */
export function SettingsSkillsRouteScreen(props: StaticScreenProps<SkillsRouteParams | undefined>) {
  const gt = useGT();
  const navigation = useNavigation();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { environments } = useEnvironments();
  const {
    availableTargets,
    selectedTargets,
    selectedIds,
    selectedProjectKey,
    selectedProjectMembers,
  } = useSettingsEnvironmentFilter();
  const params = props.route.params;

  const fallbackEnvironmentId =
    params?.environmentId ??
    selectedTargets[0]?.environmentId ??
    availableTargets[0]?.environmentId ??
    environments[0]?.environmentId ??
    FALLBACK_ENVIRONMENT_ID;

  // Latch the opened target so a disconnect never silently moves the session to another machine.
  const [environmentId, setEnvironmentId] = useState<EnvironmentId>(fallbackEnvironmentId);
  const lastExplicitRef = useRef<{
    readonly paramEnvId: EnvironmentId | undefined;
    readonly selectedIds: ReadonlySet<EnvironmentId> | null;
  }>({ paramEnvId: params?.environmentId, selectedIds });

  const envProjectMembers =
    selectedProjectKey !== null
      ? selectedProjectMembers.filter((member) => member.environmentId === environmentId)
      : [];

  const draftProjectId =
    params?.draftProjectId !== undefined
      ? params.draftProjectId
      : envProjectMembers.length === 1
        ? envProjectMembers[0]!.id
        : null;

  const groupProjectIds =
    params?.groupProjectIds !== undefined
      ? params.groupProjectIds
      : draftProjectId === null && envProjectMembers.length > 1
        ? envProjectMembers.map((member) => member.id)
        : undefined;

  const requestedTab =
    params?.requestedTab ??
    (draftProjectId !== null || (groupProjectIds && groupProjectIds.length > 1)
      ? "project"
      : "environment");

  const context: SkillsLaunchContext = {
    environmentId,
    savedThreadId: params?.savedThreadId ?? null,
    draftProjectId,
    isScratch: params?.isScratch === true,
    requestedTab,
    ...(params?.requestedDriver !== undefined ? { requestedDriver: params.requestedDriver } : {}),
    ...(params?.packageTools !== undefined ? { packageTools: params.packageTools } : {}),
  };

  const { adapter, drafts, snapshot, guardBack } = useSkillsManager({
    context,
    draftInstanceId: params?.draftInstanceId,
    groupProjectIds,
    localPackageFilter: params?.localPackageFilter,
    teamScope: params?.teamScope,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies only explicit user/route target changes, through the shared discard guard when dirty
  useEffect(() => {
    const prev = lastExplicitRef.current;
    const paramChanged = params?.environmentId !== prev.paramEnvId;
    const filterChanged = !sameSelectedIds(selectedIds, prev.selectedIds);
    lastExplicitRef.current = { paramEnvId: params?.environmentId, selectedIds };

    let nextTarget: EnvironmentId | null = null;
    if (paramChanged && params?.environmentId) {
      nextTarget = params.environmentId;
    } else if (filterChanged && selectedIds !== null && !selectedIds.has(environmentId)) {
      nextTarget = selectedTargets[0]?.environmentId ?? [...selectedIds][0] ?? null;
    } else if (
      environmentId === FALLBACK_ENVIRONMENT_ID &&
      fallbackEnvironmentId !== FALLBACK_ENVIRONMENT_ID
    ) {
      nextTarget = fallbackEnvironmentId;
    }

    if (!nextTarget || nextTarget === environmentId) return;
    const latestDrafts = drafts.getSnapshot();
    if (!isAnySkillsDraftDirty(latestDrafts, snapshot.localPackageFilter)) {
      setEnvironmentId(nextTarget);
      return;
    }
    const targetToApply = nextTarget;
    confirmSkillsDiscard(drafts, {
      title: gt("Discard unsaved changes?"),
      message: gt("Your unsaved input will be lost."),
      keepLabel: gt("Keep editing"),
      discardLabel: gt("Discard"),
      onDiscard: () => {
        drafts.discardAll();
        setEnvironmentId(targetToApply);
      },
    });
  }, [
    drafts,
    environmentId,
    fallbackEnvironmentId,
    gt,
    params?.environmentId,
    selectedIds,
    selectedTargets,
    snapshot.localPackageFilter,
  ]);

  return (
    <SettingsScreen title={gt("Skills")} menus={[environmentMenu]} guardBack={guardBack}>
      <SkillsManagerView
        adapter={adapter}
        drafts={drafts}
        onOpenLabs={() => openSettings(navigation, "SettingsLabs")}
      />
    </SettingsScreen>
  );
}
