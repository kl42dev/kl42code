import {
  formatWsConnectAccountLabel,
  scheduleWsConnectWait,
  wsConnectCursorReset,
  wsConnectIssueText,
  wsConnectWaitSeconds,
  type WsConnectSettingsIssue,
  type WsConnectSettingsResult,
} from "@t3tools/client-runtime/relay";
import {
  WS_CONNECT_DISPLAY_NAME_MAX_LENGTH,
  type WsConnectAccountIdentity,
} from "@t3tools/contracts/wsConnectAuth";
import { useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Input } from "../ui/input";

const pageSize = 20;
export function WsConnectIssueMessage({
  issue,
}: {
  readonly issue: WsConnectSettingsIssue | null;
}) {
  const m = useMessages();
  const wait = issue?.code === "rateLimited";
  return issue ? (
    <p
      role={wait ? "status" : "alert"}
      className={
        wait
          ? "wrap-anywhere text-sm text-muted-foreground"
          : "wrap-anywhere text-sm text-destructive"
      }
    >
      {wsConnectIssueText(issue, m)}
    </p>
  ) : null;
}

export function useWsConnectIssue() {
  const [issue, setIssue] = useState<WsConnectSettingsIssue | null>(null);
  const seconds = wsConnectWaitSeconds(issue);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clear the wait when the relay's Retry-After window ends.
  useEffect(
    () =>
      scheduleWsConnectWait(seconds, () =>
        setIssue((current) => (current === issue ? null : current)),
      ),
    [issue, seconds],
  );
  return { issue, setIssue, waiting: seconds !== undefined };
}

export function useWsConnectRequest() {
  const [busy, setBusy] = useState(false);
  const { issue, setIssue } = useWsConnectIssue();
  const inFlight = useRef(false);

  async function run<A>(operation: () => Promise<WsConnectSettingsResult<A>>) {
    if (inFlight.current) return { status: "stale" } as const;
    inFlight.current = true;
    setBusy(true);
    setIssue(null);
    const result = await operation();
    inFlight.current = false;
    setBusy(false);
    if (result.status === "error") setIssue(result.issue);
    return result;
  }

  return { busy, issue, run };
}

export function WsConnectPagedList<Item>({
  items,
  renderItem,
}: {
  readonly items: readonly Item[];
  readonly renderItem: (item: Item) => ReactNode;
}) {
  const gt = useGT();
  const [visible, setVisible] = useState(pageSize);
  return (
    <>
      <ul className="divide-y divide-border">{items.slice(0, visible).map(renderItem)}</ul>
      {visible < items.length ? (
        <Button size="sm" variant="outline" onClick={() => setVisible(visible + pageSize)}>
          {gt("Load more")}
        </Button>
      ) : null}
    </>
  );
}

