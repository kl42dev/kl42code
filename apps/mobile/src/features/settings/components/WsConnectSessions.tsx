import {
  wsConnectSessionsView,
  type WsConnectSessionsProps,
  type WsConnectSessionList,
} from "@t3tools/client-runtime/relay";
import * as Clipboard from "expo-clipboard";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import {
  useWsConnectRequest,
  WsConnectConfirmButton,
  WsConnectIssueMessage,
  WsConnectPagedList,
  WsConnectRow,
  WsConnectSection,
} from "./WsConnectSettingsParts";

export function WsConnectSessions(props: WsConnectSessionsProps) {
  const { accountId } = props;
  const gt = useGT();
  const [sessions, setSessions] = useState<WsConnectSessionList>(null);
  const [showId, setShowId] = useState(false);
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  const { busy, issue, run } = useWsConnectRequest();

  const view = wsConnectSessionsView(props, sessions, setSessions, run, useMessages());

  async function copyAccountId(id: string) {
    const result = await Clipboard.setStringAsync(id).catch(() => false);
    setCopied(result ? "copied" : "failed");
  }

  const showSessions = (
    <Button size="compact" label={view.loadLabel} loading={busy} onPress={view.load} />
  );
  if (view.collapsed)
    return (
      <>
        {showSessions}
        <WsConnectIssueMessage issue={issue} />
      </>
    );

  return (
    <WsConnectSection
      title={view.title}
      actions={
        <>
          {showSessions}
          {view.confirmAll ? <WsConnectConfirmButton {...view.confirmAll} disabled={busy} /> : null}
          {view.close ? (
            <Button size="compact" label={gt("Close")} disabled={busy} onPress={view.close} />
          ) : null}
        </>
      }
    >
      <WsConnectIssueMessage issue={issue} />
      {view.emptyMessage ? <Text className="text-sm">{view.emptyMessage}</Text> : null}
      {sessions ? (
        <WsConnectPagedList
          items={sessions}
          renderItem={(session) => {
            const { device, signedIn, expiry, confirm } = view.row(session);
            return (
              <WsConnectRow key={session.sessionId}>
                <Text className="text-sm font-t3-semibold">{device}</Text>
                {signedIn ? (
                  <Text className="text-xs text-foreground-muted">{signedIn}</Text>
                ) : null}
                <Text className="text-xs text-foreground-muted">{expiry}</Text>

                {confirm ? <WsConnectConfirmButton {...confirm} disabled={busy} /> : null}
              </WsConnectRow>
            );
          }}
        />
      ) : null}
      {sessions && accountId ? (
        <View className="gap-2">
          <Button
            size="compact"
            label={showId ? gt("Hide account ID") : gt("Show account ID")}
            onPress={() => {
              setShowId(!showId);
              setCopied(null);
            }}
          />
          {showId ? (
            <>
              <Text selectable className="text-sm text-foreground-muted">
                {accountId}
              </Text>
              <Button
                size="compact"
                label={gt("Copy account ID")}
                onPress={() => void copyAccountId(accountId)}
              />
              {copied ? (
                <Text accessibilityLiveRegion="polite" className="text-sm">
                  {copied === "copied" ? gt("Copied") : gt("Could not copy the account ID.")}
                </Text>
              ) : null}
            </>
          ) : null}
        </View>
      ) : null}
    </WsConnectSection>
  );
}
