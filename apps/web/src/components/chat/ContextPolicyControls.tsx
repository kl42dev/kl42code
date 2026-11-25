import {
  contextPolicyBoundsForScale,
  convertContextPointUnit,
  CUSTOM_THRESHOLD_SWITCH_HELP,
  describeContextPointParseError,
  describeContextPolicyValidationError,
  formatContextPoint,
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
import { useGT, useLocale, useMessages } from "gt-react";
import { useId, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

import { randomUUID } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import type { SaveThreadContextPolicyResult } from "./agentPanel.logic";

type EditorMode = "defaults" | "threshold" | "off";

interface DraftFieldError {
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

function pointToPercent(point: ContextPoint, windowTokens: number): number {
  if (point.unit === "windowShare") return point.basisPoints / 100;
  return Math.min(100, Math.max(0, (point.value / windowTokens) * 100));
}

function clampPoint(
  point: ContextPoint,
  bounds: ContextPolicyScaleBounds,
  constraint?: { readonly min?: number; readonly max?: number },
): ContextPoint {
  if (point.unit === "windowShare") {
    const min = Math.max(bounds.minBasisPoints, constraint?.min ?? bounds.minBasisPoints);
    const max = Math.min(bounds.maxBasisPoints, constraint?.max ?? bounds.maxBasisPoints);
    const safeMax = Math.max(min, max);
    return {
      unit: "windowShare",
      basisPoints: Math.min(safeMax, Math.max(min, Math.round(point.basisPoints))),
    };
  }
  const min = Math.max(bounds.minTokens, constraint?.min ?? bounds.minTokens);
  const max = Math.min(bounds.maxTokens, constraint?.max ?? bounds.maxTokens);
  const safeMax = Math.max(min, max);
  return {
    unit: "tokens",
    value: Math.min(safeMax, Math.max(min, Math.round(point.value))),
  };
}

function pointNumericValue(point: ContextPoint): number {
  return point.unit === "tokens" ? point.value : point.basisPoints;
}

function DraftMarkerTrack(props: {
  readonly windowTokens: number;
  readonly windowQualified: boolean;
  readonly usedPercent: number | null;
  readonly bounds: ContextPolicyScaleBounds;
  readonly at: ContextPoint;
  readonly backgroundAt: ContextPoint | null;
  readonly onChangeAt: (next: ContextPoint) => void;
  readonly onChangeBackgroundAt: (next: ContextPoint) => void;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const trackRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef<"at" | "backgroundAt" | null>(null);

  const unit = props.at.unit;
  const atPct = pointToPercent(props.at, props.windowTokens);
  const bgPct =
    props.backgroundAt === null ? null : pointToPercent(props.backgroundAt, props.windowTokens);
  const hasTwoLanes = props.backgroundAt !== null && bgPct !== null;

  const stepSize = (multiplier: number): number => {
    if (unit === "windowShare") return 100 * multiplier;
    const base = Math.max(100, Math.round(props.windowTokens / 100));
    return base * multiplier;
  };

  const applyFraction = (handle: "at" | "backgroundAt", clientX: number) => {
    const track = trackRef.current;
    if (!track) return;
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return;
    const fraction = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    const raw: ContextPoint =
      unit === "windowShare"
        ? { unit: "windowShare", basisPoints: Math.round(fraction * 10_000) }
        : { unit: "tokens", value: Math.round(fraction * props.windowTokens) };
    if (handle === "at") {
      const min =
        props.backgroundAt !== null ? pointNumericValue(props.backgroundAt) + 1 : undefined;
      props.onChangeAt(clampPoint(raw, props.bounds, min === undefined ? undefined : { min }));
    } else {
      const max = pointNumericValue(props.at) - 1;
      props.onChangeBackgroundAt(clampPoint(raw, props.bounds, { max }));
    }
  };

  const handlePointerDown =
    (handle: "at" | "backgroundAt") => (event: PointerEvent<HTMLButtonElement>) => {
      if (props.disabled) return;
      event.preventDefault();
      draggingRef.current = handle;
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic pointer events in tests may omit active pointer ids.
      }
      event.currentTarget.focus();
      applyFraction(handle, event.clientX);
    };

  const handlePointerMove =
    (handle: "at" | "backgroundAt") => (event: PointerEvent<HTMLButtonElement>) => {
      if (props.disabled || draggingRef.current !== handle) return;
      applyFraction(handle, event.clientX);
    };

  const handlePointerEnd = (event: PointerEvent<HTMLButtonElement>) => {
    draggingRef.current = null;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore synthetic pointer release errors.
    }
  };

  const handleKeyDown =
    (handle: "at" | "backgroundAt") => (event: KeyboardEvent<HTMLButtonElement>) => {
      if (props.disabled) return;
      const current = handle === "at" ? props.at : props.backgroundAt;
      if (current === null) return;
      const minBound =
        handle === "at" && props.backgroundAt !== null
          ? Math.max(
              unit === "tokens" ? props.bounds.minTokens : props.bounds.minBasisPoints,
              pointNumericValue(props.backgroundAt) + 1,
            )
          : unit === "tokens"
            ? props.bounds.minTokens
            : props.bounds.minBasisPoints;
      const maxBound =
        handle === "backgroundAt"
          ? Math.min(
              unit === "tokens" ? props.bounds.maxTokens : props.bounds.maxBasisPoints,
              pointNumericValue(props.at) - 1,
            )
          : unit === "tokens"
            ? props.bounds.maxTokens
            : props.bounds.maxBasisPoints;
      const currentVal = pointNumericValue(current);
      let nextVal: number | null = null;
      const mult = event.shiftKey ? 5 : 1;
      switch (event.key) {
        case "ArrowLeft":
        case "ArrowDown":
          nextVal = currentVal - stepSize(mult);
          break;
        case "ArrowRight":
        case "ArrowUp":
          nextVal = currentVal + stepSize(mult);
          break;
        case "PageDown":
          nextVal = currentVal - stepSize(10);
          break;
        case "PageUp":
          nextVal = currentVal + stepSize(10);
          break;
        case "Home":
          nextVal = minBound;
          break;
        case "End":
          nextVal = maxBound;
          break;
        default:
          return;
      }
      event.preventDefault();
      const raw: ContextPoint =
        unit === "tokens"
          ? { unit: "tokens", value: nextVal }
          : { unit: "windowShare", basisPoints: nextVal };
      const clamped = clampPoint(raw, props.bounds, { min: minBound, max: maxBound });
      if (handle === "at") props.onChangeAt(clamped);
      else props.onChangeBackgroundAt(clamped);
    };

  const atValueText = formatContextPoint(props.at, locale, resolve);
  const bgValueText =
    props.backgroundAt === null ? null : formatContextPoint(props.backgroundAt, locale, resolve);
  const minVal = unit === "tokens" ? props.bounds.minTokens : props.bounds.minBasisPoints;
  const maxVal = unit === "tokens" ? props.bounds.maxTokens : props.bounds.maxBasisPoints;

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-1 text-2xs text-muted-foreground">
        <span>
          {props.windowQualified
            ? gt("Draft markers on {window} token window", {
                window: formatCount(props.windowTokens, locale),
              })
            : gt("Draft markers (estimated {window} token window)", {
                window: formatCount(props.windowTokens, locale),
              })}
        </span>
      </div>
      <div
        ref={trackRef}
        data-testid="context-policy-draft-track"
        className={
          hasTwoLanes
            ? "relative my-2 flex h-11 touch-none items-center select-none"
            : "relative my-2 flex h-5 touch-none items-center select-none"
        }
      >
        <div className="relative h-1.5 w-full rounded-full bg-muted-foreground/25">
          {props.usedPercent !== null && props.usedPercent > 0 ? (
            <div
              aria-hidden
              className="absolute inset-y-0 left-0 rounded-full bg-muted-foreground/50"
              style={{ width: `${Math.min(100, Math.max(0, props.usedPercent))}%` }}
            />
          ) : null}
        </div>
        {hasTwoLanes && props.backgroundAt !== null && bgValueText !== null ? (
          <button
            type="button"
            role="slider"
            disabled={props.disabled}
            aria-label={gt("Draft background compaction threshold")}
            aria-valuemin={minVal}
            aria-valuemax={Math.max(minVal, pointNumericValue(props.at) - 1)}
            aria-valuenow={pointNumericValue(props.backgroundAt)}
            aria-valuetext={bgValueText}
            onPointerDown={handlePointerDown("backgroundAt")}
            onPointerMove={handlePointerMove("backgroundAt")}
            onPointerUp={handlePointerEnd}
            onPointerCancel={handlePointerEnd}
            onKeyDown={handleKeyDown("backgroundAt")}
            className="absolute top-0.5 size-4 -translate-x-1/2 cursor-ew-resize rounded-full border-2 border-dashed border-foreground bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            style={{ left: `clamp(8px, ${bgPct}%, calc(100% - 8px))` }}
          />
        ) : null}
        <button
          type="button"
          role="slider"
          disabled={props.disabled}
          aria-label={gt("Draft main compaction threshold")}
          aria-valuemin={
            props.backgroundAt !== null
              ? Math.min(maxVal, pointNumericValue(props.backgroundAt) + 1)
              : minVal
          }
          aria-valuemax={maxVal}
          aria-valuenow={pointNumericValue(props.at)}
          aria-valuetext={atValueText}
          onPointerDown={handlePointerDown("at")}
          onPointerMove={handlePointerMove("at")}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
          onKeyDown={handleKeyDown("at")}
          className={
            hasTwoLanes
              ? "absolute bottom-0.5 size-4 -translate-x-1/2 cursor-ew-resize rounded-full border-2 border-foreground bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
              : "absolute top-1/2 size-4 -translate-x-1/2 -translate-y-1/2 cursor-ew-resize rounded-full border-2 border-foreground bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
          }
          style={{ left: `clamp(8px, ${atPct}%, calc(100% - 8px))` }}
        />
      </div>
    </div>
  );
}

function ContextPolicyEditor(props: {
  readonly policy: AgentPanelContextPolicy;
  readonly usedPercent: number | null;
  readonly saving: boolean;
  readonly serverError: DraftFieldError | null;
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
  const [validationError, setValidationError] = useState<DraftFieldError | null>(null);

  const atInputId = useId();
  const bgInputId = useId();
  const customSwitchId = useId();

  const parsedAt = parseContextPointInput(unit, atInput);
  const parsedBackground = backgroundEnabled ? parseContextPointInput(unit, backgroundInput) : null;

  const activeError = validationError ?? props.serverError;
  const showModeField = !policy.editable.showCustomThresholdSwitch;
  const showAtField = mode === "threshold";
  const showBackgroundField =
    mode === "threshold" && policy.editable.supportsBackground && backgroundEnabled;
  const errorField: DraftFieldError["field"] | null =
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
    if (nextUnit === unit) return;
    clearErrors();
    const baseAt = parsedAt.ok ? parsedAt.point : initialAt;
    const convertedAt = convertContextPointUnit(baseAt, nextUnit, scaleWindowTokens);
    setUnit(nextUnit);
    setAtInput(formatContextPointForInput(convertedAt));
    if (backgroundEnabled) {
      const baseBg =
        parsedBackground !== null && parsedBackground.ok
          ? parsedBackground.point
          : defaultBackgroundPoint(baseAt, scaleBounds);
      const convertedBg = convertContextPointUnit(baseBg, nextUnit, scaleWindowTokens);
      setBackgroundInput(formatContextPointForInput(convertedBg));
    }
  };

  const handleToggleBackground = (enabled: boolean) => {
    clearErrors();
    setBackgroundEnabled(enabled);
    if (enabled) {
      const baseAt = parsedAt.ok ? parsedAt.point : defaultThresholdPoint(policy, scaleBounds);
      const bg = defaultBackgroundPoint(baseAt, scaleBounds);
      setBackgroundInput(formatContextPointForInput(bg));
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

  const previewAtTokens =
    mode === "threshold" && parsedAt.ok && scaleWindowTokens !== undefined
      ? resolveContextPoint(parsedAt.point, scaleWindowTokens)
      : undefined;

  return (
    <form
      className="space-y-3 rounded-lg border border-border bg-muted/25 p-3"
      onSubmit={(event) => {
        event.preventDefault();
        void handleApply();
      }}
    >
      {policy.editable.showCustomThresholdSwitch ? (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor={customSwitchId} className="text-xs font-medium">
              {gt("Custom threshold")}
            </label>
            <Switch
              id={customSwitchId}
              size="sm"
              checked={mode === "threshold"}
              disabled={props.saving}
              onCheckedChange={(checked) => {
                clearErrors();
                setMode(checked ? "threshold" : "defaults");
              }}
            />
          </div>
          <p className="text-2xs text-muted-foreground">{resolve(CUSTOM_THRESHOLD_SWITCH_HELP)}</p>
        </div>
      ) : (
        <div className="space-y-1.5">
          <span className="block text-xs font-medium">{gt("Policy mode")}</span>
          <ToggleGroup
            aria-label={gt("Policy mode")}
            variant="segmented"
            size="sm"
            value={[mode]}
            onValueChange={(values) => {
              const next = values[0] as EditorMode | undefined;
              if (next === undefined || props.saving) return;
              clearErrors();
              setMode(next);
            }}
          >
            <ToggleGroupItem value="defaults" disabled={props.saving}>
              {gt("Provider defaults")}
            </ToggleGroupItem>
            {policy.editable.canSaveThreshold ? (
              <ToggleGroupItem value="threshold" disabled={props.saving}>
                {gt("Custom threshold")}
              </ToggleGroupItem>
            ) : null}
            {policy.editable.canSaveOff ? (
              <ToggleGroupItem value="off" disabled={props.saving}>
                {gt("Off")}
              </ToggleGroupItem>
            ) : null}
          </ToggleGroup>
          {errorField === "mode" && activeError !== null ? (
            <p role="alert" className="text-2xs text-destructive-foreground">
              {activeError.message}
            </p>
          ) : null}
        </div>
      )}

      {mode === "threshold" ? (
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">{gt("Unit")}</span>
            <ToggleGroup
              aria-label={gt("Threshold unit")}
              variant="segmented"
              size="sm"
              value={[unit]}
              onValueChange={(values) => {
                const next = values[0] as ContextPoint["unit"] | undefined;
                if (next === undefined || props.saving) return;
                handleUnitChange(next);
              }}
            >
              <ToggleGroupItem value="windowShare" disabled={props.saving}>
                {gt("% of window")}
              </ToggleGroupItem>
              <ToggleGroupItem value="tokens" disabled={props.saving}>
                {gt("Tokens")}
              </ToggleGroupItem>
            </ToggleGroup>
          </div>

          {!policy.target.divergentFromLive &&
          scaleWindowTokens !== undefined &&
          scaleBounds !== null &&
          parsedAt.ok ? (
            <DraftMarkerTrack
              windowTokens={scaleWindowTokens}
              windowQualified={policy.previewTokens.windowQualified}
              usedPercent={props.usedPercent}
              bounds={scaleBounds}
              at={parsedAt.point}
              backgroundAt={
                policy.editable.supportsBackground &&
                backgroundEnabled &&
                parsedBackground !== null &&
                parsedBackground.ok
                  ? parsedBackground.point
                  : null
              }
              onChangeAt={(next) => {
                clearErrors();
                setAtInput(formatContextPointForInput(next));
              }}
              onChangeBackgroundAt={(next) => {
                clearErrors();
                setBackgroundInput(formatContextPointForInput(next));
              }}
              disabled={props.saving}
            />
          ) : null}

          <div className="space-y-1">
            <label htmlFor={atInputId} className="block text-xs font-medium">
              {unit === "windowShare" ? gt("Compact at (% of window)") : gt("Compact at (tokens)")}
            </label>
            <Input
              id={atInputId}
              size="compact"
              font="mono"
              inputMode={unit === "tokens" ? "numeric" : "decimal"}
              value={atInput}
              disabled={props.saving}
              aria-invalid={errorField === "at" ? true : undefined}
              onChange={(event) => {
                clearErrors();
                setAtInput(event.target.value);
              }}
            />
            {errorField === "at" && activeError !== null ? (
              <p role="alert" className="text-2xs text-destructive-foreground">
                {activeError.message}
              </p>
            ) : null}
          </div>

          {policy.editable.supportsBackground ? (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor={bgInputId} className="text-xs font-medium">
                  {unit === "windowShare"
                    ? gt("Background compaction (% of window)")
                    : gt("Background compaction (tokens)")}
                </label>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={props.saving}
                  onClick={() => handleToggleBackground(!backgroundEnabled)}
                >
                  {backgroundEnabled ? gt("Remove") : gt("Add")}
                </Button>
              </div>
              {backgroundEnabled ? (
                <>
                  <Input
                    id={bgInputId}
                    size="compact"
                    font="mono"
                    inputMode={unit === "tokens" ? "numeric" : "decimal"}
                    value={backgroundInput}
                    disabled={props.saving}
                    aria-invalid={errorField === "backgroundAt" ? true : undefined}
                    onChange={(event) => {
                      clearErrors();
                      setBackgroundInput(event.target.value);
                    }}
                  />
                  {errorField === "backgroundAt" && activeError !== null ? (
                    <p role="alert" className="text-2xs text-destructive-foreground">
                      {activeError.message}
                    </p>
                  ) : null}
                </>
              ) : null}
            </div>
          ) : null}

          {previewAtTokens !== undefined && scaleWindowTokens !== undefined ? (
            <p className="text-2xs text-muted-foreground tabular-nums">
              {gt("Preview: {at} of {window} tokens (not applied until confirmed by the server).", {
                at: formatCount(previewAtTokens, locale),
                window: formatCount(scaleWindowTokens, locale),
              })}
            </p>
          ) : (
            <p className="text-2xs text-muted-foreground">
              {gt(
                "Window size is unknown; the saved threshold will be checked once the target session reports its window.",
              )}
            </p>
          )}
        </div>
      ) : null}

      {errorField === "form" && activeError !== null ? (
        <p role="alert" className="text-2xs text-destructive-foreground">
          {activeError.message}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5 pt-1">
        <Button type="submit" size="xs" disabled={props.saving}>
          {props.saving ? gt("Saving…") : gt("Apply")}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled={props.saving}
          onClick={props.onCancel}
        >
          {gt("Cancel")}
        </Button>
        {policy.canResetToProject ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={props.saving}
            onClick={() => {
              void props.onSubmit(null);
            }}
          >
            {policy.projectDefault !== undefined
              ? gt("Use project default")
              : gt("Reset to defaults")}
          </Button>
        ) : null}
        {policy.canBypassToProviderDefaults && mode !== "defaults" ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={props.saving}
            onClick={() => {
              void props.onSubmit({ mode: "providerDefaults" });
            }}
          >
            {gt("Use provider defaults")}
          </Button>
        ) : null}
      </div>
    </form>
  );
}

function badgeVariantForTone(
  tone: PresentedContextPolicy["badgeTone"],
): "success" | "warning" | "error" | "secondary" {
  switch (tone) {
    case "applied":
      return "success";
    case "warning":
      return "warning";
    case "error":
      return "error";
    case "neutral":
      return "secondary";
  }
}

function fieldForServerError(message: string): DraftFieldError["field"] {
  const lower = message.toLowerCase();
  if (lower.includes("background")) return "backgroundAt";
  if (lower.includes("threshold") || lower.includes("range") || lower.includes("token"))
    return "at";
  return "form";
}

export function ContextPolicySection(props: {
  readonly policy: AgentPanelContextPolicy;
  readonly presented: PresentedContextPolicy;
  readonly usedPercent: number | null;
  readonly canEdit: boolean;
  readonly onSave?: (
    contextPolicy: ThreadContextPolicy | null,
    commandId: CommandId,
  ) => Promise<SaveThreadContextPolicyResult>;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [serverError, setServerError] = useState<DraftFieldError | null>(null);
  const pendingCommandRef = useRef<{
    readonly payloadKey: string;
    readonly commandId: CommandId;
  } | null>(null);

  const { policy, presented } = props;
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
        : CommandId.make(randomUUID());
    pendingCommandRef.current = { payloadKey, commandId };
    setSaving(true);
    setServerError(null);
    const result = await props.onSave(next, commandId);
    setSaving(false);
    if (result.ok) {
      pendingCommandRef.current = null;
      setExpanded(false);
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

  const editorKey = `${policy.source}:${JSON.stringify(policy.effectiveKey)}:${policy.target.selection.instanceId}:${policy.target.selection.model}`;

  const notes = [
    presented.activeAppliedNote,
    presented.divergenceNote,
    presented.claudeIdleCompactionNote,
    presented.backgroundIgnoredNote,
    presented.nativeMayCompactEarlierNote,
    presented.timingNote,
    presented.cannotEditNote,
  ].filter((note): note is string => note !== null);

  return (
    <div className="space-y-2 border-t border-border pt-3">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="text-xs font-medium">{gt("Compaction policy")}</span>
          <Badge variant={badgeVariantForTone(presented.badgeTone)} size="sm">
            {presented.badgeLabel}
          </Badge>
        </div>
        {canOpenEditor ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            aria-expanded={expanded}
            onClick={() => {
              setServerError(null);
              setExpanded((current) => !current);
            }}
          >
            {expanded ? gt("Close") : gt("Edit policy")}
          </Button>
        ) : null}
      </div>

      <dl className="space-y-1 text-xs">
        <div className="grid min-w-0 grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-2">
          <dt className="text-muted-foreground [overflow-wrap:anywhere]">{gt("Saved policy")}</dt>
          <dd className="min-w-0 tabular-nums [overflow-wrap:anywhere]">
            {presented.savedSummary}
          </dd>
        </div>
        <div className="grid min-w-0 grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-2">
          <dt className="text-muted-foreground [overflow-wrap:anywhere]">{gt("Source")}</dt>
          <dd className="min-w-0 [overflow-wrap:anywhere]">{presented.sourceLabel}</dd>
        </div>
      </dl>

      {presented.statusDetail !== null ? (
        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {presented.statusDetail}
        </p>
      ) : null}

      {notes.map((note) => (
        <p key={note} className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {note}
        </p>
      ))}

      {canQuickReset || canQuickBypass ? (
        <div className="space-y-1.5 pt-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {canQuickReset ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={saving}
                onClick={() => {
                  void submitPolicy(null);
                }}
              >
                {policy.projectDefault !== undefined
                  ? gt("Use project default")
                  : gt("Reset to defaults")}
              </Button>
            ) : null}
            {canQuickBypass ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={saving}
                onClick={() => {
                  void submitPolicy({ mode: "providerDefaults" });
                }}
              >
                {gt("Use provider defaults")}
              </Button>
            ) : null}
          </div>
          {serverError !== null ? (
            <p role="alert" className="text-xs text-destructive-foreground">
              {serverError.message}
            </p>
          ) : null}
        </div>
      ) : null}

      {expanded && canOpenEditor ? (
        <ContextPolicyEditor
          key={editorKey}
          policy={policy}
          usedPercent={props.usedPercent}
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
    </div>
  );
}
