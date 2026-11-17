import { useAtomMount } from "@effect/atom-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import {
  activePromptChoices,
  resolveProviderSkillsForCwd,
  toggleActivePrompt,
} from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { truncate } from "@t3tools/shared/String";
import { Atom } from "effect/reactivity";

import type { AppBarMenu } from "../../components/ui/AppBar.types";
import { useServerConfigs } from "../../state/entities";
import { providerWorkspaceSnapshotRefresh } from "../../state/provider-workspace-snapshot-refresh";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

const IDLE_SCAN = Atom.make(null);
const NO_PINS: ReadonlyArray<string> = [];

/** Labs: pin the thread provider's skills as standing instructions for its later turns. */
export function useThreadActivePromptsMenu(input: {
  readonly thread: EnvironmentThreadShell | undefined;
  readonly cwd: string | null;
}): AppBarMenu | null {
  const { thread, cwd } = input;
  const configs = useServerConfigs();
  const config = thread === undefined ? undefined : configs.get(thread.environmentId);
  const enabled =
    thread !== undefined &&
    config?.environment.capabilities.activePrompts === true &&
    config.settings.activePromptsEnabled === true;
  const instanceId = thread?.providerInstanceId;
  useAtomMount(
    enabled && cwd !== null && instanceId !== undefined
      ? providerWorkspaceSnapshotRefresh({ environmentId: thread.environmentId, instanceId, cwd })
      : IDLE_SCAN,
  );
  const canOperate = useEnvironmentScope(
    thread?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const setActivePrompts = useAtomCommand(threadEnvironment.setActivePrompts, {
    label: "active prompts",
    reportFailure: true,
  });
  if (!enabled) return null;

  const pinned = thread.source.activePromptSkills ?? NO_PINS;
  const provider = config.providers.find((candidate) => candidate.instanceId === instanceId);
  const choices = activePromptChoices(
    pinned,
    provider ? resolveProviderSkillsForCwd(provider, cwd) : [],
  );
  const save = (skillNames: ReadonlyArray<string>) =>
    void setActivePrompts({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, skillNames },
    });

  return {
    title: "Active prompts",
    icon: "pin",
    separateBackground: false,
    ...(pinned.length === 0 ? {} : { status: String(pinned.length) }),
    items: [
      ...(choices.length === 0
        ? [
            {
              id: "active-prompts-none",
              title: "No skills found",
              subtitle: "This provider lists no skills here",
              disabled: true,
              onPress: () => {},
            },
          ]
        : choices.map((choice) => ({
            id: `active-prompt-${choice.name}`,
            title: choice.name,
            ...(choice.available
              ? choice.description
                ? { subtitle: truncate(choice.description.replace(/\s+/g, " "), 60) }
                : {}
              : { subtitle: "Not found; skipped until it is back" }),
            selected: choice.pinned,
            disabled: !canOperate,
            onPress: () => save(toggleActivePrompt(pinned, choice.name)),
          }))),
      ...(pinned.length === 0
        ? []
        : [
            {
              id: "active-prompts-clear",
              title: "Unpin all",
              icon: "pin.slash",
              destructive: true,
              disabled: !canOperate,
              onPress: () => save([]),
            },
          ]),
    ],
  };
}
