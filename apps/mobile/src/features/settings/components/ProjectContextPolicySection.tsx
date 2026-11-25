import {
  convertContextPointUnit,
  describeContextPointParseError,
  describeContextPolicyValidationError,
  formatContextPointForInput,
  formatSavedContextPolicy,
  parseContextPointInput,
  projectContextPolicyFitPreviews,
  validateProjectContextPolicyDraft,
} from "@t3tools/client-runtime/state/threads";
import type { ContextPoint, ContextPolicy } from "@t3tools/contracts";
import { formatCount } from "@t3tools/shared/usageFormat";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Pressable, TextInput, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { ListRow } from "../../../components/ui/ListRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { SegmentedControl } from "../../../components/ui/SegmentedControl";
import type { SettingsCheckout } from "../settings-environment-filter.logic";
import type {
  MobileProjectContextPolicyState,
  MobileProjectContextPolicyWarningCheckout,
} from "../settings-scoped-server";
import { SettingsSection } from "./SettingsSection";

type ProjectPolicyMode = "defaults" | "threshold" | "off";

interface FieldError {
  readonly field: "at" | "backgroundAt";
  readonly message: string;
}

function stepProjectPoint(point: ContextPoint, direction: -1 | 1): ContextPoint {
  if (point.unit === "windowShare") {
    return {
      unit: "windowShare",
      basisPoints: Math.min(9_999, Math.max(1, point.basisPoints + direction * 100)),
    };
  }
  return {
    unit: "tokens",
    value: Math.max(1, point.value + direction * 5_000),
  };
}

function ProjectStepperRow(props: {
  readonly label: string;
  readonly value: string;
  readonly unit: ContextPoint["unit"];
  readonly disabled: boolean;
  readonly decreaseLabel: string;
  readonly increaseLabel: string;
  readonly onChangeText: (next: string) => void;
  readonly onStep: (direction: -1 | 1) => void;
  readonly errorMessage: string | null;
}) {
  return (
    <View className="gap-1.5">
      <Text className="font-t3-medium text-xs text-foreground">{props.label}</Text>
      <View className="flex-row items-center gap-2">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={props.decreaseLabel}
          accessibilityState={{ disabled: props.disabled }}
          disabled={props.disabled}
          onPress={() => props.onStep(-1)}
          className="min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-border bg-card active:opacity-70 android:min-h-[48px] android:min-w-[48px]"
        >
          <Text className="font-t3-semibold text-base text-foreground">-</Text>
        </Pressable>
        <TextInput
          accessibilityLabel={props.label}
          editable={!props.disabled}
          keyboardType={props.unit === "tokens" ? "number-pad" : "decimal-pad"}
          value={props.value}
          onChangeText={props.onChangeText}
          className="min-h-[44px] min-w-0 flex-1 rounded-xl border border-input-border bg-input px-3 text-base text-foreground tabular-nums android:min-h-[48px]"
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={props.increaseLabel}
          accessibilityState={{ disabled: props.disabled }}
          disabled={props.disabled}
          onPress={() => props.onStep(1)}
          className="min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-border bg-card active:opacity-70 android:min-h-[48px] android:min-w-[48px]"
        >
          <Text className="font-t3-semibold text-base text-foreground">+</Text>
        </Pressable>
      </View>
      {props.errorMessage !== null ? (
        <Text accessibilityLiveRegion="polite" className="text-xs text-danger-foreground">
          {props.errorMessage}
        </Text>
      ) : null}
    </View>
  );
}

