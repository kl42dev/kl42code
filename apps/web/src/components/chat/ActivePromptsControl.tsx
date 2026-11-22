import { type EnvironmentId, type ProjectId, type ThreadId } from "@t3tools/contracts";
import {
  activePromptCatalogChoices,
  localActivePromptCatalog,
  resolveEffectiveActivePrompts,
} from "@t3tools/client-runtime/providerSkills";
import { useGT } from "gt-react";
import { AlertTriangleIcon, ChevronRightIcon, PinIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { useQuietThreadShell, useServerConfigs } from "~/state/entities";
import { useEnvironmentProviders } from "~/state/environments";
import { Badge } from "../ui/badge";
import { ActivePromptsManagerDialog } from "./ActivePromptsManagerDialog";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";

/** Labs: manage and inspect the thread's active prompts (standing instructions). */
export function ActivePromptsControl(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId?: ProjectId | null | undefined;
  readonly projectName?: string | undefined;
  readonly gitCwd: string | null;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const serverConfig = useServerConfigs().get(props.environmentId);
  const enabled = serverConfig?.settings.activePromptsEnabled === true;
  const shell = useQuietThreadShell({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  const providers = useEnvironmentProviders().get(props.environmentId) ?? [];

  if (!enabled || shell === null) return null;

  const projectId = props.projectId ?? shell.projectId;
  const effectiveState = resolveEffectiveActivePrompts({
    threadPins: shell.source.activePromptSkills,
    serverSettings: serverConfig?.settings,
    projectId,
  });
  // Only lists this client holds: a pin counts as missing once none could still list it.
  const listing =
    serverConfig?.environment.capabilities.activePromptsCatalog === true
      ? providers
      : providers.filter((candidate) => candidate.instanceId === shell.providerInstanceId);
  const choices = activePromptCatalogChoices({
    pinned: effectiveState.effective,
    catalog: localActivePromptCatalog(listing, props.gitCwd),
    instanceId: shell.providerInstanceId,
  });
  const activeCount = effectiveState.effective.length;
  const missingCount = choices.filter((choice) => choice.pinned && !choice.available).length;

  return (
    <>
      <ThreadDetailsControl
        size="sm"
        variant="ghost"
        aria-label={gt("Active prompts")}
        onClick={() => setOpen(true)}
      >
        <PinIcon
          className={cn(
            THREAD_DETAILS_PANEL_ICON_CLASS,
            activeCount > 0 && "text-success-foreground",
          )}
        />
        <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
          {activeCount === 0 ? gt("Active prompts") : effectiveState.effective.join(", ")}
        </span>
        {missingCount > 0 ? (
          <Badge size="sm" variant="warning" className="shrink-0">
            <AlertTriangleIcon className="size-2.5" />
            {missingCount}
          </Badge>
        ) : null}
        <Badge size="sm" variant={activeCount > 0 ? "success" : "secondary"} className="shrink-0">
          {activeCount > 0 ? gt("{count} on", { count: activeCount }) : gt("Off")}
        </Badge>
        <ChevronRightIcon className={THREAD_DETAILS_PANEL_CHEVRON_CLASS} />
      </ThreadDetailsControl>

      <ActivePromptsManagerDialog
        open={open}
        onOpenChange={setOpen}
        environmentId={props.environmentId}
        threadId={props.threadId}
        projectId={projectId}
        projectName={props.projectName}
        gitCwd={props.gitCwd}
        instanceId={shell.providerInstanceId}
      />
    </>
  );
}
