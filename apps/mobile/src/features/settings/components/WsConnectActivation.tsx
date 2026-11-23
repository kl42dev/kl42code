import type {
  WsConnectSessionController,
  WsConnectSettingsIssue,
} from "@t3tools/client-runtime/relay";
import { WS_CONNECT_PASSWORD_MAX_BYTES } from "@t3tools/contracts/wsConnectAuth";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { useAppActive } from "../../../lib/appState";
import { WsConnectIssueMessage, WsConnectSheet } from "./WsConnectSettingsParts";

export function WsConnectActivation({
  controller,
  disabled,
  deviceLabel,
}: {
  readonly controller: WsConnectSessionController;
  readonly disabled: boolean;
  readonly deviceLabel: string;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="compact"
        label={gt("Use an invitation code")}
        disabled={disabled}
        onPress={() => setOpen(true)}
      />
      {open ? (
        <ActivationForm
          controller={controller}
          deviceLabel={deviceLabel}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

function ActivationForm({
  controller,
  deviceLabel,
  onClose,
}: {
  readonly controller: WsConnectSessionController;
  readonly deviceLabel: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const appActive = useAppActive();
  const [ticket, setTicket] = useState<string | null>(null);
  const [credential, setCredential] = useState("");
  const [issue, setIssue] = useState<WsConnectSettingsIssue | null>(null);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const request = useRef<AbortController | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel the credential request when the sheet unmounts.
  useEffect(() => () => request.current?.abort(), []);
  const waitSeconds = issue?.retryAfterSeconds;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Respect the relay's Retry-After window.
  useEffect(() => {
    if (!waiting || waitSeconds === undefined) return;
    const timer = setTimeout(() => setWaiting(false), waitSeconds * 1000);
    return () => clearTimeout(timer);
  }, [waiting, waitSeconds]);

  async function submit() {
    if (request.current || waiting || !credential) return;
    const attempt = new AbortController();
    request.current = attempt;
    setBusy(true);
    setIssue(null);
    setCredential("");
    const result = ticket
      ? await controller.completeActivation(
          ticket,
          { newPassword: credential, deviceLabel },
          attempt.signal,
        )
      : await controller.redeemInvitation(credential, attempt.signal);
    request.current = null;
    if (attempt.signal.aborted) return;
    setBusy(false);
    if (result.status === "ok" && result.value) setTicket(result.value.ticket);
    if (result.status === "error") {
      setIssue(result.issue);
      setWaiting(result.issue.retryAfterSeconds !== undefined);
    }
  }

  const label = ticket ? gt("New password") : gt("Invitation code");
  return (
    <WsConnectSheet
      title={ticket ? gt("Choose a password") : gt("Use an invitation code")}
      onClose={onClose}
      coverContents={!appActive}
    >
      <Text className="text-sm text-foreground-muted">
        {ticket
          ? gt("Choose a password with at least 12 characters.")
          : gt(
              "Enter the code your administrator gave you to activate your account or reset your password.",
            )}
      </Text>
      <View className="gap-1">
        <Text className="text-sm">{label}</Text>
        <AppTextInput
          key={ticket ? "password" : "invitation"}
          accessibilityLabel={label}
          autoComplete="off"
          importantForAutofill="no"
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry
          maxLength={ticket ? WS_CONNECT_PASSWORD_MAX_BYTES : 128}
          value={credential}
          editable={!busy && !waiting}
          onChangeText={setCredential}
          onSubmitEditing={() => void submit()}
        />
      </View>
      <WsConnectIssueMessage issue={issue} />
      <View className="flex-row flex-wrap gap-2">
        {ticket ? (
          <Button
            label={gt("Use another code")}
            disabled={busy || waiting}
            onPress={() => {
              setCredential("");
              setIssue(null);
              setTicket(null);
            }}
          />
        ) : null}
        <Button
          tone="primary"
          label={ticket ? gt("Save password and sign in") : gt("Continue")}
          disabled={waiting || !credential}
          loading={busy}
          onPress={() => void submit()}
        />
      </View>
    </WsConnectSheet>
  );
}
