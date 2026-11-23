import type { WsConnectSettingsSession } from "@t3tools/client-runtime/relay";
import type { WsConnectActiveSession } from "@t3tools/contracts/wsConnectAuth";
import * as Clipboard from "expo-clipboard";
import { useGT } from "gt-react-native";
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
  const [showId, setShowId] = useState(false);
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  const request = useWsConnectRequest();

  async function load() {
    const result = await request.run(settings.listSessions);
    if (result.status === "ok") setSessions(result.value.sessions);
  }
  async function copyAccountId(id: string) {
    const result = await Clipboard.setStringAsync(id).catch(() => false);
    setCopied(result ? "copied" : "failed");
  }

  return (
    <WsConnectSection
      title={gt("Sessions")}
      actions={
        <>
          <Button
            size="compact"
            label={sessions ? gt("Refresh sessions") : gt("Show sessions")}
            loading={request.busy}
            onPress={() => void load()}
          />
          <WsConnectConfirmButton
            label={gt("Sign out everywhere")}
            title={gt("Sign out on all devices?")}
            description={gt(
              "This ends all of your WS Connect sessions, including this one, and removes the saved sign-in from this device.",
            )}
            disabled={request.busy}
            onConfirm={() => void request.run(settings.signOutEverywhere)}
          />
        </>
      }
    >
      <WsConnectIssueMessage issue={request.issue} />
      {sessions ? (
        <WsConnectPagedList
          items={sessions}
          renderItem={(session) => (
            <WsConnectRow key={session.sessionId}>
              <Text className="text-sm font-t3-semibold">
                {session.deviceLabel ?? gt("Unknown device")}
                {session.current ? <> · {gt("This device")}</> : null}
              </Text>
              <Text className="text-xs text-foreground-muted">
                {gt("Signed in {time}", {
                  time: session.createdAt ? wsConnectTime(session.createdAt) : gt("Unknown"),
                })}
              </Text>
              <Text className="text-xs text-foreground-muted">
                {gt("Expires {time}", { time: wsConnectTime(session.expiresAt) })}
              </Text>
            </WsConnectRow>
          )}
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
