import {
  contextPolicyBoundsForScale,
  convertContextPointUnit,
  CUSTOM_THRESHOLD_SWITCH_HELP,
  describeContextPointParseError,
  describeContextPolicyValidationError,
  formatContextPointForInput,
  parseContextPointInput,
  validateThreadContextPolicyDraft,
  type AgentPanelContextPolicy,
  type ContextPolicyScaleBounds,
  type PresentedContextPolicy,
} from "@t3tools/client-runtime/state/threads";
import {
  CommandId,
  resolveContextPoint,
  type ContextPoint,
  type ThreadContextPolicy,
} from "@t3tools/contracts";
import { formatCount } from "@t3tools/shared/usageFormat";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Pressable, TextInput, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { uuidv4 } from "../../lib/uuid";
import type { SaveMobileContextPolicyResult } from "./agentPanel.logic";

type EditorMode = "defaults" | "threshold" | "off";

interface MobileFieldError {
  readonly field: "mode" | "at" | "backgroundAt" | "form";
  readonly message: string;
}

function defaultThresholdPoint(
  policy: AgentPanelContextPolicy,
  bounds: ContextPolicyScaleBounds | null,
): ContextPoint {
  if (policy.effectivePolicy?.mode === "threshold") return policy.effectivePolicy.at;
  if (policy.projectDefault?.mode === "threshold") return policy.projectDefault.at;
  const targetBp = bounds
    ? Math.min(bounds.maxBasisPoints, Math.max(bounds.minBasisPoints, 8_000))
    : 8_000;
  return { unit: "windowShare", basisPoints: targetBp };
}

function defaultBackgroundPoint(
  at: ContextPoint,
  bounds: ContextPolicyScaleBounds | null,
): ContextPoint {
  if (at.unit === "windowShare") {
    const minBp = bounds?.minBasisPoints ?? 1;
    const candidate = Math.max(
      minBp,
      Math.min(at.basisPoints - 1, Math.round(at.basisPoints * 0.75)),
    );
    return { unit: "windowShare", basisPoints: Math.max(1, candidate) };
  }
  const minTokens = bounds?.minTokens ?? 1;
  const candidate = Math.max(minTokens, Math.min(at.value - 1, Math.round(at.value * 0.75)));
  return { unit: "tokens", value: Math.max(1, candidate) };
}

function pointNumericValue(point: ContextPoint): number {
  return point.unit === "tokens" ? point.value : point.basisPoints;
}

function stepContextPoint(input: {
  readonly point: ContextPoint;
  readonly direction: -1 | 1;
  readonly windowTokens: number | undefined;
  readonly bounds: ContextPolicyScaleBounds | null;
  readonly minOverride?: number;
  readonly maxOverride?: number;
}): ContextPoint {
  const { point, direction, windowTokens, bounds, minOverride, maxOverride } = input;
  if (point.unit === "windowShare") {
    const min = Math.max(1, bounds?.minBasisPoints ?? 1, minOverride ?? 1);
    const max = Math.min(9_999, bounds?.maxBasisPoints ?? 9_999, maxOverride ?? 9_999);
    const safeMax = Math.max(min, max);
    return {
      unit: "windowShare",
      basisPoints: Math.min(safeMax, Math.max(min, point.basisPoints + direction * 100)),
    };
  }
  const step =
    windowTokens !== undefined && windowTokens > 0
      ? Math.max(500, Math.round(windowTokens / 100))
      : 5_000;
  const min = Math.max(1, bounds?.minTokens ?? 1, minOverride ?? 1);
  const max = Math.min(
    Number.MAX_SAFE_INTEGER,
    bounds?.maxTokens ?? Number.MAX_SAFE_INTEGER,
    maxOverride ?? Number.MAX_SAFE_INTEGER,
  );
  const safeMax = Math.max(min, max);
  return {
    unit: "tokens",
    value: Math.min(safeMax, Math.max(min, point.value + direction * step)),
  };
}

