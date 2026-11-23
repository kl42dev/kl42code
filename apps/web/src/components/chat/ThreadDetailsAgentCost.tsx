import {
  formatAgentPanelCosts,
  type AgentPanelConfig,
} from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useLocale, useMessages } from "gt-react";
import { Coins } from "lucide-react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useWebAgentPanelThreadCosts } from "./agentPanel.logic";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

export function ThreadDetailsAgentCost(props: {
  readonly threadRef: ScopedThreadRef;
  readonly config: Pick<AgentPanelConfig, "environment"> | null;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const resolve = useMessages();
  const costs = useWebAgentPanelThreadCosts(props.threadRef, props.config);
  const { value, coverageNote } = formatAgentPanelCosts(costs, locale, resolve);
  return (
    <Tooltip>
      <TooltipTrigger
        render={<ThreadDetailsControl size="xs" variant="ghost" onClick={props.onOpen} />}
      >
        <Coins className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <span className="shrink-0">{gt("Recorded cost")}</span>
        <span className="min-w-0 truncate text-muted-foreground">
          {value.replaceAll("\n", " · ")}
        </span>
      </TooltipTrigger>
      <TooltipPopup side="left">
        <span className="whitespace-pre-line">
          {coverageNote === null ? value : `${value}\n${coverageNote}`}
        </span>
      </TooltipPopup>
    </Tooltip>
  );
}
