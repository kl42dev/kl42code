import type { WsConnectSettingsSession } from "@t3tools/client-runtime/relay";
import type { WsConnectActiveSession } from "@t3tools/contracts/wsConnectAuth";
import { useGT } from "gt-react";
import { useState } from "react";

import { Button } from "../ui/button";
import {
  useWsConnectRequest,
  WsConnectConfirmButton,
  WsConnectIssueMessage,
  WsConnectPagedList,
  wsConnectTime,
} from "./WsConnectSettingsParts";

export function WsConnectSessions({
  settings,
  accountId,
}: {
  readonly settings: WsConnectSettingsSession;
  readonly accountId?: string | undefined;
}) {
  const gt = useGT();
  const [sessions, setSessions] = useState<readonly WsConnectActiveSession[] | null>(null);
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  const { busy, issue, run } = useWsConnectRequest();

  async function load() {
    const result = await run(settings.listSessions);
    if (result.status === "ok") setSessions(result.value.sessions);
  }

  async function copyAccountId(id: string) {
    const result = await navigator.clipboard?.writeText(id).then(
      () => true,
      () => false,
    );
    setCopied(result ? "copied" : "failed");
  }

  return (
    <section className="space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{gt("Sessions")}</h3>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void load()}>
            {sessions ? gt("Refresh sessions") : gt("Show sessions")}
          </Button>
          <WsConnectConfirmButton
            label={gt("Sign out everywhere")}
            title={gt("Sign out on all devices?")}
            description={gt(
              "This ends all of your WS Connect sessions, including this one, and removes the saved sign-in from this device.",
            )}
            disabled={busy}
            onConfirm={() => void run(settings.signOutEverywhere)}
          />
        </div>
      </div>
      <WsConnectIssueMessage issue={issue} />
      {sessions ? (
        <>
          <WsConnectPagedList
            items={sessions}
            renderItem={(session) => <SessionRow key={session.sessionId} session={session} />}
          />
          {accountId ? (
            <details className="space-y-2 text-sm">
              <summary className="cursor-pointer">{gt("Account ID")}</summary>
              <p className="wrap-anywhere text-muted-foreground">{accountId}</p>
              <Button size="sm" variant="outline" onClick={() => void copyAccountId(accountId)}>
                {gt("Copy account ID")}
              </Button>
              {copied ? (
                <p role="status">
                  {copied === "copied" ? gt("Copied") : gt("Could not copy the account ID.")}
                </p>
              ) : null}
            </details>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

function SessionRow({ session }: { readonly session: WsConnectActiveSession }) {
  const gt = useGT();
  const unknown = gt("Unknown");
  return (
    <li className="space-y-1 py-2 text-sm">
      <p className="wrap-anywhere font-medium">
        {session.deviceLabel ?? gt("Unknown device")}
        {session.current ? <> · {gt("This device")}</> : null}
      </p>
      <p className="text-xs text-muted-foreground">
        {gt("Signed in {time}", {
          time: session.createdAt ? wsConnectTime(session.createdAt) : unknown,
        })}
      </p>
      <p className="text-xs text-muted-foreground">
        {gt("Expires {time}", { time: wsConnectTime(session.expiresAt) })}
      </p>
    </li>
  );
}
