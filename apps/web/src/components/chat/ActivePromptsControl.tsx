import { useGT } from "gt-react";
import { ChevronRightIcon, PinIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";

export function ActivePromptsControl({ onOpen }: { readonly onOpen: () => void }) {
  const gt = useGT();
  return (
    <ThreadDetailsControl size="sm" variant="ghost" onClick={onOpen}>
      <PinIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
        {gt("Skills")}
      </span>
      <ChevronRightIcon className={THREAD_DETAILS_PANEL_CHEVRON_CLASS} />
    </ThreadDetailsControl>
  );
}
