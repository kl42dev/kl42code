import {
  wsConnectSessionsView,
  type WsConnectSessionsProps,
  type WsConnectSessionList,
} from "@t3tools/client-runtime/relay";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { Button } from "../ui/button";
import {
  useWsConnectRequest,
  WsConnectConfirmButton,
  WsConnectIssueMessage,
  WsConnectPagedList,
} from "./WsConnectSettingsParts";

export function WsConnectSessions(props: WsConnectSessionsProps) {
  const { accountId } = props;
  const gt = useGT();
  const [sessions, setSessions] = useState<WsConnectSessionList>(null);
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  const { busy, issue, run } = useWsConnectRequest();

  const view = wsConnectSessionsView(props, sessions, setSessions, run, useMessages());

  async function copyAccountId(id: string) {
    const result = await navigator.clipboard?.writeText(id).then(
      () => true,
      () => false,
    );
    setCopied(result ? "copied" : "failed");
  }

  const showSessions = (
    <Button size="sm" variant="outline" disabled={busy} onClick={view.load}>
      {view.loadLabel}
    </Button>
  );
  if (view.collapsed)
    return (
      <>
        {showSessions}
        <WsConnectIssueMessage issue={issue} />
      </>
    );

  return (
    <section className="space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="wrap-anywhere text-sm font-medium">{view.title}</h3>
        <div className="flex flex-wrap gap-2">
          {showSessions}
          {view.confirmAll ? <WsConnectConfirmButton {...view.confirmAll} disabled={busy} /> : null}
          {view.close ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={view.close}>
              {gt("Close")}
            </Button>
          ) : null}
        </div>
      </div>
      <WsConnectIssueMessage issue={issue} />
      {view.emptyMessage ? <p className="text-sm">{view.emptyMessage}</p> : null}
      {sessions ? (
        <>
          <WsConnectPagedList
            items={sessions}
            renderItem={(session) => {
              const { device, signedIn, expiry, confirm } = view.row(session);
              return (
                <li
                  key={session.sessionId}
                  className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm"
                >
                  <div className="min-w-0 space-y-1">
                    <p className="wrap-anywhere font-medium">{device}</p>
                    {signedIn ? <p className="text-xs text-muted-foreground">{signedIn}</p> : null}
                    <p className="text-xs text-muted-foreground">{expiry}</p>
                  </div>
                  {confirm ? <WsConnectConfirmButton {...confirm} disabled={busy} /> : null}
                </li>
              );
            }}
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
