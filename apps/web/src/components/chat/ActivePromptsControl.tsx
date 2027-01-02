import { useAtomValue } from "@effect/atom-react";
import { checkoutPromptsAtom } from "@t3tools/client-runtime/state/libraryCheckout";
import { activePromptSkillKey } from "@t3tools/contracts";
import { library } from "../../state/library";
import { activePromptManagerChoices } from "@t3tools/client-runtime/providerSkills";
import { resolveSkillsPins } from "@t3tools/client-runtime/skillsManager";
import type { ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { AlertTriangleIcon, ChevronRightIcon, PinIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { useQuietThreadShell, useServerConfigs } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { Badge } from "../ui/badge";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";

export function ActivePromptsControl({
  onOpen,
  threadRef,
  projectId,
  cwd = null,
}: {
  readonly onOpen: () => void;
  readonly threadRef?: ScopedThreadRef;
  readonly projectId?: ProjectId | null;
  readonly cwd?: string | null;
}) {
  const gt = useGT();
  const thread = useQuietThreadShell(threadRef ?? null);
  const configs = useServerConfigs();
  const providersByEnvironment = useEnvironmentProviders();
  const config = threadRef && configs.get(threadRef.environmentId);
  const providers = (threadRef && providersByEnvironment.get(threadRef.environmentId)) ?? [];
  const provider = providers.find((entry) => entry.instanceId === thread?.providerInstanceId);
  const checkout = useAtomValue(
    checkoutPromptsAtom(
      library.inspectCheckout,
      config,
      threadRef?.environmentId,
      projectId === undefined ? thread?.projectId : projectId,
      thread?.id,
      thread?.worktreePath,
    ),
  );
  const resolved =
    thread && config?.settings
      ? resolveSkillsPins(
          config.settings,
          projectId === undefined ? thread.projectId : projectId,
          provider?.driver,
          thread.source.activePromptSkills,
          checkout,
        )
      : undefined;
  const pins = resolved?.effective ?? [];
  const missing =
    thread && provider && pins.length > 0
      ? activePromptManagerChoices({
          catalogCapability: config?.environment.capabilities.activePromptsCatalog === true,
          catalog: null,
          pinned: pins.filter(
            (name) =>
              !checkout ||
              ![...checkout.skills, ...checkout.instructions].some(
                (item) => activePromptSkillKey(item) === activePromptSkillKey(name),
              ),
          ),
          providers,
          provider,
          cwd,
          instanceId: thread.providerInstanceId,
        }).filter((choice) => choice.pinned && choice.delivery === "missing").length
      : 0;
  const countLabel =
    thread && config?.settings
      ? pins.length > 0
        ? gt("{count} on", { count: pins.length })
        : resolved?.unavailable
          ? undefined
          : gt("Off")
      : undefined;
  const unavailableLabel =
    thread && config?.settings && resolved?.unavailable ? gt("Unavailable") : undefined;
  const missingLabel = missing > 0 ? gt("{count} missing", { count: missing }) : undefined;
  // A captain gets none of them itself; they go to its threads.
  const captainHint = thread?.captain ? gt("For the threads it starts") : undefined;
  const descriptionParts = [captainHint, countLabel, unavailableLabel, missingLabel].filter(
    (part): part is string => part !== undefined,
  );
  return (
    <ThreadDetailsControl
      size="sm"
      variant="ghost"
      onClick={onOpen}
      multiline={captainHint !== undefined}
      aria-label={gt("Skills")}
      aria-description={descriptionParts.length > 0 ? descriptionParts.join(" · ") : undefined}
    >
      <PinIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
        {gt("Skills")}
        {captainHint === undefined ? null : (
          <span className="block truncate text-2xs font-normal text-muted-foreground">
            {captainHint}
          </span>
        )}
      </span>
      {missingLabel ? (
        <Badge size="sm" variant="warning" aria-label={missingLabel}>
          <AlertTriangleIcon />
          {missing}
        </Badge>
      ) : null}
      {unavailableLabel ? (
        <Badge size="sm" variant="warning">
          {unavailableLabel}
        </Badge>
      ) : null}
      {countLabel ? (
        <Badge size="sm" variant={pins.length > 0 ? "success" : "secondary"}>
          {countLabel}
        </Badge>
      ) : null}
      <ChevronRightIcon className={THREAD_DETAILS_PANEL_CHEVRON_CLASS} />
    </ThreadDetailsControl>
  );
}
