import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import {
  activePromptChoices,
  resolveProviderSkillsForCwd,
  toggleActivePrompt,
} from "@t3tools/client-runtime/providerSkills";
import { ChevronDownIcon, PinIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { useQuietThreadShell, useServerConfigs } from "~/state/entities";
import { useEnvironmentProviders } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";
import { useProviderWorkspaceSnapshotRefresh } from "./useProviderWorkspaceSnapshotRefresh";

const NO_PINS: ReadonlyArray<string> = [];

/** Labs: pin the thread provider's skills as standing instructions for its later turns. */
export function ActivePromptsControl(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly gitCwd: string | null;
}) {
  const enabled =
    useServerConfigs().get(props.environmentId)?.settings.activePromptsEnabled === true;
  const shell = useQuietThreadShell({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  const provider = useEnvironmentProviders()
    .get(props.environmentId)
    ?.find((candidate) => candidate.instanceId === shell?.providerInstanceId);
  const { refresh, scanning } = useProviderWorkspaceSnapshotRefresh({
    environmentId: props.environmentId,
    gitCwd: props.gitCwd,
    instanceId: shell?.providerInstanceId,
  });
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const setActivePrompts = useAtomCommand(threadEnvironment.setActivePrompts, "active prompts");
  if (!enabled || shell === null) return null;

  const pinned = shell.source.activePromptSkills ?? NO_PINS;
  const choices = activePromptChoices(
    pinned,
    provider ? resolveProviderSkillsForCwd(provider, props.gitCwd) : [],
  );
  const save = (skillNames: ReadonlyArray<string>) =>
    void setActivePrompts({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, skillNames },
    });

  return (
    <Menu onOpenChange={(open) => (open ? refresh() : undefined)}>
      <MenuTrigger
        render={
          <ThreadDetailsControl
            size="sm"
            variant="ghost"
            aria-label="Active prompts"
            disabled={!canOperate}
          />
        }
      >
        <PinIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
          {pinned.length === 0 ? "Active prompts" : pinned.join(", ")}
        </span>
        <ChevronDownIcon className={THREAD_DETAILS_PANEL_CHEVRON_CLASS} />
      </MenuTrigger>
      <MenuPopup align="end" className="w-(--anchor-width) min-w-64">
        <MenuGroup>
          <MenuGroupLabel>Apply to every turn</MenuGroupLabel>
          {choices.length === 0 ? (
            <MenuItem disabled>
              <MenuItemLabel>
                {scanning ? "Looking for skills…" : "This provider lists no skills here."}
              </MenuItemLabel>
            </MenuItem>
          ) : (
            choices.map((choice) => (
              <MenuCheckboxItem
                key={choice.name}
                checked={choice.pinned}
                onCheckedChange={() => save(toggleActivePrompt(pinned, choice.name))}
              >
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">{choice.name}</span>
                  {!choice.available || choice.description ? (
                    // One line each: providers can list many skills with long descriptions.
                    <span className="truncate text-secondary-label text-xs">
                      {choice.available
                        ? choice.description
                        : "Not found; skipped until it is back"}
                    </span>
                  ) : null}
                </span>
              </MenuCheckboxItem>
            ))
          )}
        </MenuGroup>
        {pinned.length > 0 ? (
          <>
            <MenuSeparator />
            <MenuItem onClick={() => save([])}>
              <MenuItemLabel>Unpin all</MenuItemLabel>
            </MenuItem>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}
