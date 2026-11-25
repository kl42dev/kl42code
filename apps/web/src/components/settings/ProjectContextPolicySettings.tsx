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
import { AlertTriangleIcon } from "lucide-react";
import { useGT, useLocale, useMessages } from "gt-react";
import { useId, useState } from "react";

import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  readScopedProjectContextPolicy,
  type ScopedProjectContextPolicyState,
} from "./scopedSettings";
import {
  useScopedSettingsWriteAllowed,
  useUpdateScopedProjectContextPolicy,
} from "./useScopedSettings";

type ProjectPolicyMode = "defaults" | "threshold" | "off";

interface ProjectFieldError {
  readonly field: "at" | "backgroundAt";
  readonly message: string;
}

function initialDraftPolicy(state: ScopedProjectContextPolicyState): ContextPolicy | undefined {
  if (state.isAggregate) {
    return state.mixed ? undefined : state.effective;
  }
  return state.effective ?? state.unstampedRaw;
}

function ProjectContextPolicyEditor(props: {
  readonly state: ScopedProjectContextPolicyState;
  readonly writeAllowed: boolean;
  readonly onSave: (policy: ContextPolicy | null) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const seed = initialDraftPolicy(props.state);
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
  const [error, setError] = useState<ProjectFieldError | null>(null);

  const atInputId = useId();
  const bgInputId = useId();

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
    if (nextUnit === unit) return;
    setError(null);
    const baseAt = parsedAt.ok ? parsedAt.point : initialAt;
    const convertedAt = convertContextPointUnit(baseAt, nextUnit, 200_000);
    setUnit(nextUnit);
    setAtInput(formatContextPointForInput(convertedAt));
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

  const handleSubmit = () => {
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
    <form
      className="space-y-4 pt-1 pb-2"
      onSubmit={(event) => {
        event.preventDefault();
        handleSubmit();
      }}
    >
      <div className="space-y-1.5">
        <span className="block text-xs font-medium text-muted-foreground">
          {gt("Default mode")}
        </span>
        <ToggleGroup
          aria-label={gt("Project context policy mode")}
          variant="segmented"
          size="sm"
          value={[mode]}
          onValueChange={(values) => {
            const next = values[0] as ProjectPolicyMode | undefined;
            if (next === undefined || !props.writeAllowed) return;
            setError(null);
            setMode(next);
          }}
        >
          <ToggleGroupItem value="defaults" disabled={!props.writeAllowed}>
            {gt("Provider defaults")}
          </ToggleGroupItem>
          <ToggleGroupItem value="threshold" disabled={!props.writeAllowed}>
            {gt("Custom threshold")}
          </ToggleGroupItem>
          <ToggleGroupItem value="off" disabled={!props.writeAllowed}>
            {gt("Off")}
          </ToggleGroupItem>
        </ToggleGroup>
      </div>

      {mode === "threshold" ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">{gt("Unit")}</span>
            <ToggleGroup
              aria-label={gt("Project threshold unit")}
              variant="segmented"
              size="sm"
              value={[unit]}
              onValueChange={(values) => {
                const next = values[0] as ContextPoint["unit"] | undefined;
                if (next === undefined || !props.writeAllowed) return;
                handleUnitChange(next);
              }}
            >
              <ToggleGroupItem value="windowShare" disabled={!props.writeAllowed}>
                {gt("% of window")}
              </ToggleGroupItem>
              <ToggleGroupItem value="tokens" disabled={!props.writeAllowed}>
                {gt("Tokens")}
              </ToggleGroupItem>
            </ToggleGroup>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label htmlFor={atInputId} className="block text-xs font-medium">
                {unit === "windowShare"
                  ? gt("Compact at (% of window)")
                  : gt("Compact at (tokens)")}
              </label>
              <Input
                id={atInputId}
                size="compact"
                font="mono"
                inputMode={unit === "tokens" ? "numeric" : "decimal"}
                value={atInput}
                disabled={!props.writeAllowed}
                aria-invalid={error?.field === "at" ? true : undefined}
                onChange={(event) => {
                  setError(null);
                  setAtInput(event.target.value);
                }}
              />
              {error?.field === "at" ? (
                <p role="alert" className="text-2xs text-destructive-foreground">
                  {error.message}
                </p>
              ) : null}
            </div>

            <div className="space-y-1">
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
                  disabled={!props.writeAllowed}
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
                    disabled={!props.writeAllowed}
                    aria-invalid={error?.field === "backgroundAt" ? true : undefined}
                    onChange={(event) => {
                      setError(null);
                      setBackgroundInput(event.target.value);
                    }}
                  />
                  {error?.field === "backgroundAt" ? (
                    <p role="alert" className="text-2xs text-destructive-foreground">
                      {error.message}
                    </p>
                  ) : null}
                </>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {gt("Optional; only providers with a second background compaction point use it.")}
                </p>
              )}
            </div>
          </div>

          {fitPreviews.length > 0 ? (
            <div className="space-y-1 rounded-lg border border-border bg-muted/25 px-3 py-2 text-xs">
              <p className="font-medium text-muted-foreground">
                {gt(
                  "Example window fit (actual limits depend on each thread's provider and model)",
                )}
              </p>
              <ul className="space-y-0.5 tabular-nums text-muted-foreground">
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
                    <li key={preview.windowTokens}>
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
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={!props.writeAllowed}>
          {gt("Save project default")}
        </Button>
      </div>
    </form>
  );
}

export function ProjectContextPolicySettings() {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const { scope, environments, connectedEnvironments } = useSettingsScope();
  const writeAllowed = useScopedSettingsWriteAllowed();
  const updateProjectContextPolicy = useUpdateScopedProjectContextPolicy();

  if (scope.kind !== "project" && scope.kind !== "checkout") return null;
  const state = readScopedProjectContextPolicy(scope, environments ?? connectedEnvironments);
  if (!state.anySupported) return null;

  const summary = state.mixed
    ? gt("Mixed across checkouts")
    : formatSavedContextPolicy(state.effective, locale, resolve);
  const scopeMembersKey = scope.members
    .map((member) => `${member.environmentId}:${member.id}`)
    .join(",");
  const editorKey = `${scope.kind}:${scope.group.projectKey}:${scopeMembersKey}:${state.revision ?? "none"}:${JSON.stringify(state.effective ?? null)}:${JSON.stringify(state.unstampedRaw ?? null)}`;

  return (
    <SettingsSection id="project-context-policy" title={gt("Context")}>
      {state.hasUnstampedRaw ? (
        <div className="px-3 pt-2 sm:px-4">
          <Alert variant="warning">
            <AlertTriangleIcon aria-hidden />
            <AlertDescription className="min-w-0 wrap-anywhere">
              {state.isAggregate
                ? state.unstampedCheckoutLabels.length > 0
                  ? gt(
                      "A checkout ({checkouts}) has a hand-edited context policy in settings without a revision, so threads ignore it. Saving here leaves it unchanged; select that checkout to review, activate, or clear it.",
                      { checkouts: state.unstampedCheckoutLabels.join(", ") },
                    )
                  : gt(
                      "A checkout in this project has a hand-edited context policy in settings without a revision, so threads ignore it. Saving here leaves it unchanged; select that checkout to review, activate, or clear it.",
                    )
                : gt(
                    "This project has a hand-edited context policy in settings without a revision, so threads ignore it. Save below to activate it or reset to clear it.",
                  )}
            </AlertDescription>
          </Alert>
        </div>
      ) : null}
      {!state.allSupported ? (
        <p className="px-3 pt-2 text-xs text-muted-foreground sm:px-4">
          {gt(
            "Some checkouts in this project run an older server that does not support project context policies; changes apply only to updated environments.",
          )}
        </p>
      ) : null}
      <SettingsRow
        title={gt("Default compaction policy")}
        description={gt(
          "Default for threads in this project. Whether a saved policy applies depends on each thread's provider, model, and version; threads can override or bypass it in the Agent panel. Current: {summary}.",
          { summary },
        )}
        resetAction={
          state.writableCount > 0 &&
          (state.isAggregate
            ? state.hasAnyEffective
            : state.hasAnyEffective || state.hasUnstampedRaw) ? (
            <SettingResetButton
              ariaLabel={gt("Reset project context policy to provider defaults")}
              disabled={!writeAllowed}
              onClick={() => updateProjectContextPolicy(null)}
            />
          ) : null
        }
      >
        {state.writableCount > 0 ? (
          <ProjectContextPolicyEditor
            key={editorKey}
            state={state}
            writeAllowed={writeAllowed}
            onSave={(next) => updateProjectContextPolicy(next)}
          />
        ) : null}
      </SettingsRow>
    </SettingsSection>
  );
}
