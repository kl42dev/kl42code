import type { SkillsTab } from "@t3tools/client-runtime/skillsManager";
import { validateSkillsPinEdit } from "@t3tools/client-runtime/skillsManager";
import { msg, useGT, useMessages } from "gt-react";

import { formatProviderDriverKindLabel } from "../../providerModels";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SkillsAction, useSkillsFeedback, useSkillsReason } from "./SkillsFeedback";
import type { SkillsDetailProps } from "./useSkillsManager";

export const skillsTabLabels = {
  thread: msg("Thread"),
  project: msg("Project"),
  environment: msg("Environment"),
  library: msg("Local Library"),
  connect: msg("WS Connect"),
} satisfies Record<SkillsTab, string>;

export function SkillsPins({ detail, adapter, snapshot }: SkillsDetailProps<"pins">) {
  const gt = useGT();
  const m = useMessages();
  const reason = useSkillsReason();
  const feedback = useSkillsFeedback();
  const { busy, paused, locked, permissions } = snapshot;
  const { scope, stored, driver } = detail;
  const permitted =
    scope === "thread"
      ? permissions.setActivePrompts
      : scope === "driver"
        ? permissions.setProjectHarnessPins
        : permissions.updateSettings;
  const policyLocked = locked || detail.lockedByPolicy != null;
  const fixed = policyLocked && (scope === "driver" || scope === "environment");
  const blocked = busy ? reason("busy") : !permitted ? reason("denied") : undefined;
  const blockedAdd =
    blocked ??
    (paused
      ? reason("paused-add")
      : policyLocked && scope !== "thread"
        ? reason("policy-locked")
        : undefined);
  const scopedPins =
    scope === snapshot.tab && (scope !== "project" || snapshot.pins.source !== "driver");
  const names = stored ?? (scopedPins ? snapshot.pins.configured : []);
  const save = (next: readonly string[] | null) => void adapter.setPins(next).then(feedback);
  const invalid = (next: readonly string[]) => validateSkillsPinEdit(names, next, paused);
  return (
    <>
      <h3 className="font-medium wrap-anywhere">
        {gt("Active prompt pins")} ·{" "}
        {scope === "driver"
          ? driver && formatProviderDriverKindLabel(driver)
          : m(skillsTabLabels[scope])}
      </h3>
      {policyLocked ? (
        <p className="text-sm text-muted-foreground">{reason("policy-locked")}</p>
      ) : null}
      {stored === null ? <p className="text-sm text-muted-foreground">{gt("Inherits")}</p> : null}
      {stored?.length === 0 ? <p className="text-sm text-muted-foreground">{gt("Off")}</p> : null}
      <ul className="space-y-2">
        {names.map((name, index) => {
          const next = names.filter((_, at) => at !== index);
          const invalidEdit = invalid(next);
          return (
            <li
              key={JSON.stringify([name, index])}
              className="flex min-w-0 flex-wrap items-start gap-2"
            >
              <span className="min-w-0 flex-1 basis-24 self-center text-sm wrap-anywhere">
                {name}
              </span>
              <SkillsAction
                reason={
                  blocked ??
                  (fixed ? reason("policy-locked") : invalidEdit ? reason(invalidEdit) : undefined)
                }
                onClick={() => save(next)}
              >
                {gt("Unpin {name}", { name })}
              </SkillsAction>
            </li>
          );
        })}
      </ul>
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (blockedAdd) return;
          const input = event.currentTarget.elements.namedItem("pin");
          if (!(input instanceof HTMLInputElement)) return;
          const next = [...names, input.value.trim()];
          const error = invalid(next);
          if (error) {
            input.setCustomValidity(reason(error));
            input.reportValidity();
          } else {
            void adapter.setPins(next).then((result) => {
              feedback(result);
              if (result.ok) input.value = "";
            });
          }
        }}
      >
        <div className="min-w-0 flex-1 basis-36">
          <Input
            name="pin"
            required
            size="sm"
            disabled={blockedAdd !== undefined}
            aria-label={gt("Skill pin key")}
            placeholder={gt("Skill pin key")}
            onChange={(event) => event.currentTarget.setCustomValidity("")}
          />
        </div>
        <Button type="submit" size="sm" variant="outline" disabled={blockedAdd !== undefined}>
          {gt("Pin skill")}
        </Button>
      </form>
      {blockedAdd ? <p className="text-xs text-muted-foreground">{blockedAdd}</p> : null}
      <div className="flex flex-wrap gap-2">
        {scope !== "environment" && stored !== null ? (
          <SkillsAction reason={blocked} onClick={() => save(null)}>
            {gt("Reset to inherited pins")}
          </SkillsAction>
        ) : null}
        {names.length > 0 || stored === null ? (
          <SkillsAction
            reason={blocked ?? (fixed ? reason("policy-locked") : undefined)}
            onClick={() => save([])}
          >
            {gt("Turn pins off")}
          </SkillsAction>
        ) : null}
      </div>
    </>
  );
}