export function WsConnectConfirmButton({
  label,
  ariaLabel,
  title,
  description,
  disabled,
  describedBy,
  onConfirm,
}: {
  readonly label: string;
  readonly ariaLabel?: string;
  readonly title: string;
  readonly description: string;
  readonly disabled: boolean;
  readonly describedBy?: string | undefined;
  readonly onConfirm: () => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <>
      <Button
        ref={trigger}
        size="sm"
        variant="outline"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-label={ariaLabel}
        aria-describedby={describedBy}
        onClick={() => setOpen(true)}
      >
        {label}
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup initialFocus={cancel} finalFocus={trigger}>
          <AlertDialogHeader>
            <AlertDialogTitle>{title}</AlertDialogTitle>
            <AlertDialogDescription>{description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button ref={cancel} size="sm" variant="outline" />}>
              {gt("Cancel")}
            </AlertDialogClose>
            <Button
              size="sm"
              variant="destructive"
              onClick={() => {
                setOpen(false);
                onConfirm();
              }}
            >
              {label}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

export function WsConnectDisplayNameAction({
  account,
  disabled,
  onSubmit,
}: {
  readonly account: WsConnectAccountIdentity;
  readonly disabled: boolean;
  readonly onSubmit: (value: string) => Promise<WsConnectSettingsResult<unknown>>;
}) {
  const gt = useGT();
  const title = gt("Edit display name for {account}", {
    account: formatWsConnectAccountLabel(account),
  });
  return (
    <WsConnectTextAction
      label={gt("Edit display name")}
      ariaLabel={title}
      title={title}
      field={gt("Display name")}
      submitLabel={gt("Save")}
      description={gt("Leave blank to remove the display name.")}
      initialValue={account.displayName ?? ""}
      maxLength={WS_CONNECT_DISPLAY_NAME_MAX_LENGTH}
      allowEmpty
      disabled={disabled}
      onSubmit={onSubmit}
    />
  );
}

export function WsConnectTextAction({
  label,
  ariaLabel,
  submitLabel = label,
  allowEmpty = false,
  title,
  field,
  initialValue = "",
  maxLength,
  description,
  disabled,
  onSubmit,
}: {
  readonly label: string;
  readonly ariaLabel?: string;
  readonly submitLabel?: string;
  readonly allowEmpty?: boolean;
  readonly title: string;
  readonly field: string;
  readonly initialValue?: string;
  readonly maxLength: number;
  readonly description?: string;
  readonly disabled: boolean;
  readonly onSubmit: (value: string) => Promise<WsConnectSettingsResult<unknown>>;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        render={<Button variant="outline" size="sm" disabled={disabled} aria-label={ariaLabel} />}
      >
        {label}
      </DialogTrigger>
      {open ? (
        <DialogPopup showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
          </DialogHeader>
          <WsConnectTextForm
            label={submitLabel}
            allowEmpty={allowEmpty}
            field={field}
            initialValue={initialValue}
            maxLength={maxLength}
            description={description}
            onSubmit={onSubmit}
            onDone={() => setOpen(false)}
          />
        </DialogPopup>
      ) : null}
    </Dialog>
  );
}

export function WsConnectTextForm({
  label,
  allowEmpty = false,
  field,
  initialValue = "",
  maxLength,
  description,
  focusInput,
  onSubmit,
  onDone,
}: {
  readonly label: string;
  readonly allowEmpty?: boolean;
  readonly field: string;
  readonly initialValue?: string;
  readonly maxLength: number;
  readonly description?: string | undefined;
  readonly focusInput?: boolean;
  readonly onSubmit: (value: string) => Promise<WsConnectSettingsResult<unknown>>;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const { busy, issue, run } = useWsConnectRequest();
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = String(new FormData(event.currentTarget).get("value") ?? "");
    const result = await run(() => onSubmit(allowEmpty ? value : value.trim()));
    if (result.status === "ok") onDone();
  }
  return (
    <form
      method="post"
      className="flex min-h-0 min-w-0 flex-col"
      onSubmit={(event) => void submit(event)}
    >
      <DialogPanel>
        <label className="block space-y-1 text-sm">
          <span>{field}</span>
          <Input
            name="value"
            required={!allowEmpty}
            maxLength={maxLength}
            defaultValue={initialValue}
            disabled={busy}
            autoComplete="off"
            autoFocus={focusInput}
          />
        </label>
        {description ? <p className="text-sm text-muted-foreground">{description}</p> : null}
        <WsConnectIssueMessage issue={issue} />
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button size="sm" variant="outline" />}>{gt("Cancel")}</DialogClose>
        <Button type="submit" size="sm" disabled={busy}>
          {label}
        </Button>
      </DialogFooter>
    </form>
  );
}

export function useWsConnectCursorList<Item>() {
  const [page, setPage] = useState<{
    readonly items: readonly Item[];
    readonly cursor: string | null;
  } | null>(null);
  const { busy, issue, run } = useWsConnectRequest();

  async function load<Payload extends { readonly nextCursor: string | null }>(
    read: (cursor?: string) => Promise<WsConnectSettingsResult<Payload>>,
    items: (value: Payload) => readonly Item[],
    more: boolean,
  ) {
    if (more && !page?.cursor) return;
    const result = await run(() => read(more ? (page?.cursor ?? undefined) : undefined));
    if (result.status === "ok") {
      setPage({
        items: [...(more ? (page?.items ?? []) : []), ...items(result.value)],
        cursor: result.value.nextCursor,
      });
    } else if (result.status === "error") {
      const reset = wsConnectCursorReset(result.issue, more);
      if (reset === "page") setPage(null);
      if (reset === "cursor") setPage((current) => (current ? { ...current, cursor: null } : null));
    }
  }

  function updateItems(update: (items: readonly Item[]) => readonly Item[]) {
    setPage((old) => (old ? { ...old, items: update(old.items) } : old));
  }

  return {
    items: page?.items,
    cursor: page?.cursor,
    busy,
    issue,
    load,
    updateItems,
    clear: () => setPage(null),
  };
}
