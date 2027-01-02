import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import { canRemoveFromCaptain } from "@t3tools/client-runtime/state/captain";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  CircleCheckIcon,
  CircleDashedIcon,
  CircleHelpIcon,
  EyeIcon,
  EyeOffIcon,
  SquareIcon,
  type LucideIcon,
} from "lucide-react";
import { type ComponentProps, useState } from "react";

import { useCaptainActivityStore } from "../../captainActivityStore";
import { useMoveToCaptain } from "../../hooks/useMoveToCaptain";
import { openSideThread } from "../../lib/sideChatPane";
import { useChildThreadInputs, useQuietThreadShell } from "../../state/entities";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useEnvironmentScope } from "../../state/session";
import { useThreadRoster } from "../../state/threadRoster";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { groupCaptainThreads, type CaptainThreadEntry } from "./captainThreads.logic";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { ThreadLineageGroup } from "./ThreadRelationshipsControl";
import { CaptainThreadRow, type RosterRowContext } from "./ThreadRosterRows";

function PanelAction(props: {
  readonly label: string;
  readonly icon: LucideIcon;
  readonly busy?: boolean;
  readonly pressed?: boolean;
  readonly onClick: () => void;
}) {
  const Icon = props.icon;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ThreadDetailsControl
            size="icon-xs"
            variant="ghost"
            part="icon"
            aria-label={props.label}
            aria-pressed={props.pressed}
            disabled={props.busy}
            onClick={props.onClick}
          />
        }
      >
        {props.busy ? <Spinner aria-hidden size="xs" /> : <Icon aria-hidden className="size-3.5" />}
      </TooltipTrigger>
      <TooltipPopup side="left">{props.label}</TooltipPopup>
    </Tooltip>
  );
}

function Row({
  entry,
  canOperate,
  onRemove,
  ...props
}: RosterRowContext & {
  readonly entry: CaptainThreadEntry;
  readonly canOperate: boolean;
  readonly needsYou: boolean;
  readonly onRemove: (target: ScopedThreadRef) => void;
}) {
  const shell = useQuietThreadShell(entry.target);
  const removable =
    canOperate && shell !== null && canRemoveFromCaptain(shell.source, props.parentRef.threadId);
  return (
    <CaptainThreadRow
      {...props}
      target={entry.target}
      title={entry.title}
      status={entry.status}
      onRemove={
        removable
          ? () => onRemove(scopeThreadRef(entry.target.environmentId, entry.target.threadId))
          : undefined
      }
    />
  );
}

/** In a captain's thread details: the threads it runs, those that wait for the user first. */
export function CaptainThreadsPanel({
  threadRef,
  compact,
}: {
  readonly threadRef: ScopedThreadRef;
  /** Every group starts closed, so the rest of a small card stays in reach. */
  readonly compact: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { environmentId, threadId } = threadRef;
  const captainKey = scopedThreadKey(threadRef);
  const roster = useThreadRoster(threadRef);
  const requestThreads = useChildThreadInputs(threadRef, true);
  const workers = useAtomValue(environmentThreadShells.captainWorkersAtom(threadRef));
  const captain = useQuietThreadShell(threadRef);
  const environmentNames = useLinkedEnvironments(environmentId);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const activityShown = useCaptainActivityStore((state) => state.shown.has(captainKey));
  const moveToCaptain = useMoveToCaptain();
  const interrupt = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const [stopping, setStopping] = useState(false);

  const { needsYou, working, done } = groupCaptainThreads(environmentId, roster, requestThreads);
  const count = needsYou.length + working.length + done.length;
  const busy = workers.length > 0 || (captain !== null && threadRuntimeIsActive(captain.runtime));
  const stopAll = async () => {
    setStopping(true);
    const result = await interrupt({ environmentId, input: { threadId } });
    setStopping(false);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: gt("Could not stop the threads") });
    }
  };
  const openLocal = (childThreadId: ThreadId, intent: SideThreadOpenIntent) =>
    openSideThread({
      threadRef: scopeThreadRef(environmentId, childThreadId),
      panelRef: threadRef,
      // A plain click keeps the captain's chat on screen.
      intent: intent === "primary" ? "panel" : intent === "alternate" ? "main" : intent,
      navigate: (ref) =>
        void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) }),
    });
  const groups: ReadonlyArray<
    Pick<
      ComponentProps<typeof ThreadLineageGroup<CaptainThreadEntry>>,
      "label" | "icon" | "rows"
    > & {
      readonly id: "needsYou" | "working" | "done";
      readonly expanded: boolean;
    }
  > = [
    {
      id: "needsYou",
      label: gt("Needs you", { $context: "group of threads that wait for the user" }),
      icon: CircleHelpIcon,
      rows: needsYou,
      expanded: true,
    },
    {
      id: "working",
      label: gt("Working", { $context: "group of running threads" }),
      icon: CircleDashedIcon,
      rows: working,
      expanded: true,
    },
    {
      id: "done",
      label: gt("Done", { $context: "group of finished threads" }),
      icon: CircleCheckIcon,
      rows: done,
      expanded: needsYou.length + working.length === 0,
    },
  ];
  const activityLabel = activityShown ? gt("Hide captain activity") : gt("Show captain activity");

  return (
    <ThreadDetailsSection
      headingId="thread-details-captain-heading"
      title={gt("{count, plural, one {{count} thread} other {{count} threads}}", { count })}
      separated={false}
      actions={
        <>
          <PanelAction
            label={activityLabel}
            icon={activityShown ? EyeOffIcon : EyeIcon}
            pressed={activityShown}
            onClick={() => useCaptainActivityStore.getState().setShown(captainKey, !activityShown)}
          />
          {canOperate && busy ? (
            <PanelAction
              label={gt("Stop the captain and all its threads")}
              icon={SquareIcon}
              busy={stopping}
              onClick={() => void stopAll()}
            />
          ) : null}
        </>
      }
    >
      <div data-captain-threads-list>
        {count === 0 ? (
          <p className="px-2.5 pb-1 text-xs text-muted-foreground">
            <T>
              Threads the captain starts show up here. To hand it one of yours, drag the thread onto
              the captain in the sidebar.
            </T>
          </p>
        ) : null}
        {groups.map(({ id, expanded, ...group }) => (
          <ThreadLineageGroup
            key={`${captainKey}:${id}:${compact}`}
            expanded={expanded && !compact}
            {...group}
          >
            {(rows) =>
              rows.map((entry) => (
                <Row
                  key={entry.key}
                  entry={entry}
                  needsYou={id === "needsYou"}
                  canOperate={canOperate}
                  onRemove={(target) => moveToCaptain([target], { from: threadId })}
                  parentRef={threadRef}
                  environmentNames={environmentNames}
                  anyInstanceBadge={false}
                  onOpenLocal={openLocal}
                />
              ))
            }
          </ThreadLineageGroup>
        ))}
      </div>
    </ThreadDetailsSection>
  );
}
