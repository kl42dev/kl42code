import { useAtomValue } from "@effect/atom-react";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import type {
  ThreadRosterLink,
  ThreadRosterOrigin,
  ThreadRosterTarget,
} from "@t3tools/client-runtime/state/thread-roster";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  CornerLeftUpIcon,
  EyeIcon,
  EyeOffIcon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  StickyNoteIcon,
  UnlinkIcon,
  type LucideIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { useEnvironment } from "../../state/environments";
import { useLinkedThreadOpener } from "../../state/linkedThreadView";
import type { ThreadRosterEdit } from "../../state/threadRoster";
import { environmentThreadDetails } from "../../state/threads";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";
import { ThreadRelationshipIcon, threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";

export interface RosterRowContext {
  /** The thread whose roster this is; its panel shows what opens beside it. */
  readonly parentRef: ScopedThreadRef;
  /** Names of the environments `parentRef`'s environment links to. */
  readonly environmentNames: ReadonlyMap<EnvironmentId, string>;
  readonly anyInstanceBadge: boolean;
  readonly onOpenLocal: (threadId: ThreadId, intent: SideThreadOpenIntent) => void;
}

/** A thread here opens where the click asks; one elsewhere opens there or read-only from here. */
function useRosterTarget(
  context: RosterRowContext,
  target: ThreadRosterTarget,
  title: string,
): {
  readonly label: string | null;
  readonly linkedRead: boolean;
  readonly openProps: ReturnType<ReturnType<typeof useSideThreadTrigger>>;
} {
  const gt = useGT();
  const trigger = useSideThreadTrigger();
  const environment = useEnvironment(target.isLocal ? null : target.environmentId);
  const label = target.isLocal
    ? null
    : (environment?.label ??
      context.environmentNames.get(target.environmentId) ??
      gt("a linked environment"));
  const opener = useLinkedThreadOpener(
    context.parentRef,
    label === null
      ? undefined
      : { environmentId: target.environmentId, threadId: target.threadId, label },
    title,
  );
  return {
    label,
    linkedRead: opener?.mode === "linked",
    openProps:
      opener === null
        ? trigger((intent) => context.onOpenLocal(target.threadId, intent))
        : trigger(opener.open, { panel: opener.mode === "linked" }),
  };
}

function RosterThreadRow(props: {
  readonly icon: LucideIcon;
  readonly title: string;
  readonly target: ReturnType<typeof useRosterTarget>;
  readonly hint: string;
  readonly status: string | null;
  readonly note: string | null;
  readonly anyInstanceBadge: boolean;
  readonly actions?: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const { label, linkedRead, openProps } = props.target;
  const failed = props.status === "failed";
  const trailingVisibilityClass = props.actions
    ? "group-hover:opacity-0 group-focus-within:opacity-0 group-has-data-popup-open:opacity-0 pointer-coarse:opacity-0 [@media(hover:none)]:opacity-0"
    : "";
  return (
    <li className="group relative flex min-h-8 items-center rounded-lg">
      <Tooltip>
        <TooltipTrigger
          delay={200}
          render={
            <ThreadDetailsControl
              size="sm"
              variant="ghost"
              part="row"
              multiline={props.note !== null}
              {...openProps}
            />
          }
        >
          <ThreadRelationshipIcon
            anyInstanceBadge={props.anyInstanceBadge}
            fallbackIcon={props.icon}
            status={props.status}
          />
          <span className="min-w-0 flex-1 text-left">
            <span className="block truncate text-sm font-medium leading-4 text-foreground/85">
              {props.title}
            </span>
            {props.note === null ? null : (
              <span className="block truncate text-2xs font-normal text-muted-foreground">
                {props.note}
              </span>
            )}
          </span>
          <span
            className={`flex max-w-1/2 shrink-0 gap-1 text-2xs ${failed ? "text-destructive" : "text-muted-foreground"} ${trailingVisibilityClass}`}
          >
            {label === null ? null : (
              <span className="truncate">
                <T>
                  on <Var>{label}</Var>
                </T>
              </span>
            )}
            {props.status === null ? null : (
              <span className="shrink-0">
                {label === null ? "" : "· "}
                {threadRelationshipStatusLabel(props.status, m)}
              </span>
            )}
          </span>
        </TooltipTrigger>
        <TooltipPopup side="left">
          <span className="block font-medium">{props.title}</span>
          <span className="block text-muted-foreground">{props.hint}</span>
          {label === null ? null : (
            <span className="block text-muted-foreground">
              {linkedRead
                ? gt("Read the thread on {label}", { label })
                : gt("Open on {label}", { label })}
            </span>
          )}
          {props.note === null ? null : (
            <span className="block whitespace-pre-wrap">{props.note}</span>
          )}
        </TooltipPopup>
      </Tooltip>
      {props.actions ? (
        <div className="pointer-events-none absolute right-1 top-1/2 -translate-y-1/2 opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 has-data-popup-open:pointer-events-auto has-data-popup-open:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
          {props.actions}
        </div>
      ) : null}
    </li>
  );
}

/** The thread whose agent launched this one. */
export function LaunchedFromRow(
  props: RosterRowContext & { readonly launchedFrom: ThreadRosterOrigin },
) {
  const gt = useGT();
  const title = props.launchedFrom.title ?? gt("Untitled thread");
  return (
    <RosterThreadRow
      icon={CornerLeftUpIcon}
      title={title}
      target={useRosterTarget(props, props.launchedFrom.target, title)}
      hint={gt("Started this thread")}
      status={null}
      note={null}
      anyInstanceBadge={props.anyInstanceBadge}
    />
  );
}

/** A thread this one launched or was linked to, with its way out of the list and back in. */
export function LinkedThreadRow(
  props: RosterRowContext & {
    readonly link: ThreadRosterLink;
    readonly hidden: boolean;
    readonly editable: boolean;
    readonly disabled: boolean;
    readonly onEdit: (change: ThreadRosterEdit, failureTitle: string) => void;
  },
) {
  const gt = useGT();
  const { link } = props;
  const title = link.title ?? gt("Untitled thread");
  return (
    <RosterThreadRow
      icon={MessageSquareIcon}
      title={title}
      target={useRosterTarget(props, link.target, title)}
      hint={link.kind === "launched" ? gt("Started from this thread") : gt("Linked to this thread")}
      status={link.status}
      note={link.note}
      anyInstanceBadge={props.anyInstanceBadge}
      actions={
        props.editable ? (
          <Menu>
            <MenuTrigger
              render={
                <ThreadDetailsControl
                  size="icon-xs"
                  variant="ghost"
                  part="icon"
                  aria-label={gt("Link actions for {title}", { title })}
                  disabled={props.disabled}
                />
              }
            >
              <MoreHorizontalIcon aria-hidden className="size-3.5" />
            </MenuTrigger>
            <MenuPopup align="end">
              {props.hidden ? (
                <MenuItem
                  onClick={() =>
                    props.onEdit(
                      { type: "thread.link.unhide", linkId: link.id },
                      gt("Could not show the linked thread"),
                    )
                  }
                >
                  <EyeIcon className="size-3.5" />
                  <T>Unhide</T>
                </MenuItem>
              ) : (
                <MenuItem
                  onClick={() =>
                    props.onEdit(
                      { type: "thread.link.hide", linkId: link.id },
                      gt("Could not hide the linked thread"),
                    )
                  }
                >
                  <EyeOffIcon className="size-3.5" />
                  <T>Hide</T>
                </MenuItem>
              )}
              <MenuItem
                onClick={() =>
                  props.onEdit(
                    { type: "thread.link.remove", linkId: link.id },
                    gt("Could not unlink the thread"),
                  )
                }
              >
                <UnlinkIcon className="size-3.5" />
                <T>Unlink</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        ) : undefined
      }
    />
  );
}

/** A thread a captain runs: what it asks for, and its way back to an ordinary thread. */
export function CaptainThreadRow(
  props: RosterRowContext & {
    readonly target: ThreadRosterTarget;
    readonly title: string;
    readonly status: string | null;
    readonly needsYou: boolean;
    readonly onRemove: (() => void) | undefined;
  },
) {
  const gt = useGT();
  const title = props.title || gt("Untitled thread");
  const removeLabel = gt("Remove {title} from captain", { title });
  return (
    <RosterThreadRow
      icon={MessageSquareIcon}
      title={title}
      target={useRosterTarget(props, props.target, title)}
      hint={gt("The captain runs this thread")}
      status={props.status}
      note={useCaptainThreadRequest(props.needsYou ? props.target : null)}
      anyInstanceBadge={props.anyInstanceBadge}
      actions={
        props.onRemove === undefined ? undefined : (
          <Tooltip>
            <TooltipTrigger
              render={
                <ThreadDetailsControl
                  size="icon-xs"
                  variant="ghost"
                  part="icon"
                  aria-label={removeLabel}
                  onClick={props.onRemove}
                />
              }
            >
              <UnlinkIcon aria-hidden className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup side="left">
              <T>Remove from captain</T>
            </TooltipPopup>
          </Tooltip>
        )
      }
    />
  );
}

const NO_REQUESTS_ATOM = Atom.make(null);

/** The first thing a thread asks the user, in one line. Loads the thread's detail while shown. */
function useCaptainThreadRequest(target: ThreadRosterTarget | null): string | null {
  const gt = useGT();
  const requests = useAtomValue(
    target === null ? NO_REQUESTS_ATOM : environmentThreadDetails.pendingRequestsAtom(target),
  );
  if (target === null) return null;
  const approval = requests?.approvals[0];
  const question = requests?.userInputs[0]?.questions[0]?.question;
  return approval?.detail || approval?.reason || question || gt("Open it to see what it needs");
}

/** The thread's note, one line of it; opens in full for reading or editing. */
export function ThreadNoteRow(props: { readonly text: string; readonly onOpen: () => void }) {
  const gt = useGT();
  return (
    <ThreadDetailsControl
      size="sm"
      variant="ghost"
      part="row"
      aria-haspopup="dialog"
      aria-label={gt("Thread note: {note}", { note: props.text })}
      onClick={props.onOpen}
    >
      <StickyNoteIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <span className="min-w-0 flex-1 truncate text-left text-sm font-normal text-foreground/85">
        {props.text}
      </span>
    </ThreadDetailsControl>
  );
}
