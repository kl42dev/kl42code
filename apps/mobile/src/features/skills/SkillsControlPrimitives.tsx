import type { SkillsCapability } from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button, type ButtonProps } from "../../components/ui/Button";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { unavailableReasonLabel } from "./skillsReasonLabels";

export function SkillsActionButton(props: {
  readonly capability: SkillsCapability;
  readonly label: string;
  readonly tone?: ButtonProps["tone"];
  readonly accessibilityLabel?: string | undefined;
  readonly hideWhenNotApplicable?: boolean | undefined;
  readonly overrideDisabledReason?: string | undefined;
  readonly onPress: () => void;
}) {
  const {
    capability,
    label,
    tone = "secondary",
    accessibilityLabel,
    hideWhenNotApplicable,
    overrideDisabledReason,
  } = props;
  const gt = useGT();
  if (
    hideWhenNotApplicable &&
    !overrideDisabledReason &&
    !capability.enabled &&
    capability.reason === "not-applicable"
  ) {
    return null;
  }
  const reasonText =
    overrideDisabledReason ??
    (capability.enabled ? undefined : unavailableReasonLabel(capability.reason, gt));

  if (!reasonText) {
    return (
      <Button
        size="compact"
        tone={tone}
        accessibilityLabel={accessibilityLabel}
        label={label}
        onPress={props.onPress}
      />
    );
  }

  return (
    <View className="max-w-full gap-0.5">
      <Button
        size="compact"
        tone={tone}
        disabled
        accessibilityLabel={accessibilityLabel}
        accessibilityHint={reasonText}
        label={label}
        onPress={props.onPress}
      />
      <Text className="text-xs text-foreground-muted">{reasonText}</Text>
    </View>
  );
}

export function SkillsCapabilitySwitch(props: {
  readonly capability: SkillsCapability;
  readonly label: string;
  readonly value: boolean;
  readonly accessibilityLabel?: string | undefined;
  readonly onValueChange: (next: boolean) => void;
}) {
  const { capability, label, value, accessibilityLabel, onValueChange } = props;
  const gt = useGT();
  const reasonText = capability.enabled ? undefined : unavailableReasonLabel(capability.reason, gt);

  return (
    <View className="flex-row items-center justify-between gap-3 py-1">
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="text-sm text-foreground">{label}</Text>
        {reasonText ? <Text className="text-xs text-foreground-muted">{reasonText}</Text> : null}
      </View>
      <ThemedSwitch
        accessibilityLabel={accessibilityLabel ?? label}
        accessibilityHint={reasonText}
        value={value}
        disabled={!capability.enabled}
        onValueChange={onValueChange}
      />
    </View>
  );
}

export function SkillsRadioPill(props: {
  readonly label: string;
  readonly selected: boolean;
  readonly capability?: SkillsCapability | undefined;
  readonly disabled?: boolean | undefined;
  readonly pendingReason?: string | undefined;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const capDisabled = props.capability ? !props.capability.enabled : false;
  const disabled = Boolean(props.disabled || capDisabled);
  const reasonText =
    props.capability && !props.capability.enabled
      ? unavailableReasonLabel(props.capability.reason, gt)
      : props.disabled
        ? props.pendingReason
        : undefined;

  return (
    <View className="max-w-full gap-0.5">
      <Pressable
        accessibilityRole="radio"
        accessibilityLabel={props.label}
        accessibilityHint={reasonText}
        accessibilityState={{ selected: props.selected, checked: props.selected, disabled }}
        disabled={disabled}
        onPress={props.onPress}
        className={`min-h-[44px] min-w-[44px] justify-center rounded-full android:min-h-[48px] android:min-w-[48px] px-3.5 py-2 ${props.selected ? "bg-foreground" : disabled ? "bg-subtle-strong" : "bg-secondary"}`}
      >
        <Text
          className={`text-xs font-t3-medium ${props.selected ? "text-screen" : disabled ? "text-foreground-muted" : "text-secondary-foreground"}`}
        >
          {props.label}
        </Text>
      </Pressable>
      {reasonText ? <Text className="text-xs text-foreground-muted">{reasonText}</Text> : null}
    </View>
  );
}

/** Native equivalent of web's `inert` wrapper for reused legacy Package tools widgets. */
export function SkillsDisabledToolBoundary(props: {
  readonly disabled: boolean;
  readonly children: ReactNode;
}) {
  const { disabled, children } = props;
  return (
    <View
      pointerEvents={disabled ? "none" : "auto"}
      accessibilityElementsHidden={disabled}
      importantForAccessibility={disabled ? "no-hide-descendants" : "auto"}
      className={disabled ? "gap-3.5 opacity-50" : "gap-3.5"}
    >
      {children}
    </View>
  );
}
