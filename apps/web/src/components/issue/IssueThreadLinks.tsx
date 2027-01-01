import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { issueWorkPrompt, threadLaunchIssue } from "@t3tools/client-runtime/issue-presentation";
import { visibleLinkedThreads } from "@t3tools/client-runtime/state/threads";
import { AuthOrchestrationOperateScope, threadIssueKeysEqual } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import type {
  EnvironmentId,
  IssueDetail,
  IssueRef,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import {
  ChevronDownIcon,
  Link2Icon,
  Link2OffIcon,
  MessageSquareIcon,
  PlusIcon,
  SquarePenIcon,
} from "lucide-react";
import { msg, T, useGT } from "gt-react";
import { useState } from "react";

import { openCommandPalette } from "~/commandPaletteBus";
import { useStartThread } from "~/hooks/useHandleNewThread";
import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  useAnyEnvironmentHiding,
  useEnvironmentThreadRefs,
  useProject,
  useServerConfigs,
  useThreadShell,
} from "~/state/entities";
import { issueEnvironment } from "~/state/issues";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { HostOperateScope } from "@t3tools/client-runtime/state/session";
import { environmentThreadShells, threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";

import { readableFailure } from "../pullRequest/pullRequestDetail.logic";
import { ThreadLinkPicker } from "../ThreadLinkPicker";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

type HostedIssueRef = IssueRef & { readonly host: string };

/** The threads linked to an issue that the viewer's tag filter leaves visible. */
function useIssueLinkedThreads(
  environmentId: EnvironmentId,
  reference: HostedIssueRef,
  url: string,
) {
  const supported =
    useServerConfigs().get(environmentId)?.environment.capabilities.issueLinkedThreads === true;
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const hidingAnywhere = useAnyEnvironmentHiding();
  const loadedThreadRefs = useEnvironmentThreadRefs(environmentId);
  const key = {
    tracker: reference.tracker,
    host: reference.host,
    scope: reference.scope,
    key: reference.key,
    url,
  };
  const atom = issueEnvironment.linkedThreads({ environmentId, input: key });
  const relations = useEnvironmentQuery(supported ? atom : null);
  // Retain the last threads while refresh temporarily clears query data.
  const [last, setLast] = useState(relations.data);
  if (relations.data !== null && relations.data !== last) setLast(relations.data);
  const data = relations.data ?? last;
  return {
    key,
    threads: visibleLinkedThreads(
      data?.threads ?? [],
      environmentId,
      loadedThreadRefs,
      hiddenKeys,
      hidingAnywhere,
    ),
    known: data !== null,
    failed: relations.error !== null,
    supported,
    refresh: () => {
      if (supported) appAtomRegistry.refresh(atom);
    },
  };
}

/** Opens a prefilled thread draft for an issue, or a thread already linked to it. */
export function IssueWorkButton({
  environmentId,
  reference,
  issue,
}: {
  environmentId: EnvironmentId;
  reference: HostedIssueRef;
  issue: IssueDetail;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const startThread = useStartThread();
  const { threads, known, failed, supported } = useIssueLinkedThreads(
    environmentId,
    reference,
    issue.url,
  );
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const projectRef = scopeProjectRef(environmentId, reference.projectId);
  const canStart = useProject(projectRef) !== null && canOperate;
  const [opening, setOpening] = useState(false);
  const start = async () => {
    if (opening) return;
    setOpening(true);
    try {
      await startThread({
        mode: "code",
        code: {
          projectRef,
          options: {
            prompt: issueWorkPrompt(issue),
            issue: threadLaunchIssue(reference, issue),
          },
        },
      });
    } catch {
      toastManager.add({ type: "error", title: m(msg("Could not open a thread")) });
    } finally {
      setOpening(false);
    }
  };

  if (threads.length === 0) {
    return canStart ? (
      <Button
        size="xs"
        variant="outline"
        disabled={opening || (supported && !known && !failed)}
        onClick={() => void start()}
      >
        <SquarePenIcon aria-hidden className="size-3.5" />
        <T>Work on issue</T>
      </Button>
    ) : null;
  }
  return (
    <Menu>
      <MenuTrigger render={<Button size="xs" variant="outline" disabled={opening} />}>
        <MessageSquareIcon aria-hidden className="size-3.5" />
        <T>Continue thread</T>
        <ChevronDownIcon aria-hidden className="size-3" />
      </MenuTrigger>
      <MenuPopup align="start" className="max-w-80">
        {threads.map((thread) => (
          <MenuItem
            key={thread.id}
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(scopeThreadRef(environmentId, thread.id)),
              })
            }
          >
            <MessageSquareIcon aria-hidden className="size-3.5 shrink-0" />
            <span className="min-w-0 truncate">{thread.title || gt("Untitled thread")}</span>
          </MenuItem>
        ))}
        {canStart ? (
          <>
            <MenuSeparator />
            <MenuItem onClick={() => void start()}>
              <PlusIcon aria-hidden className="size-3.5 shrink-0" />
              <T>Start a new thread</T>
            </MenuItem>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

/**
 * The threads an issue is linked to, and the control that links it to one more: the thread it is
 * shown beside, or one picked from the environment when it is shown on its own.
 */
export function IssueThreadLinks({
  environmentId,
  reference,
  issue,
  threadRef,
}: {
  environmentId: EnvironmentId;
  reference: HostedIssueRef;
  issue: Pick<IssueDetail, "url" | "displayKey" | "title">;
  threadRef: ScopedThreadRef | null;
}) {
  const gt = useGT();
  const thread = useThreadShell(threadRef?.environmentId === environmentId ? threadRef : null);
  const canOperate = useEnvironmentScope(environmentId, HostOperateScope);
  const {
    key,
    threads: linkedThreads,
    known: relationsKnown,
    failed: relationsFailed,
    refresh: refreshLinkedThreads,
  } = useIssueLinkedThreads(environmentId, reference, issue.url);
  const link = useAtomCommand(threadEnvironment.linkIssue, { reportFailure: false });
  const unlink = useAtomCommand(threadEnvironment.unlinkIssue, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);

  const linkedHere = (thread?.issues ?? []).some((existing) => threadIssueKeysEqual(existing, key));
  const changeLink = async (threadId: ThreadId, remove: boolean) => {
    if (pending) return;
    setPending(true);
    const result = await (remove
      ? unlink({ environmentId, input: { threadId, ...key } })
      : link({
          environmentId,
          input: {
            threadId,
            ...key,
            projectId: reference.projectId,
            displayKey: issue.displayKey,
            title: issue.title,
            source: "manual",
          },
        }));
    setPending(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: remove ? m(msg("Could not unlink the issue")) : m(msg("Could not link the issue")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          m(msg("The server refused it.")),
        ),
      });
      return;
    }
    refreshLinkedThreads();
    setPickerOpen(false);
  };

  const linkedThreadsLabel =
    linkedThreads.length > 0
      ? gt(
          "{count, plural, one {Linked from {count} thread} other {Linked from {count} threads}}",
          { count: linkedThreads.length },
        )
      : gt("Linked threads");
  return (
    <>
      {/* A failed read shows "?" and falls back to searching threads for the issue's link. */}
      {linkedThreads.length > 0 || (!relationsKnown && relationsFailed) ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="xs"
                variant="ghost"
                aria-label={linkedThreadsLabel}
                onClick={() =>
                  openCommandPalette({
                    query: issue.url,
                    ...(relationsKnown
                      ? { linkedThreads: { environmentId, threads: linkedThreads } }
                      : {}),
                  })
                }
              >
                <MessageSquareIcon aria-hidden className="size-3.5" />
                <span aria-hidden>{linkedThreads.length || "?"}</span>
              </Button>
            }
          />
          <TooltipPopup>
            {gt("{label}. Search in the command palette.", { label: linkedThreadsLabel })}
          </TooltipPopup>
        </Tooltip>
      ) : null}
      {canOperate ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={linkedHere ? gt("Unlink from thread") : gt("Link to thread")}
                aria-pressed={thread === null ? undefined : linkedHere}
                disabled={pending}
                onClick={() => {
                  if (thread === null) setPickerOpen(true);
                  else void changeLink(thread.id, linkedHere);
                }}
              />
            }
          >
            {linkedHere ? (
              <Link2OffIcon aria-hidden className="size-3.5" />
            ) : (
              <Link2Icon aria-hidden className="size-3.5" />
            )}
          </TooltipTrigger>
          <TooltipPopup>
            {linkedHere ? (
              <T>Unlink from this thread</T>
            ) : thread === null ? (
              gt("Link to thread")
            ) : (
              <T>Link to this thread</T>
            )}
          </TooltipPopup>
        </Tooltip>
      ) : null}
      {pickerOpen ? (
        <Dialog open onOpenChange={setPickerOpen}>
          <DialogPopup className="max-w-md" showCloseButton={false}>
            <DialogTitle className="sr-only">
              <T>Link issue to a thread</T>
            </DialogTitle>
            <ThreadLinkPicker
              environmentId={environmentId}
              pending={pending}
              isLinked={(candidate) =>
                (candidate.issues ?? []).some((existing) => threadIssueKeysEqual(existing, key))
              }
              onSelect={(threadId) => void changeLink(threadId, false)}
            />
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}
