import { wsConnectIssueText, type WsConnectSettingsIssue } from "@t3tools/client-runtime/relay";
import { useMessages } from "gt-react";

export function WsConnectIssueMessage({
  issue,
}: {
  readonly issue: WsConnectSettingsIssue | null;
}) {
  const m = useMessages();
  return issue ? (
    <p role="alert" className="wrap-anywhere text-sm text-destructive">
      {wsConnectIssueText(issue, m)}
    </p>
  ) : null;
}
