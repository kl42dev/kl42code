import { gatewayKeyLabel, takeGatewayKey } from "@t3tools/client-runtime/model-gateway-settings";
import { useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { AppState, View } from "react-native";
import { ControlPill } from "../../../components/ui/ControlPill";
import { SecretTextInput } from "../../../components/ui/SecretTextInput";
import { isAppActive, useAppActive } from "../../../lib/appState";

export function GatewayKeyField({
  actionLabel,
  disabled,
  required,
  onSubmit,
  onInvalid,
}: {
  readonly actionLabel: string;
  readonly disabled: boolean;
  readonly required: boolean;
  readonly onSubmit: (
    key: Exclude<ReturnType<typeof takeGatewayKey>, { error: string }>["key"],
  ) => void;
  readonly onInvalid: (error: string) => void;
}) {
  const m = useMessages();
  const active = useAppActive();
  const [value, setValue] = useState("");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears drafts on every inactive event, even if the app resumes before React renders
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") setValue("");
    });
    return () => subscription.remove();
  }, []);

  function submit(text: string) {
    if (disabled || !isAppActive()) return;
    const submission = takeGatewayKey(text, () => setValue(""), required);
    if ("error" in submission) onInvalid(submission.error);
    else onSubmit(submission.key);
  }

  if (!active) {
    return (
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        className="min-h-13.5 rounded-2xl bg-grouped-card"
        testID="gateway-key-cover"
      />
    );
  }

  return (
    <View className="gap-2">
      <SecretTextInput
        accessibilityLabel={m(gatewayKeyLabel)}
        placeholder={m(gatewayKeyLabel)}
        value={value}
        onChangeText={(text) => {
          if (isAppActive() && !disabled) setValue(text);
        }}
        onSubmitEditing={submit}
        editable={!disabled}
      />
      <View className="flex-row flex-wrap justify-end">
        <ControlPill
          variant="primary"
          label={actionLabel}
          disabled={disabled}
          onPress={() => submit(value)}
        />
      </View>
    </View>
  );
}
