import {
  selectThreadLinkCandidates,
  type ThreadRoster,
} from "@t3tools/client-runtime/state/thread-roster";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  THREAD_LINK_NOTE_MAX_LENGTH,
  THREAD_NOTE_MAX_LENGTH,
  type EnvironmentId,
  type OrchestrationV2ThreadNote,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CheckIcon, MessageSquareIcon } from "lucide-react";
import { useId, useState } from "react";

import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { useThreadSearch } from "../../state/queries";
import { useEditThreadRoster } from "../../state/threadRoster";
import { threadLinkMatcher } from "../ThreadLinkPicker.logic";
import { Button } from "../ui/button";
import { Command, CommandInput, CommandItem, CommandList } from "../ui/command";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Textarea } from "../ui/textarea";

/** Mount it to open it: the draft starts from the note as it is then. */
export function ThreadNoteDialog(props: {
  readonly threadRef: ScopedThreadRef;
  readonly note: OrchestrationV2ThreadNote | null;
  readonly editable: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { edit, pending } = useEditThreadRoster(props.threadRef);
  const current = props.note?.text ?? "";
  const [base, setBase] = useState(current);
  const [draft, setDraft] = useState(current);
  // An agent or another client can write the note while this one is being edited.
  const changedElsewhere = current !== base && current !== draft;
  const save = async (text: string) => {
    const saved = await edit(
      { type: "thread.note.set", text: text.trim() === "" ? null : text },
      gt("Could not save the note"),
    );
    if (saved) props.onClose();
  };
  return (
    <Dialog open onOpenChange={(open) => (open || pending ? undefined : props.onClose())}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Thread note</T>
          </DialogTitle>
          <DialogDescription>
            <T>Agents working in this thread can read and change this note too.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <Textarea
            aria-label={gt("Thread note")}
            placeholder={gt("Goals, decisions, or what to do next")}
            rows={8}
            maxLength={THREAD_NOTE_MAX_LENGTH}
            readOnly={!props.editable || pending}
            value={props.editable ? draft : current}
            onChange={(event) => setDraft(event.target.value)}
          />
          {props.editable && changedElsewhere ? (
            <div className="mt-2 flex items-center justify-between gap-2" role="status">
              <span className="text-xs text-muted-foreground">
                <T>The note changed while you were editing. Saving replaces it.</T>
              </span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={pending}
                onClick={() => {
                  setBase(current);
                  setDraft(current);
                }}
              >
                <T>Load latest</T>
              </Button>
            </div>
          ) : null}
        </DialogPanel>
        {props.editable ? (
          <DialogFooter>
            {current === "" ? null : (
              <Button
                type="button"
                size="sm"
                variant="destructive-outline"
                disabled={pending}
                onClick={() => void save("")}
              >
                <T>Clear note</T>
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={props.onClose}
            >
              <T>Cancel</T>
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={pending || draft === current}
              onClick={() => void save(draft)}
            >
              <T>Save</T>
            </Button>
          </DialogFooter>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

/** Mount it to open it. Picks a thread here or in a linked environment, with an optional note. */
export function LinkThreadDialog(props: {
  readonly threadRef: ScopedThreadRef;
  readonly roster: ThreadRoster | null;
  readonly environmentNames: ReadonlyMap<EnvironmentId, string>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const noteId = useId();
  const { edit, pending } = useEditThreadRoster(props.threadRef);
  const shells = useVisibleThreadShells();
  const projects = useProjects();
  const [query, setQuery] = useState("");
  const [note, setNote] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  // Mounts older settled threads matching the query, which shells may leave out.
  useThreadSearch([props.threadRef.environmentId, ...props.environmentNames.keys()], query, {
    titlesOnly: true,
  });
  const projectNames = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project.title]),
  );
  const placeOf = (thread: EnvironmentThreadShell) =>
    [
      projectNames.get(`${thread.environmentId}:${thread.projectId}`),
      thread.environmentId === props.threadRef.environmentId
        ? undefined
        : props.environmentNames.get(thread.environmentId),
    ]
      .filter((part) => part !== undefined)
      .join(" · ");
  const matches = threadLinkMatcher(query);
  const candidates = selectThreadLinkCandidates({
    ref: props.threadRef,
    roster: props.roster,
    shells,
    linkedEnvironmentIds: props.environmentNames,
    matches: (thread) => matches(`${thread.title} ${placeOf(thread)}`),
  });
  // A picked thread can stop being offered: linked elsewhere, archived, or filtered out.
  const selected = candidates.find((thread) => keyOf(thread) === selectedKey) ?? null;
  const submit = async () => {
    if (selected === null) return;
    const linked = await edit(
      {
        type: "thread.link.record",
        kind: "coordinated",
        targetThreadId: selected.id,
        ...(selected.title.trim() === "" ? {} : { targetTitle: selected.title }),
        ...(selected.environmentId === props.threadRef.environmentId
          ? {}
          : { targetEnvironmentId: selected.environmentId }),
        ...(note.trim() === "" ? {} : { note: note.trim() }),
      },
      gt("Could not link the thread"),
    );
    if (linked) props.onClose();
  };
  return (
    <Dialog open onOpenChange={(open) => (open || pending ? undefined : props.onClose())}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Link thread</T>
          </DialogTitle>
          <DialogDescription>
            <T>List another thread with this one, so you and its agent can follow it from here.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <Command
            mode="none"
            value={query}
            onValueChange={setQuery}
            aria-label={gt("Choose a thread")}
          >
            <CommandInput placeholder={gt("Search threads or projects...")} disabled={pending} />
            <CommandList className="max-h-64 overflow-y-auto">
              {props.roster === null ? null : candidates.length === 0 ? (
                <div className="px-3 py-6 text-center text-sm text-muted-foreground">
                  <T>No active threads found.</T>
                </div>
              ) : (
                candidates.map((thread) => (
                  <CommandItem
                    key={keyOf(thread)}
                    value={keyOf(thread)}
                    disabled={pending}
                    aria-current={thread === selected || undefined}
                    onClick={() => setSelectedKey(keyOf(thread))}
                  >
                    <MessageSquareIcon aria-hidden className="size-4 shrink-0" />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate">{thread.title || gt("Untitled thread")}</span>
                      <span className="truncate text-xs text-muted-foreground">
                        {placeOf(thread)}
                      </span>
                    </span>
                    {thread === selected ? (
                      <CheckIcon aria-hidden className="size-3.5 shrink-0" />
                    ) : null}
                  </CommandItem>
                ))
              )}
            </CommandList>
          </Command>
          <div className="mt-3 flex flex-col gap-2">
            <Label htmlFor={noteId}>
              <T>Note (optional)</T>
            </Label>
            <Input
              id={noteId}
              maxLength={THREAD_LINK_NOTE_MAX_LENGTH}
              placeholder={gt("Why this thread matters here")}
              value={note}
              disabled={pending}
              onChange={(event) => setNote(event.target.value)}
            />
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={props.onClose}
          >
            <T>Cancel</T>
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={pending || selected === null}
            onClick={() => void submit()}
          >
            {gt("Link", { $context: "verb, button" })}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

const keyOf = (thread: EnvironmentThreadShell) => `${thread.environmentId}:${thread.id}`;
