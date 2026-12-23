import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { AuthOrchestrationOperateScope, EnvironmentId } from "@t3tools/contracts";
import { reportAtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { threadRuntimeHasInterruptibleRun } from "@t3tools/client-runtime/state/thread-execution";
import { useGT } from "gt-react-native";
import { Atom } from "effect/reactivity";
import { useState } from "react";
import { View } from "react-native";

import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useEnvironments } from "../../state/environments";
import { useMobileComposerStopBinding } from "../../state/remoteComposerStop";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { openSettings } from "../settings/settings-navigation";
import { SkillsManagerView } from "../skills/SkillsManagerView";
import { useSkillsDirtyTargetLatch, type SkillsLatchedLaunch } from "../skills/skillsDetailTypes";
import { useSkillsManager, type SkillsRouteParams } from "../skills/useSkillsManager";

import { ThreadComposerStopFeedback } from "./ThreadComposerStopFeedback";

const NO_THREAD = Atom.make(null);
const FALLBACK_ENVIRONMENT_ID = EnvironmentId.make("none");

/** Native sheet/card route on the root stack for Skills, opened from threads, drafts, Settings, or Command Palette. */
export function SkillsRouteScreen(props: StaticScreenProps<SkillsRouteParams | undefined>) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environments } = useEnvironments();
  const params = props.route.params;
  const liveEnvironmentId =
    params?.environmentId ?? environments[0]?.environmentId ?? FALLBACK_ENVIRONMENT_ID;

  const connectScope =
    params?.packageTools && params?.requestedTab === "connect" && params?.teamScope !== undefined
      ? params.teamScope
      : undefined;

  const liveLaunch: SkillsLatchedLaunch = {
    context: {
      environmentId: liveEnvironmentId,
      savedThreadId: params?.savedThreadId ?? null,
      draftProjectId: params?.draftProjectId ?? null,
      isScratch: params?.isScratch === true,
      ...(params?.fileViewer !== undefined ? { fileViewer: params.fileViewer } : {}),
      ...(params?.requestedTab !== undefined ? { requestedTab: params.requestedTab } : {}),
      ...(params?.requestedDriver !== undefined ? { requestedDriver: params.requestedDriver } : {}),
      ...(params?.packageTools !== undefined ? { packageTools: params.packageTools } : {}),
      ...(connectScope !== undefined ? { connectScope } : {}),
    },
    groupProjectIds: params?.groupProjectIds,
  };

  const { activeLaunch, onDraftTargetChange } = useSkillsDirtyTargetLatch(liveLaunch);

  const { adapter, cancelPendingPackageFilter } = useSkillsManager({
    context: activeLaunch.context,
    draftInstanceId: params?.draftInstanceId,
    groupProjectIds: activeLaunch.groupProjectIds,
    localPackageFilter: params?.localPackageFilter,
    teamScope: params?.teamScope,
  });

  const { environmentId, savedThreadId } = activeLaunch.context;
  const thread = savedThreadId === null ? null : { environmentId, threadId: savedThreadId };
  const stop = useMobileComposerStopBinding(thread, "direct");
  const runtime = useAtomValue(
    thread ? environmentThreadShells.threadShellAtom(thread) : NO_THREAD,
  )?.runtime;
  const runId = threadRuntimeHasInterruptibleRun(runtime) ? (runtime?.activeRunId ?? null) : null;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const interrupt = useAtomCommand(threadEnvironment.interruptTurn, "thread interrupt");
  const [pending, setPending] = useState<string | null>(null);
  const stopKey = JSON.stringify([environmentId, savedThreadId, runId]);
  const legacyPending = pending === stopKey;
  const stopVisible = stop.snapshot.handlesPress || (canOperate && runId !== null);
  const handleStop = async () => {
    if (stop.snapshot.handlesPress) {
      const outcome = await stop.press();
      if (outcome.kind === "legacy" && outcome.result._tag === "Failure") {
        reportAtomCommandResult(outcome.result, { label: "thread interrupt" });
      }
      return;
    }
    if (
      !thread ||
      runId === null ||
      legacyPending ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    )
      return;
    stop.dismiss();
    setPending(stopKey);
    const result = await interrupt({ environmentId, input: { threadId: thread.threadId, runId } });
    if (result._tag === "Failure") setPending((current) => (current === stopKey ? null : current));
  };

  const stopDisabled = stop.snapshot.handlesPress
    ? !stop.snapshot.action.enabled || stop.snapshot.phase === "pending"
    : legacyPending;
  const stopAction = {
    icon: "stop.fill" as const,
    accessibilityLabel: gt("Stop"),
    disabled: stopDisabled,
    onPress: () => void handleStop(),
  };

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={gt("Skills")}
        onClose={() => navigation.goBack()}
        actions={stopVisible ? [stopAction] : []}
      />
      <ScreenContent>
        {thread ? (
          <ThreadComposerStopFeedback
            viaEnvironmentId={environmentId}
            snapshot={stop.snapshot}
            announcementTracker={stop.announcementTracker}
            onDismiss={stop.dismiss}
          />
        ) : null}
        <SkillsManagerView
          adapter={adapter}
          activeLaunch={activeLaunch}
          onOpenLabs={() => openSettings(navigation, "SettingsLabs")}
          onDraftTargetChange={onDraftTargetChange}
          onPackageFilterTouch={cancelPendingPackageFilter}
        />
      </ScreenContent>
    </View>
  );
}