function StepperInputRow(props: {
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

function MobileContextPolicyEditor(props: {
  readonly policy: AgentPanelContextPolicy;
  readonly saving: boolean;
  readonly serverError: MobileFieldError | null;
  readonly onClearServerError: () => void;
  readonly onSubmit: (next: ThreadContextPolicy | null) => Promise<void>;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const { policy } = props;
  const scaleWindowTokens = policy.editable.scaleWindowTokens;
  const scaleBounds =
    scaleWindowTokens === undefined
      ? null
      : contextPolicyBoundsForScale(policy.capability, scaleWindowTokens);

  const initialMode: EditorMode =
    policy.effectivePolicy?.mode === "off" && policy.editable.canSaveOff
      ? "off"
      : policy.effectivePolicy?.mode === "threshold" && policy.editable.canSaveThreshold
        ? "threshold"
        : "defaults";
  const initialAt = defaultThresholdPoint(policy, scaleBounds);
  const initialBackground =
    policy.editable.supportsBackground && policy.effectivePolicy?.mode === "threshold"
      ? (policy.effectivePolicy.backgroundAt ?? null)
      : null;

  const [mode, setMode] = useState<EditorMode>(initialMode);
  const [unit, setUnit] = useState<ContextPoint["unit"]>(initialAt.unit);
  const [atInput, setAtInput] = useState<string>(() => formatContextPointForInput(initialAt));
  const [backgroundEnabled, setBackgroundEnabled] = useState<boolean>(initialBackground !== null);
  const [backgroundInput, setBackgroundInput] = useState<string>(() =>
    initialBackground === null ? "" : formatContextPointForInput(initialBackground),
  );
  const [validationError, setValidationError] = useState<MobileFieldError | null>(null);

  const parsedAt = parseContextPointInput(unit, atInput);
  const parsedBackground = backgroundEnabled ? parseContextPointInput(unit, backgroundInput) : null;
  const activeError = validationError ?? props.serverError;
  const showModeField = !policy.editable.showCustomThresholdSwitch;
  const showAtField = mode === "threshold";
  const showBackgroundField =
    mode === "threshold" && policy.editable.supportsBackground && backgroundEnabled;
  const errorField: MobileFieldError["field"] | null =
    activeError === null
      ? null
      : activeError.field === "backgroundAt" && !showBackgroundField
        ? "form"
        : activeError.field === "at" && !showAtField
          ? "form"
          : activeError.field === "mode" && !showModeField
            ? "form"
            : activeError.field;

  const clearErrors = () => {
    setValidationError(null);
    props.onClearServerError();
  };

  const handleUnitChange = (nextUnit: ContextPoint["unit"]) => {
    if (nextUnit === unit || props.saving) return;
    clearErrors();
    const baseAt = parsedAt.ok ? parsedAt.point : initialAt;
    setUnit(nextUnit);
    setAtInput(
      formatContextPointForInput(convertContextPointUnit(baseAt, nextUnit, scaleWindowTokens)),
    );
    if (backgroundEnabled) {
      const baseBg =
        parsedBackground !== null && parsedBackground.ok
          ? parsedBackground.point
          : defaultBackgroundPoint(baseAt, scaleBounds);
      setBackgroundInput(
        formatContextPointForInput(convertContextPointUnit(baseBg, nextUnit, scaleWindowTokens)),
      );
    }
  };

  const handleStepAt = (direction: -1 | 1) => {
    clearErrors();
    const current = parsedAt.ok ? parsedAt.point : defaultThresholdPoint(policy, scaleBounds);
    const minOverride =
      backgroundEnabled && parsedBackground !== null && parsedBackground.ok
        ? pointNumericValue(parsedBackground.point) + 1
        : undefined;
    const next = stepContextPoint({
      point: current,
      direction,
      windowTokens: scaleWindowTokens,
      bounds: scaleBounds,
      ...(minOverride === undefined ? {} : { minOverride }),
    });
    setAtInput(formatContextPointForInput(next));
  };

  const handleStepBackground = (direction: -1 | 1) => {
    clearErrors();
    const baseAt = parsedAt.ok ? parsedAt.point : defaultThresholdPoint(policy, scaleBounds);
    const current =
      parsedBackground !== null && parsedBackground.ok
        ? parsedBackground.point
        : defaultBackgroundPoint(baseAt, scaleBounds);
    const next = stepContextPoint({
      point: current,
      direction,
      windowTokens: scaleWindowTokens,
      bounds: scaleBounds,
      maxOverride: pointNumericValue(baseAt) - 1,
    });
    setBackgroundInput(formatContextPointForInput(next));
  };

  const handleToggleBackground = (enabled: boolean) => {
    clearErrors();
    setBackgroundEnabled(enabled);
    if (enabled) {
      const baseAt = parsedAt.ok ? parsedAt.point : defaultThresholdPoint(policy, scaleBounds);
      setBackgroundInput(formatContextPointForInput(defaultBackgroundPoint(baseAt, scaleBounds)));
    }
  };

  const handleApply = async () => {
    clearErrors();
    let payload: ThreadContextPolicy | null;
    if (mode === "defaults") {
      payload = { mode: "providerDefaults" };
    } else if (mode === "off") {
      payload = { mode: "off" };
    } else {
      const atResult = parseContextPointInput(unit, atInput);
      if (!atResult.ok) {
        setValidationError({
          field: "at",
          message: describeContextPointParseError(atResult.error, unit, resolve),
        });
        return;
      }
      let backgroundAt: ContextPoint | undefined;
      if (policy.editable.supportsBackground && backgroundEnabled) {
        const bgResult = parseContextPointInput(unit, backgroundInput);
        if (!bgResult.ok) {
          setValidationError({
            field: "backgroundAt",
            message: describeContextPointParseError(bgResult.error, unit, resolve),
          });
          return;
        }
        backgroundAt = bgResult.point;
      }
      payload = {
        mode: "threshold",
        at: atResult.point,
        ...(backgroundAt === undefined ? {} : { backgroundAt }),
      };
    }

    const validation = validateThreadContextPolicyDraft({
      policy: payload,
      capability: policy.capability,
      windowTokens: policy.editable.qualifiedWindowTokens,
      sessionQualified: policy.editable.sessionQualified,
    });
    if (!validation.valid) {
      setValidationError({
        field: validation.field,
        message: describeContextPolicyValidationError(
          validation.reason,
          resolve,
          {
            ...policy.editable.limits,
            ...(policy.editable.qualifiedWindowTokens === undefined
              ? {}
              : { windowTokens: policy.editable.qualifiedWindowTokens }),
          },
          locale,
        ),
      });
      return;
    }
    await props.onSubmit(payload);
  };

  const modeOptions: Array<{ readonly value: EditorMode; readonly label: string }> = [
    { value: "defaults", label: gt("Provider defaults") },
    ...(policy.editable.canSaveThreshold
      ? [{ value: "threshold" as const, label: gt("Custom threshold") }]
      : []),
    ...(policy.editable.canSaveOff ? [{ value: "off" as const, label: gt("Off") }] : []),
  ];

  const previewAtTokens =
    mode === "threshold" && parsedAt.ok && scaleWindowTokens !== undefined
      ? resolveContextPoint(parsedAt.point, scaleWindowTokens)
      : undefined;

  return (
    <View className="gap-3 rounded-xl border border-border bg-card p-3">
      {policy.editable.showCustomThresholdSwitch ? (
        <View className="gap-1.5">
          <View className="flex-row items-center justify-between gap-3">
            <Text className="min-w-0 flex-1 font-t3-medium text-sm text-foreground">
              {gt("Custom threshold")}
            </Text>
            <ThemedSwitch
              accessibilityLabel={gt("Custom threshold")}
              disabled={props.saving}
              value={mode === "threshold"}
              onValueChange={(checked) => {
                clearErrors();
                setMode(checked ? "threshold" : "defaults");
              }}
            />
          </View>
          <Text className="text-xs text-foreground-muted">
            {resolve(CUSTOM_THRESHOLD_SWITCH_HELP)}
          </Text>
        </View>
      ) : (
        <View className="gap-1.5">
          <Text className="font-t3-medium text-xs text-foreground-muted">{gt("Policy mode")}</Text>
          <SegmentedControl
            variant="card"
            size="touch"
            disabled={props.saving}
            options={modeOptions}
            selected={mode}
            onSelect={(next) => {
              if (props.saving) return;
              clearErrors();
              setMode(next);
            }}
          />
          {errorField === "mode" && activeError !== null ? (
            <Text accessibilityLiveRegion="polite" className="text-xs text-danger-foreground">
              {activeError.message}
            </Text>
          ) : null}
        </View>
      )}

      {mode === "threshold" ? (
        <View className="gap-3">
          <View className="gap-1.5">
            <Text className="font-t3-medium text-xs text-foreground-muted">{gt("Unit")}</Text>
            <SegmentedControl
              variant="card"
              size="touch"
              disabled={props.saving}
              options={[
                { value: "windowShare" as const, label: gt("% of window") },
                { value: "tokens" as const, label: gt("Tokens") },
              ]}
              selected={unit}
              onSelect={handleUnitChange}
            />
          </View>

          <StepperInputRow
            label={
              unit === "windowShare" ? gt("Compact at (% of window)") : gt("Compact at (tokens)")
            }
            value={atInput}
            unit={unit}
            disabled={props.saving}
            decreaseLabel={gt("Decrease main compaction threshold")}
            increaseLabel={gt("Increase main compaction threshold")}
            onChangeText={(text) => {
              clearErrors();
              setAtInput(text);
            }}
            onStep={handleStepAt}
            errorMessage={errorField === "at" && activeError !== null ? activeError.message : null}
          />

          {policy.editable.supportsBackground ? (
            <View className="gap-2">
              <View className="flex-row flex-wrap items-center justify-between gap-2">
                <Text className="font-t3-medium text-xs text-foreground">
                  {gt("Background compaction")}
                </Text>
                <Button
                  size="default"
                  tone="secondary"
                  disabled={props.saving}
                  label={backgroundEnabled ? gt("Remove") : gt("Add")}
                  onPress={() => handleToggleBackground(!backgroundEnabled)}
                />
              </View>
              {backgroundEnabled ? (
                <StepperInputRow
                  label={
                    unit === "windowShare"
                      ? gt("Background compaction (% of window)")
                      : gt("Background compaction (tokens)")
                  }
                  value={backgroundInput}
                  unit={unit}
                  disabled={props.saving}
                  decreaseLabel={gt("Decrease background compaction threshold")}
                  increaseLabel={gt("Increase background compaction threshold")}
                  onChangeText={(text) => {
                    clearErrors();
                    setBackgroundInput(text);
                  }}
                  onStep={handleStepBackground}
                  errorMessage={
                    errorField === "backgroundAt" && activeError !== null
                      ? activeError.message
                      : null
                  }
                />
              ) : null}
            </View>
          ) : null}

          {previewAtTokens !== undefined && scaleWindowTokens !== undefined ? (
            <Text className="text-xs text-foreground-muted tabular-nums">
              {gt("Preview: {at} of {window} tokens (not applied until confirmed by the server).", {
                at: formatCount(previewAtTokens, locale),
                window: formatCount(scaleWindowTokens, locale),
              })}
            </Text>
          ) : (
            <Text className="text-xs text-foreground-muted">
              {gt(
                "Window size is unknown; the saved threshold will be checked once the target session reports its window.",
              )}
            </Text>
          )}
        </View>
      ) : null}

      {errorField === "form" && activeError !== null ? (
        <Text accessibilityLiveRegion="polite" className="text-xs text-danger-foreground">
          {activeError.message}
        </Text>
      ) : null}

      <View className="flex-row flex-wrap gap-2">
        <Button
          tone="primary"
          size="default"
          label={props.saving ? gt("Saving…") : gt("Apply")}
          loading={props.saving}
          onPress={() => void handleApply()}
        />
        <Button
          tone="secondary"
          size="default"
          label={gt("Cancel")}
          disabled={props.saving}
          onPress={props.onCancel}
        />
        {policy.canResetToProject ? (
          <Button
            tone="secondary"
            size="default"
            label={
              policy.projectDefault !== undefined
                ? gt("Use project default")
                : gt("Reset to defaults")
            }
            disabled={props.saving}
            onPress={() => void props.onSubmit(null)}
          />
        ) : null}
        {policy.canBypassToProviderDefaults && mode !== "defaults" ? (
          <Button
            tone="secondary"
            size="default"
            label={gt("Use provider defaults")}
            disabled={props.saving}
            onPress={() => void props.onSubmit({ mode: "providerDefaults" })}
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

function fieldForServerError(message: string): MobileFieldError["field"] {
  const lower = message.toLowerCase();
  if (lower.includes("background")) return "backgroundAt";
  if (lower.includes("threshold") || lower.includes("range") || lower.includes("token"))
    return "at";
  return "form";
}

export function MobileContextPolicySection(props: {
  readonly policy: AgentPanelContextPolicy;
  readonly presented: PresentedContextPolicy;
  readonly canEdit: boolean;
  readonly onSave?: (
    contextPolicy: ThreadContextPolicy | null,
    commandId: CommandId,
  ) => Promise<SaveMobileContextPolicyResult>;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [serverError, setServerError] = useState<MobileFieldError | null>(null);
  const pendingCommandRef = useRef<{
    readonly payloadKey: string;
    readonly commandId: CommandId;
  } | null>(null);

  const { policy, presented } = props;
  const previousStatusRef = useRef<string | null>(null);
  const statusAnnouncement =
    presented.statusDetail === null
      ? presented.badgeLabel
      : `${presented.badgeLabel}. ${presented.statusDetail}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- speaks committed status changes through the platform screen reader without moving focus
  useEffect(() => {
    if (previousStatusRef.current === null) {
      previousStatusRef.current = statusAnnouncement;
      return;
    }
    if (previousStatusRef.current !== statusAnnouncement) {
      previousStatusRef.current = statusAnnouncement;
      announcePolite(statusAnnouncement);
    }
  }, [statusAnnouncement]);

  const canOpenEditor =
    props.canEdit &&
    props.onSave !== undefined &&
    (policy.editable.canSaveThreshold || policy.editable.canSaveOff);
  const canQuickReset =
    props.canEdit && props.onSave !== undefined && !canOpenEditor && policy.canResetToProject;
  const canQuickBypass =
    props.canEdit &&
    props.onSave !== undefined &&
    !canOpenEditor &&
    policy.canBypassToProviderDefaults;

  const submitPolicy = async (next: ThreadContextPolicy | null) => {
    if (!props.onSave || saving) return;
    const payloadKey = JSON.stringify(next);
    const commandId =
      pendingCommandRef.current?.payloadKey === payloadKey
        ? pendingCommandRef.current.commandId
        : CommandId.make(uuidv4());
    pendingCommandRef.current = { payloadKey, commandId };
    setSaving(true);
    setServerError(null);
    const result = await props.onSave(next, commandId);
    setSaving(false);
    if (result.ok) {
      pendingCommandRef.current = null;
      setExpanded(false);
      announcePolite(gt("Compaction policy saved."));
      return;
    }
    if (result.cancelled) {
      pendingCommandRef.current = null;
      return;
    }
    if (result.outcome !== "unknown") {
      pendingCommandRef.current = null;
    }
    setServerError({
      field: fieldForServerError(result.message),
      message: result.message,
    });
  };

  const badgeContainerClass =
    presented.badgeTone === "applied"
      ? "rounded-full bg-primary px-2 py-0.5"
      : presented.badgeTone === "error"
        ? "rounded-full bg-danger px-2 py-0.5"
        : presented.badgeTone === "warning"
          ? "rounded-full bg-subtle-strong px-2 py-0.5"
          : "rounded-full bg-subtle px-2 py-0.5";
  const badgeTextClass =
    presented.badgeTone === "applied"
      ? "font-t3-medium text-xs text-primary-foreground"
      : presented.badgeTone === "error"
        ? "font-t3-medium text-xs text-danger-foreground"
        : "font-t3-medium text-xs text-foreground-muted";

  const notes = [
    presented.activeAppliedNote,
    presented.divergenceNote,
    presented.claudeIdleCompactionNote,
    presented.backgroundIgnoredNote,
    presented.nativeMayCompactEarlierNote,
    presented.timingNote,
    presented.cannotEditNote,
  ].filter((note): note is string => note !== null);

  const editorKey = `${policy.source}:${JSON.stringify(policy.effectiveKey)}:${policy.target.selection.instanceId}:${policy.target.selection.model}`;

  return (
    <View className="gap-2.5 border-t border-border pt-3">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <View className="flex-row flex-wrap items-center gap-2">
          <Text className="font-t3-medium text-sm text-foreground">{gt("Compaction policy")}</Text>
          <View className={badgeContainerClass}>
            <Text className={badgeTextClass}>{presented.badgeLabel}</Text>
          </View>
        </View>
        {canOpenEditor ? (
          <Button
            size="default"
            tone="secondary"
            label={expanded ? gt("Close") : gt("Edit policy")}
            onPress={() => {
              setServerError(null);
              setExpanded((current) => !current);
            }}
          />
        ) : null}
      </View>

      <View className="gap-1.5">
        <View className="flex-row items-start gap-3">
          <Text className="min-w-0 flex-[2] text-sm text-foreground-muted">
            {gt("Saved policy")}
          </Text>
          <Text className="min-w-0 flex-[3] text-sm tabular-nums">{presented.savedSummary}</Text>
        </View>
        <View className="flex-row items-start gap-3">
          <Text className="min-w-0 flex-[2] text-sm text-foreground-muted">{gt("Source")}</Text>
          <Text className="min-w-0 flex-[3] text-sm">{presented.sourceLabel}</Text>
        </View>
      </View>

      {presented.statusDetail !== null ? (
        <Text accessibilityLiveRegion="polite" className="text-xs text-foreground-muted">
          {presented.statusDetail}
        </Text>
      ) : null}

      {notes.map((note) => (
        <Text key={note} className="text-xs text-foreground-muted">
          {note}
        </Text>
      ))}

      {canQuickReset || canQuickBypass ? (
        <View className="gap-2">
          <View className="flex-row flex-wrap gap-2">
            {canQuickReset ? (
              <Button
                size="default"
                tone="secondary"
                disabled={saving}
                label={
                  policy.projectDefault !== undefined
                    ? gt("Use project default")
                    : gt("Reset to defaults")
                }
                onPress={() => void submitPolicy(null)}
              />
            ) : null}
            {canQuickBypass ? (
              <Button
                size="default"
                tone="secondary"
                disabled={saving}
                label={gt("Use provider defaults")}
                onPress={() => void submitPolicy({ mode: "providerDefaults" })}
              />
            ) : null}
          </View>
          {serverError !== null ? (
            <Text accessibilityLiveRegion="polite" className="text-xs text-danger-foreground">
              {serverError.message}
            </Text>
          ) : null}
        </View>
      ) : null}

      {expanded && canOpenEditor ? (
        <MobileContextPolicyEditor
          key={editorKey}
          policy={policy}
          saving={saving}
          serverError={serverError}
          onClearServerError={() => setServerError(null)}
          onSubmit={submitPolicy}
          onCancel={() => {
            setServerError(null);
            setExpanded(false);
          }}
        />
      ) : null}
    </View>
  );
}
