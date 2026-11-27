import { Button } from "../../../components/ui/Button";
import { AppText as Text } from "../../../components/ui/AppText";
import { SecretTextInput } from "../../../components/ui/SecretTextInput";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

// Matches the server's redaction marker; never submit it as a replacement token.
const SECRET_REDACTED = "\u2022\u2022\u2022\u2022\u2022\u2022";

export function WsurfPairingTokenField(props: {
  readonly configured: boolean;
  readonly provider?: string | undefined;
  readonly hasAnyToken: boolean;
  readonly mixed: boolean;
  readonly managedReason?: string | undefined;
  readonly disabled: boolean;
  readonly onSave: (token: string) => void;
  readonly onClear: () => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState("");
  const trimmed = draft.trim();
  const canSave = !props.disabled && trimmed.length > 0 && trimmed !== SECRET_REDACTED;
  const baseSubtitle = props.mixed
    ? gt("Mixed across selected environments. Set a token for all selected environments, or clear.")
    : props.provider !== undefined
      ? gt("Stored via secret provider {provider}. Enter a new value to replace it, or clear.", {
          provider: props.provider,
        })
      : props.configured
        ? gt("Stored on the server. Socket path can be customized from desktop or web.")
        : gt(
            "Paste the pairing token from WSurf. Socket path can be customized from desktop or web.",
          );
  const subtitle =
    props.managedReason === undefined
      ? baseSubtitle
      : gt("{subtitle} {reason}", { subtitle: baseSubtitle, reason: props.managedReason });

  const submit = (raw: string) => {
    const next = raw.trim();
    if (props.disabled || next.length === 0 || next === SECRET_REDACTED) return;
    props.onSave(next);
    setDraft("");
  };

  return (
    <View className="gap-3 border-t border-border-subtle px-4 py-3">
      <View className="gap-1">
        <Text className="text-base font-t3-medium text-foreground">
          {gt("WSurf pairing token")}
        </Text>
        <Text className="text-sm text-foreground-muted">{subtitle}</Text>
      </View>
      <SecretTextInput
        accessibilityLabel={gt("WSurf pairing token")}
        placeholder={
          props.mixed
            ? gt("Mixed")
            : props.configured
              ? gt("Saved. Enter a new value to replace it")
              : gt("Paste pairing token from WSurf")
        }
        value={draft}
        onChangeText={setDraft}
        onSubmitEditing={submit}
        editable={!props.disabled}
      />
      <View className="flex-row flex-wrap justify-end gap-2">
        {props.hasAnyToken ? (
          <Button
            label={gt("Clear")}
            tone="secondary"
            size="compact"
            disabled={props.disabled}
            onPress={() => {
              setDraft("");
              props.onClear();
            }}
          />
        ) : null}
        <Button
          label={
            props.configured && !props.mixed
              ? gt("Replace", { $context: "verb, replaces a saved credential" })
              : gt("Save")
          }
          tone="primary"
          size="compact"
          disabled={!canSave}
          onPress={() => submit(draft)}
        />
      </View>
    </View>
  );
}
