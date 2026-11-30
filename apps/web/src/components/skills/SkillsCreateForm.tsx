import {
  skillCreationPath,
  type SkillsTargetId,
} from "@t3tools/client-runtime/state/skillsManager";
import {
  ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES,
  ActivePromptSkillName,
  type ActivePromptSkillScope,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useId, useState } from "react";

import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import {
  SkillsAction,
  SkillsDisabledReason,
  useSkillsFeedback,
  useSkillsReason,
} from "./SkillsFeedback";
import type { SkillsViewProps } from "./useSkillsManager";

interface CreateDraft {
  readonly target: SkillsTargetId;
  readonly name: string;
  readonly description: string;
  readonly body: string;
}

const isSkillName = Schema.is(ActivePromptSkillName);
const scopes = ["project", "user"] as const;

export function SkillsCreateForm({
  adapter,
  snapshot,
  preferredInstance,
}: SkillsViewProps & {
  readonly preferredInstance: ProviderInstanceId | undefined;
}) {
  const gt = useGT();
  const reason = useSkillsReason();
  const feedback = useSkillsFeedback("file");
  const createReasonId = useId();
  const pinReasonId = useId();
  const [draft, setDraft] = useState<CreateDraft | null>(null);
  const [instanceChoice, setInstanceChoice] = useState<ProviderInstanceId | null>(null);
  const [locationChoice, setLocationChoice] = useState<ActivePromptSkillScope | null>(null);
  const [pin, setPin] = useState(false);
  const [targetChanged, setTargetChanged] = useState(false);
  const { creatableInstances, controls, target } = snapshot;
  const instance =
    creatableInstances.find(
      ({ instanceId }) => instanceId === (instanceChoice ?? preferredInstance),
    ) ?? (instanceChoice === null ? creatableInstances[0] : undefined);
  const scope = locationChoice ?? (instance?.locations.project.pathPrecision ? "project" : "user");
  const location = instance?.locations[scope];
  const name = draft?.name ?? "";
  const path = skillCreationPath(location ?? null, name);
  const locationLabel = (value: ActivePromptSkillScope) =>
    value === "project" ? gt("Project") : gt("Personal");

  function setField(field: "name" | "description" | "body", value: string) {
    if (instanceChoice === null && instance) setInstanceChoice(instance.instanceId);
    if (locationChoice === null) setLocationChoice(scope);
    setDraft((previous) => ({
      ...(previous ?? { target: target.id, name: "", description: "", body: "" }),
      [field]: value,
    }));
  }

  function discard() {
    setDraft(null);
    setInstanceChoice(null);
    setLocationChoice(null);
    setPin(false);
    setTargetChanged(false);
  }

  return (
    <details className="min-w-0 border-b border-border pb-3">
      <summary className="cursor-pointer text-sm font-medium">
        {gt("Create new prompt skill")}
      </summary>
      <form
        className="mt-2 space-y-2"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!draft || !instance || !location?.create.enabled) return;
          if (!isSkillName(draft.name)) {
            const input = event.currentTarget.elements.namedItem("name");
            if (input instanceof HTMLInputElement) {
              input.setCustomValidity(reason("invalid-name"));
              input.reportValidity();
            }
            return;
          }
          const description = draft.description.trim();
          const result = await adapter.createSkill(
            {
              instanceId: instance.instanceId,
              scope,
              name: draft.name,
              ...(description ? { description } : {}),
              body: draft.body,
            },
            pin,
            draft.target,
          );
          if (result.ok) discard();
          else if (result.error === "target-changed") setTargetChanged(true);
          else feedback(result);
        }}
      >
        <div className="grid min-w-0 gap-2 @min-[42rem]:grid-cols-2">
          <Select
            value={instance?.instanceId ?? null}
            onValueChange={setInstanceChoice}
            disabled={!controls.createSkill.enabled}
          >
            <SelectTrigger
              aria-label={gt("Provider instance")}
              aria-describedby={controls.createSkill.enabled ? undefined : createReasonId}
            >
              <SelectValue placeholder={gt("Choose a provider instance")}>
                {instance?.label}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {creatableInstances.map((option) => (
                <SelectItem
                  key={option.instanceId}
                  value={option.instanceId}
                  disabled={!option.create.enabled}
                >
                  <span>
                    {option.label}
                    <SkillsDisabledReason capability={option.create} />
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          {instance ? (
            <Select
              value={scope}
              onValueChange={setLocationChoice}
              disabled={!instance.create.enabled}
            >
              <SelectTrigger aria-label={gt("Skill location")}>
                <SelectValue>{locationLabel(scope)}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {scopes.map((value) => (
                  <SelectItem
                    key={value}
                    value={value}
                    disabled={!instance.locations[value].create.enabled}
                  >
                    <span>
                      {locationLabel(value)}
                      <SkillsDisabledReason capability={instance.locations[value].create} />
                    </span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
        </div>
        <SkillsDisabledReason id={createReasonId} capability={controls.createSkill} />
        <Input
          name="name"
          size="sm"
          required
          readOnly={!controls.createSkill.enabled}
          aria-label={gt("Skill name")}
          placeholder={gt("Skill name")}
          value={name}
          onChange={(event) => {
            event.currentTarget.setCustomValidity("");
            setField("name", event.currentTarget.value);
          }}
        />
        {path ? (
          <p className="text-xs wrap-anywhere text-muted-foreground">
            {location?.pathPrecision === "exact" ? gt("File path") : gt("Estimated file path")} ·{" "}
            <code>{path}</code>
          </p>
        ) : null}
        <Input
          name="description"
          size="sm"
          maxLength={1024}
          readOnly={!controls.createSkill.enabled}
          aria-label={gt("Description")}
          placeholder={gt("Description")}
          value={draft?.description ?? ""}
          onChange={(event) => setField("description", event.currentTarget.value)}
        />
        <Textarea
          name="body"
          readOnly={!controls.createSkill.enabled}
          aria-label={gt("Skill instructions")}
          placeholder={gt("Skill instructions")}
          maxLength={ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES}
          value={draft?.body ?? ""}
          onChange={(event) => setField("body", event.currentTarget.value)}
        />
        {instance ? (
          <>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={pin}
                disabled={!instance.pinAfterCreate.enabled}
                aria-describedby={instance.pinAfterCreate.enabled ? undefined : pinReasonId}
                onCheckedChange={setPin}
              />
              {gt("Pin if the provider discovers this skill")}
            </label>
            <SkillsDisabledReason id={pinReasonId} capability={instance.pinAfterCreate} />
          </>
        ) : null}
        {targetChanged ? (
          <p role="alert" className="text-sm">
            {reason("target-changed")}
          </p>
        ) : null}
        <div className="flex flex-wrap items-start gap-2">
          {location || creatableInstances.length === 0 ? (
            <SkillsAction type="submit" capability={location?.create ?? controls.createSkill}>
              {gt("Create prompt")}
            </SkillsAction>
          ) : null}
          {draft ? (
            <Button size="sm" variant="outline" onClick={discard}>
              {gt("Discard")}
            </Button>
          ) : null}
        </div>
      </form>
    </details>
  );
}
