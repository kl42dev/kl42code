import { resolveEffectiveActivePrompts } from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";

import type { AppBarAction } from "../../components/ui/AppBar.types";
import { useServerConfigs } from "../../state/entities";
import { ThreadActivePromptsSheet } from "./ThreadActivePromptsSheet";

/** Labs: manage and inspect a thread's active prompts from the thread header. */
export function useThreadActivePromptsControl(input: {
  readonly thread: EnvironmentThreadShell | undefined;
  readonly cwd: string | null;
}): {
  readonly action: AppBarAction | null;
  readonly sheet: ReactNode;
} {
  const { thread, cwd } = input;
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const configs = useServerConfigs();
  const config = thread === undefined ? undefined : configs.get(thread.environmentId);
  const enabled =
    thread !== undefined &&
    config?.environment.capabilities.activePrompts === true &&
    config.settings.activePromptsEnabled === true;

  if (!enabled) return { action: null, sheet: null };

  const effectiveState = resolveEffectiveActivePrompts({
    threadPins: thread.source.activePromptSkills,
    serverSettings: config.settings,
    projectId: thread.projectId,
  });
  const activeCount = effectiveState.effective.length;

  return {
    action: {
      accessibilityLabel:
        activeCount > 0
          ? gt("Active prompts ({count} on)", { count: activeCount })
          : gt("Active prompts (off)"),
      icon: "pin",
      selected: activeCount > 0,
      separateBackground: false,
      onPress: () => setOpen(true),
    },
    sheet: open ? (
      <ThreadActivePromptsSheet
        environmentId={thread.environmentId}
        threadId={thread.id}
        threadPins={thread.source.activePromptSkills}
        projectId={thread.projectId}
        cwd={cwd}
        instanceId={thread.providerInstanceId}
        onClose={() => setOpen(false)}
      />
    ) : null,
  };
}
