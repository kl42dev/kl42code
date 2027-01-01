import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type RuntimeMode,
} from "@t3tools/contracts";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { updateComposerDraftSettings } from "../../state/use-composer-drafts";
import type { useThreadSelection } from "../../state/use-thread-selection";

type SelectedThread = NonNullable<ReturnType<typeof useThreadSelection>["selectedThread"]>;
type ApplyRuntimeMode = "interrupt" | "when-idle" | "cancel";

/**
 * A running thread's permission change waits for, or stops, its current work. Threads from a
 * server without `runtimeModeChange` keep the plain draft setting.
 */
export function useRuntimeModeChange(environmentId: EnvironmentId) {
  const gt = useGT();
  const setRuntimeMode = useAtomCommand(threadEnvironment.setRuntimeMode);
  const canChange = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  return (input: {
    readonly thread: SelectedThread;
    readonly threadKey: string;
    readonly editingQueuedRun: boolean;
    readonly draftRuntimeMode: RuntimeMode | undefined;
  }) => {
    const { thread, threadKey } = input;
    const change = thread.runtimeModeChange;
    const tracksServer = change !== undefined;
    const request = async (runtimeMode: RuntimeMode, apply: ApplyRuntimeMode) => {
      if (!canChange || thread.runtimeModeChange?.status === "applying") return;
      const result = await setRuntimeMode({
        environmentId: thread.environmentId,
        input: { threadId: thread.id, runtimeMode, apply },
      });
      if (result._tag === "Success")
        updateComposerDraftSettings(threadKey, { runtimeMode: undefined });
    };
    const onUpdateRuntimeMode = (mode: RuntimeMode) => {
      if (!canChange || change?.status === "applying") return;
      if (!tracksServer) {
        updateComposerDraftSettings(threadKey, { runtimeMode: mode });
        return;
      }
      if (mode === thread.runtimeMode && !change) return;
      // Stopping the work would start the queued message before its edit is saved.
      if (
        input.editingQueuedRun ||
        (!threadRuntimeIsActive(thread.runtime) && thread.pendingBackgroundTasks.length === 0)
      ) {
        void request(mode, "when-idle");
        return;
      }
      Dialog.alert(
        gt("Change permissions?"),
        gt(
          "Stop current work and apply the new permissions now, or wait until it finishes. Current permissions remain active until confirmed.",
        ),
        [
          { text: gt("Cancel"), style: "cancel" },
          {
            text: gt("Stop and change now"),
            style: "destructive",
            onPress: () => void request(mode, "interrupt"),
          },
          { text: gt("Wait until finished"), onPress: () => void request(mode, "when-idle") },
        ],
      );
    };
    return {
      runtimeMode: tracksServer
        ? thread.runtimeMode
        : (input.draftRuntimeMode ?? thread.runtimeMode),
      onUpdateRuntimeMode,
      frame: (children: ReactNode) => (
        <View className="flex-1">
          {change && (
            <View className="gap-2 px-4 py-2">
              <Text accessibilityLiveRegion="polite">
                {change.status === "waiting"
                  ? gt("Permission change is waiting for current work to finish.")
                  : change.status === "applying"
                    ? gt("Applying permission change…")
                    : change.status === "failed"
                      ? gt("Permission change failed: {reason}", {
                          reason: change.error ?? gt("Try again."),
                        })
                      : gt("Permission change applied.")}
              </Text>
              {(change.status === "waiting" || change.status === "failed") && (
                <Pressable
                  accessibilityRole="button"
                  disabled={!canChange}
                  onPress={() => void request(change.requestedMode, "cancel")}
                >
                  <Text>{gt("Cancel change")}</Text>
                </Pressable>
              )}
            </View>
          )}
          {children}
        </View>
      ),
    };
  };
}
