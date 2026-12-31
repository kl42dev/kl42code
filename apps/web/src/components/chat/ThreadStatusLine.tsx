import type { ReactNode } from "react";

import { InlineButton } from "../ui/button";

export function ThreadStatusLine(props: {
  readonly icon: ReactNode;
  readonly label: string;
  /** Null when the user can only see the state, not change it. */
  readonly actionLabel: string | null;
  readonly actionDisabled?: boolean;
  readonly onAction: () => void;
  // Set for clock-dependent labels to trigger updates.
  readonly clockMinute?: string;
}) {
  return (
    <div
      data-chat-thread-status-line="true"
      className="mx-auto flex w-full min-w-0 max-w-(--chat-content-max-width) items-center gap-1.5 px-1 pb-2 text-muted-foreground text-xs [&_svg]:size-3.5 [&_svg]:shrink-0"
    >
      {props.icon}
      <span className="min-w-0 truncate">{props.label}</span>
      {props.actionLabel === null ? null : (
        <>
          <span aria-hidden="true">·</span>
          <InlineButton disabled={props.actionDisabled} onClick={props.onAction}>
            {props.actionLabel}
          </InlineButton>
        </>
      )}
    </div>
  );
}