function ProjectContextPolicyEditor(props: {
  readonly state: MobileProjectContextPolicyState;
  readonly disabled: boolean;
  readonly onSave: (policy: ContextPolicy | null) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const seed = props.state.isAggregate
    ? props.state.mixed
      ? undefined
      : props.state.effective
    : (props.state.effective ?? props.state.unstampedRaw);
  const initialMode: ProjectPolicyMode =
    seed?.mode === "off" ? "off" : seed?.mode === "threshold" ? "threshold" : "defaults";
  const initialAt: ContextPoint =
    seed?.mode === "threshold" ? seed.at : { unit: "windowShare", basisPoints: 8_000 };
  const initialBackground: ContextPoint | null =
    seed?.mode === "threshold" ? (seed.backgroundAt ?? null) : null;

  const [mode, setMode] = useState<ProjectPolicyMode>(initialMode);
  const [unit, setUnit] = useState<ContextPoint["unit"]>(initialAt.unit);
  const [atInput, setAtInput] = useState<string>(() => formatContextPointForInput(initialAt));
  const [backgroundEnabled, setBackgroundEnabled] = useState<boolean>(initialBackground !== null);
  const [backgroundInput, setBackgroundInput] = useState<string>(() =>
    initialBackground === null ? "" : formatContextPointForInput(initialBackground),
  );
  const [error, setError] = useState<FieldError | null>(null);

  const parsedAt = parseContextPointInput(unit, atInput);
  const parsedBackground = backgroundEnabled ? parseContextPointInput(unit, backgroundInput) : null;

  const previewPolicy: Extract<ContextPolicy, { readonly mode: "threshold" }> | null =
    mode === "threshold" && parsedAt.ok
      ? {
          mode: "threshold",
          at: parsedAt.point,
          ...(backgroundEnabled &&
          parsedBackground !== null &&
          parsedBackground.ok &&
          parsedBackground.point.unit === parsedAt.point.unit
            ? { backgroundAt: parsedBackground.point }
            : {}),
        }
      : null;
  const fitPreviews = previewPolicy === null ? [] : projectContextPolicyFitPreviews(previewPolicy);

  const handleUnitChange = (nextUnit: ContextPoint["unit"]) => {
    if (nextUnit === unit || props.disabled) return;
    setError(null);
    const baseAt = parsedAt.ok ? parsedAt.point : initialAt;
    setUnit(nextUnit);
    setAtInput(formatContextPointForInput(convertContextPointUnit(baseAt, nextUnit, 200_000)));
    if (backgroundEnabled) {
      const baseBg =
        parsedBackground !== null && parsedBackground.ok
          ? parsedBackground.point
          : baseAt.unit === "windowShare"
            ? {
                unit: "windowShare" as const,
                basisPoints: Math.max(1, Math.round(baseAt.basisPoints * 0.75)),
              }
            : { unit: "tokens" as const, value: Math.max(1, Math.round(baseAt.value * 0.75)) };
      setBackgroundInput(
        formatContextPointForInput(convertContextPointUnit(baseBg, nextUnit, 200_000)),
      );
    }
  };

  const handleStepAt = (direction: -1 | 1) => {
    setError(null);
    const current = parsedAt.ok ? parsedAt.point : initialAt;
    const stepped = stepProjectPoint(current, direction);
    setAtInput(formatContextPointForInput(stepped));
  };

  const handleStepBackground = (direction: -1 | 1) => {
    setError(null);
    const baseAt = parsedAt.ok ? parsedAt.point : initialAt;
    const current =
      parsedBackground !== null && parsedBackground.ok
        ? parsedBackground.point
        : baseAt.unit === "windowShare"
          ? {
              unit: "windowShare" as const,
              basisPoints: Math.max(1, Math.round(baseAt.basisPoints * 0.75)),
            }
          : { unit: "tokens" as const, value: Math.max(1, Math.round(baseAt.value * 0.75)) };
    const stepped = stepProjectPoint(current, direction);
    setBackgroundInput(formatContextPointForInput(stepped));
  };

  const handleToggleBackground = (enabled: boolean) => {
    setError(null);
    setBackgroundEnabled(enabled);
    if (enabled) {
      const baseAt = parsedAt.ok ? parsedAt.point : initialAt;
      const nextBg: ContextPoint =
        baseAt.unit === "windowShare"
          ? {
              unit: "windowShare",
              basisPoints: Math.max(
                1,
                Math.min(baseAt.basisPoints - 1, Math.round(baseAt.basisPoints * 0.75)),
              ),
            }
          : {
              unit: "tokens",
              value: Math.max(1, Math.min(baseAt.value - 1, Math.round(baseAt.value * 0.75))),
            };
      setBackgroundInput(formatContextPointForInput(nextBg));
    }
  };

  const handleSave = () => {
    setError(null);
    let next: ContextPolicy | null;
    if (mode === "defaults") {
      next = null;
    } else if (mode === "off") {
      next = { mode: "off" };
    } else {
      const atResult = parseContextPointInput(unit, atInput);
      if (!atResult.ok) {
        setError({
          field: "at",
          message: describeContextPointParseError(atResult.error, unit, resolve),
        });
        return;
      }
      let backgroundAt: ContextPoint | undefined;
      if (backgroundEnabled) {
        const bgResult = parseContextPointInput(unit, backgroundInput);
        if (!bgResult.ok) {
          setError({
            field: "backgroundAt",
            message: describeContextPointParseError(bgResult.error, unit, resolve),
          });
          return;
        }
        backgroundAt = bgResult.point;
      }
      next = {
        mode: "threshold",
        at: atResult.point,
        ...(backgroundAt === undefined ? {} : { backgroundAt }),
      };
    }
    const validation = validateProjectContextPolicyDraft(next);
    if (!validation.valid) {
      setError({
        field: validation.field,
        message: describeContextPolicyValidationError(validation.reason, resolve),
      });
      return;
    }
    props.onSave(next);
  };

  return (
    <View className="gap-3 px-4 py-3">
      <View className="gap-1.5">
        <Text className="font-t3-medium text-xs text-foreground-muted">{gt("Default mode")}</Text>
        <SegmentedControl
          variant="card"
          size="touch"
          disabled={props.disabled}
          options={[
            { value: "defaults" as const, label: gt("Provider defaults") },
            { value: "threshold" as const, label: gt("Custom threshold") },
            { value: "off" as const, label: gt("Off") },
          ]}
          selected={mode}
          onSelect={(next) => {
            if (props.disabled) return;
            setError(null);
            setMode(next);
          }}
        />
      </View>

      {mode === "threshold" ? (
        <View className="gap-3">
          <View className="gap-1.5">
            <Text className="font-t3-medium text-xs text-foreground-muted">{gt("Unit")}</Text>
            <SegmentedControl
              variant="card"
              size="touch"
              disabled={props.disabled}
              options={[
                { value: "windowShare" as const, label: gt("% of window") },
                { value: "tokens" as const, label: gt("Tokens") },
              ]}
              selected={unit}
              onSelect={handleUnitChange}
            />
          </View>

          <ProjectStepperRow
            label={
              unit === "windowShare" ? gt("Compact at (% of window)") : gt("Compact at (tokens)")
            }
            value={atInput}
            unit={unit}
            disabled={props.disabled}
            decreaseLabel={gt("Decrease project main compaction threshold")}
            increaseLabel={gt("Increase project main compaction threshold")}
            onChangeText={(text) => {
              setError(null);
              setAtInput(text);
            }}
            onStep={handleStepAt}
            errorMessage={error?.field === "at" ? error.message : null}
          />

          <View className="gap-2">
            <View className="flex-row flex-wrap items-center justify-between gap-2">
              <Text className="font-t3-medium text-xs text-foreground">
                {gt("Background compaction")}
              </Text>
              <Button
                size="default"
                tone="secondary"
                disabled={props.disabled}
                label={backgroundEnabled ? gt("Remove") : gt("Add")}
                onPress={() => handleToggleBackground(!backgroundEnabled)}
              />
            </View>
            {backgroundEnabled ? (
              <ProjectStepperRow
                label={
                  unit === "windowShare"
                    ? gt("Background compaction (% of window)")
                    : gt("Background compaction (tokens)")
                }
                value={backgroundInput}
                unit={unit}
                disabled={props.disabled}
                decreaseLabel={gt("Decrease project background compaction threshold")}
                increaseLabel={gt("Increase project background compaction threshold")}
                onChangeText={(text) => {
                  setError(null);
                  setBackgroundInput(text);
                }}
                onStep={handleStepBackground}
                errorMessage={error?.field === "backgroundAt" ? error.message : null}
              />
            ) : (
              <Text className="text-xs text-foreground-muted">
                {gt("Optional; only providers with a second background compaction point use it.")}
              </Text>
            )}
          </View>

          {fitPreviews.length > 0 ? (
            <View className="gap-1 rounded-xl bg-subtle px-3 py-2">
              <Text className="font-t3-medium text-xs text-foreground-muted">
                {gt(
                  "Example window fit (actual limits depend on each thread's provider and model)",
                )}
              </Text>
              {fitPreviews.map((preview) => {
                const windowLabel = formatCount(preview.windowTokens, locale);
                const atLabel =
                  preview.atTokens === undefined
                    ? gt("Unknown")
                    : formatCount(preview.atTokens, locale);
                const bgLabel =
                  preview.backgroundAtTokens === undefined
                    ? null
                    : formatCount(preview.backgroundAtTokens, locale);
                return (
                  <Text
                    key={preview.windowTokens}
                    className="text-xs text-foreground-muted tabular-nums"
                  >
                    {preview.exceedsWindow
                      ? gt("{window} window: {at} tokens (exceeds window, will be parked)", {
                          window: windowLabel,
                          at: atLabel,
                        })
                      : preview.collapsed && bgLabel !== null
                        ? gt(
                            "{window} window: {at} tokens / background {bg} (same count, will be parked)",
                            { window: windowLabel, at: atLabel, bg: bgLabel },
                          )
                        : bgLabel !== null
                          ? gt("{window} window: {at} tokens · background {bg} tokens", {
                              window: windowLabel,
                              at: atLabel,
                              bg: bgLabel,
                            })
                          : gt("{window} window: {at} tokens", {
                              window: windowLabel,
                              at: atLabel,
                            })}
                  </Text>
                );
              })}
            </View>
          ) : null}
        </View>
      ) : null}

      <View className="flex-row flex-wrap gap-2">
        <Button
          tone="primary"
          size="default"
          disabled={props.disabled}
          label={gt("Save project default")}
          onPress={handleSave}
        />
        {(
          props.state.isAggregate
            ? props.state.hasAnyEffective
            : props.state.hasAnyEffective || props.state.hasUnstampedRaw
        ) ? (
          <Button
            tone="secondary"
            size="default"
            disabled={props.disabled}
            label={gt("Reset to provider defaults")}
            onPress={() => props.onSave(null)}
          />
        ) : null}
      </View>
    </View>
  );
}

function announcePolite(message: string) {
  if (typeof AccessibilityInfo.announceForAccessibilityWithOptions === "function") {
    AccessibilityInfo.announceForAccessibilityWithOptions(message, { queue: true });
    return;
  }
  if (typeof AccessibilityInfo.announceForAccessibility === "function") {
    AccessibilityInfo.announceForAccessibility(message);
  }
}

export function ProjectContextPolicySection(props: {
  readonly scopeKey: string;
  readonly state: MobileProjectContextPolicyState;
  readonly warningCheckouts?: readonly MobileProjectContextPolicyWarningCheckout[];
  readonly disabled: boolean;
  readonly readOnly?: boolean;
  readonly onSave: (policy: ContextPolicy | null) => void;
  readonly onSelectCheckout?: (projectKey: string, checkout: SettingsCheckout) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const summary = props.state.mixed
    ? gt("Mixed across checkouts")
    : formatSavedContextPolicy(props.state.effective, locale, resolve);
  const committedKey = `${props.scopeKey}:${props.state.revision ?? "none"}:${summary}`;
  const previousCommittedRef = useRef<{
    readonly scopeKey: string;
    readonly key: string;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- speaks committed policy changes within the same scope without moving focus
  useEffect(() => {
    const previous = previousCommittedRef.current;
    previousCommittedRef.current = { scopeKey: props.scopeKey, key: committedKey };
    if (previous === null || previous.scopeKey !== props.scopeKey) return;
    if (previous.key !== committedKey) {
      announcePolite(gt("Default compaction policy updated: {summary}.", { summary }));
    }
  }, [committedKey, gt, props.scopeKey, summary]);

  if (!props.state.anySupported) return null;

  const editorKey = `${props.scopeKey}:${props.state.revision ?? "none"}:${JSON.stringify(props.state.effective ?? null)}:${JSON.stringify(props.state.unstampedRaw ?? null)}`;
  const warningCheckouts = props.warningCheckouts ?? [];
  const warningLabels =
    warningCheckouts.length > 0
      ? warningCheckouts.map((checkout) => checkout.label)
      : props.state.unstampedCheckoutLabels;

  return (
    <SettingsSection
      title={gt("Default compaction policy")}
      footer={gt(
        "Default for threads in this project. Whether a saved policy applies depends on each thread's provider, model, and version; threads can override or bypass it in the Agent inspector. Current: {summary}.",
        { summary },
      )}
    >
      {props.state.hasUnstampedRaw ? (
        <View className="border-b border-border bg-subtle-strong">
          <View className="px-4 py-2.5">
            <Text className="text-xs text-foreground">
              {props.state.isAggregate
                ? warningLabels.length > 0
                  ? gt(
                      "A checkout ({checkouts}) has a hand-edited context policy in settings without a revision, so threads ignore it. Saving here leaves it unchanged; select that checkout to review, activate, or clear it.",
                      { checkouts: warningLabels.join(", ") },
                    )
                  : gt(
                      "A checkout in this project has a hand-edited context policy in settings without a revision, so threads ignore it. Saving here leaves it unchanged; select that checkout to review, activate, or clear it.",
                    )
                : gt(
                    "This project has a hand-edited context policy in settings without a revision, so threads ignore it. Save below to activate it or reset to clear it.",
                  )}
            </Text>
          </View>
          {props.state.isAggregate && warningCheckouts.length > 0 ? (
            <View className="border-t border-border">
              {warningCheckouts.map((checkout, index) => (
                <View
                  key={`${checkout.environmentId}:${checkout.projectId}`}
                  className={index > 0 ? "border-t border-border-subtle" : undefined}
                >
                  {checkout.openable && props.onSelectCheckout ? (
                    <ListRow
                      icon="folder"
                      label={checkout.label}
                      description={gt("Open checkout settings")}
                      onPress={() =>
                        props.onSelectCheckout?.(checkout.projectKey, {
                          environmentId: checkout.environmentId,
                          projectId: checkout.projectId,
                        })
                      }
                    />
                  ) : (
                    <View accessible accessibilityLabel={`${checkout.label}, ${gt("Offline")}`}>
                      <ListRowLayout
                        icon="folder"
                        label={checkout.label}
                        description={gt("Offline")}
                        disabled
                      />
                    </View>
                  )}
                </View>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
      {!props.state.allSupported ? (
        <View className="border-b border-border px-4 py-2">
          <Text className="text-xs text-foreground-muted">
            {gt(
              "Some checkouts in this project run an older server that does not support project context policies; changes apply only to updated environments.",
            )}
          </Text>
        </View>
      ) : null}
      {props.readOnly || props.state.writableCount === 0 ? (
        <View className="flex-row items-start justify-between gap-3 px-4 py-3">
          <Text className="text-sm text-foreground-muted">{gt("Saved policy")}</Text>
          <Text className="min-w-0 flex-1 text-right text-sm text-foreground tabular-nums">
            {summary}
          </Text>
        </View>
      ) : (
        <ProjectContextPolicyEditor
          key={editorKey}
          state={props.state}
          disabled={props.disabled}
          onSave={props.onSave}
        />
      )}
    </SettingsSection>
  );
}
