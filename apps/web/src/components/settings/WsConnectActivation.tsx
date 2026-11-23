import {
  type WsConnectSessionController,
  type WsConnectSettingsIssue,
} from "@t3tools/client-runtime/relay";
import { WS_CONNECT_PASSWORD_MAX_BYTES } from "@t3tools/contracts/wsConnectAuth";
import { useGT } from "gt-react";
import { useEffect, useRef, useState, type FormEvent } from "react";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { WsConnectIssueMessage } from "./WsConnectSettingsParts";

export function WsConnectActivation({
  controller,
  deviceLabel,
  disabled,
}: {
  readonly controller: WsConnectSessionController;
  readonly deviceLabel: string;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button size="sm" variant="outline" disabled={disabled} />}>
        {gt("Use an invitation code")}
      </DialogTrigger>
      {open ? (
        <DialogPopup showCloseButton={false}>
          <ActivationForm controller={controller} deviceLabel={deviceLabel} />
        </DialogPopup>
      ) : null}
    </Dialog>
  );
}

function ActivationForm({
  controller,
  deviceLabel,
}: {
  readonly controller: WsConnectSessionController;
  readonly deviceLabel: string;
}) {
  const gt = useGT();
  const [ticket, setTicket] = useState<string | null>(null);
  const [issue, setIssue] = useState<WsConnectSettingsIssue | null>(null);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const request = useRef<AbortController | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel the credential request when the dialog unmounts.
  useEffect(() => () => request.current?.abort(), []);
  const waitSeconds = issue?.retryAfterSeconds;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Respect the relay's Retry-After window.
  useEffect(() => {
    if (!waiting || waitSeconds === undefined) return;
    const timer = setTimeout(() => setWaiting(false), waitSeconds * 1000);
    return () => clearTimeout(timer);
  }, [waiting, waitSeconds]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current !== null || waiting) return;
    const form = event.currentTarget;
    const value = String(new FormData(form).get("credential") ?? "");
    form.reset();
    const attempt = new AbortController();
    request.current = attempt;
    setBusy(true);
    setIssue(null);
    const result = ticket
      ? await controller.completeActivation(
          ticket,
          { newPassword: value, deviceLabel },
          attempt.signal,
        )
      : await controller.redeemInvitation(value, attempt.signal);
    request.current = null;
    if (attempt.signal.aborted) return;
    setBusy(false);
    if (result.status === "ok" && result.value) setTicket(result.value.ticket);
    if (result.status === "error") {
      setIssue(result.issue);
      setWaiting(result.issue.retryAfterSeconds !== undefined);
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{ticket ? gt("Choose a password") : gt("Use an invitation code")}</DialogTitle>
        <DialogDescription>
          {ticket
            ? gt("Choose a password with at least 12 characters.")
            : gt(
                "Enter the code your administrator gave you to activate your account or reset your password.",
              )}
        </DialogDescription>
      </DialogHeader>
      <form
        method="post"
        className="flex min-h-0 min-w-0 flex-col"
        onSubmit={(event) => void submit(event)}
      >
        <DialogPanel>
          <label className="block space-y-1 text-sm">
            <span>{ticket ? gt("New password") : gt("Invitation code")}</span>
            <Input
              key={ticket === null ? "invitation" : "password"}
              name="credential"
              type="password"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={ticket ? WS_CONNECT_PASSWORD_MAX_BYTES : 128}
              minLength={ticket ? 12 : undefined}
              disabled={busy || waiting}
              required
            />
          </label>
          <WsConnectIssueMessage issue={issue} />
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button size="sm" variant="outline" />}>{gt("Cancel")}</DialogClose>
          {ticket ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy || waiting}
              onClick={() => {
                setIssue(null);
                setTicket(null);
              }}
            >
              {gt("Use another code")}
            </Button>
          ) : null}
          <Button type="submit" size="sm" disabled={busy || waiting}>
            {ticket ? gt("Save password and sign in") : gt("Continue")}
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}
