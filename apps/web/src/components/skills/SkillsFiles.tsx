import {
  ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES,
  ActivePromptSkillName,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { toastManager } from "../ui/toast";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { SkillsAction, useSkillsFeedback, useSkillsReason } from "./SkillsFeedback";
import { useSkillBadgeLabel } from "./SkillsRows";
import type { SkillsViewProps, SkillsDetailProps } from "./useSkillsManager";

const fileStatuses = {
  held: msg("Showing held provider observations."),
  missing: msg("File missing"),
  unreadable: msg("File unreadable"),
  forbidden: msg("Access denied"),
  virtual: msg(
    "This skill has no local file T3 Code can read. The provider loads its instructions itself.",
  ),
};

const isSkillName = Schema.is(ActivePromptSkillName);
const isInstanceId = Schema.is(ProviderInstanceId);

export function SkillsInventoryDetail({
  detail,
  adapter,
  snapshot,
}: SkillsDetailProps<"inventory">) {
  const gt = useGT();
  const m = useMessages();
  const reason = useSkillsReason();
  const badge = useSkillBadgeLabel();
  const feedback = useSkillsFeedback();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { permissions, busy, tab, context } = snapshot;
  const blocked = busy ? reason("busy") : reason("denied");
  const deleteSkill = async () => {
    const result = await adapter.deleteFile(
      tab === "project" ? context.requestedDriver : undefined,
    );
    feedback(result);
    if (!result.ok || !result.value.deleted) return;
    const { remaining, pinError } = result.value;
    toastManager.add({
      type: pinError ? "warning" : "success",
      title: gt("Skill file deleted"),
      description: pinError
        ? gt("The pin could not be updated. {reason}", { reason: reason(pinError) })
        : remaining === "unknown"
          ? gt("The pin was kept because other copies could not be checked.")
          : undefined,
    });
    setConfirmDelete(false);
  };
  return (
    <>
      <h3 className="font-medium wrap-anywhere">{detail.row.name}</h3>
      {detail.row.description ? <p className="wrap-anywhere">{detail.row.description}</p> : null}
      <ul className="space-y-1 text-sm wrap-anywhere text-muted-foreground">
        {detail.observations?.map((observation) => (
          <li key={JSON.stringify([observation.instanceId, observation.listingOrder])}>
            {observation.instanceId} · {observation.nativeName} · {badge(observation.provenance)} ·{" "}
            {observation.enabled ? gt("Enabled") : gt("Disabled")}
            {observation.disabledReason ? ` · ${reason(observation.disabledReason)}` : ""}
            {observation.pinKey ? (
              <div>
                <span>{gt("Skill pin key")}</span> <code>{observation.pinKey}</code>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      {detail.status !== "found" ? <p>{m(fileStatuses[detail.status])}</p> : null}
      {detail.truncated ? <p>{gt("This preview is truncated.")}</p> : null}
      {detail.validUtf8 === false ? <p>{gt("This file is not valid UTF-8.")}</p> : null}
      {detail.content !== null && permissions.saveFile ? (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            const content = new FormData(event.currentTarget).get("content");
            if (typeof content === "string") void adapter.saveFile(content).then(feedback);
          }}
        >
          <Textarea
            name="content"
            aria-label={gt("Skill file")}
            maxLength={ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES}
            defaultValue={detail.content}
            readOnly={busy}
          />
          <Button size="sm" type="submit" disabled={busy}>
            {gt("Save skill file")}
          </Button>
        </form>
      ) : detail.content !== null ? (
        <>
          <p className="text-sm text-muted-foreground">
            {detail.binding?.canEdit ? blocked : gt("Read-only")}
          </p>
          <pre className="max-h-80 overflow-y-auto text-sm wrap-anywhere whitespace-pre-wrap">
            {detail.content}
          </pre>
        </>
      ) : null}
      {busy ? (
        <p role="status" className="text-xs text-muted-foreground">
          {blocked}
        </p>
      ) : null}
      {detail.binding?.canDelete ? (
        <div className="flex flex-wrap items-center gap-2">
          {confirmDelete ? (
            <>
              <p>{gt("Delete this skill file?")}</p>
              <SkillsAction
                variant="destructive"
                reason={busy || !permissions.deleteFile ? blocked : undefined}
                onClick={() => void deleteSkill()}
              >
                {gt("Delete")}
              </SkillsAction>
              <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>
                {gt("Cancel")}
              </Button>
            </>
          ) : (
            <SkillsAction
              reason={busy || !permissions.deleteFile ? blocked : undefined}
              onClick={() => setConfirmDelete(true)}
            >
              {gt("Delete prompt")}
            </SkillsAction>
          )}
        </div>
      ) : null}
    </>
  );
}

export function SkillsCreateForm({ adapter, snapshot }: SkillsViewProps) {
  const gt = useGT();
  const reason = useSkillsReason();
  const feedback = useSkillsFeedback();
  const instanceId = snapshot.launch.instanceId;
  const instances = snapshot.sourceProgress.inventory?.inventory?.instances ?? [];
  const instanceIds = [
    ...new Set([
      ...(instanceId ? [instanceId] : []),
      ...instances.map((entry) => entry.instanceId),
    ]),
  ];
  const showProject = snapshot.tab !== "environment" && snapshot.launch.cwd !== null;
  const pinScope = snapshot.detail?.kind === "pins" ? snapshot.detail.scope : snapshot.tab;
  const canPin =
    pinScope === "driver"
      ? snapshot.permissions.setProjectHarnessPins &&
        snapshot.detail?.kind === "pins" &&
        !snapshot.detail.lockedByPolicy
      : pinScope === "thread"
        ? snapshot.permissions.setActivePrompts
        : snapshot.permissions.updateSettings;
  const unavailable = !snapshot.permissions.createActivePromptSkill || instanceIds.length === 0;
  const create = async (form: HTMLFormElement) => {
    const fields = new FormData(form);
    const instance = fields.get("instance");
    const name = fields.get("name");
    if (!isSkillName(name) || !isInstanceId(instance)) {
      const input = form.querySelector<HTMLInputElement>('input[name="name"]');
      input?.setCustomValidity(reason("invalid-pins"));
      input?.reportValidity();
      return;
    }
    const description = fields.get("description")?.toString().trim();
    const result = await adapter.createSkill(
      {
        instanceId: instance,
        scope: showProject && fields.get("scope") === "project" ? "project" : "user",
        name,
        ...(description ? { description } : {}),
        body: fields.get("body")?.toString() ?? "",
      },
      fields.has("pin"),
    );
    feedback(result);
    if (!result.ok) return;
    form.reset();
    const value = result.value;
    toastManager.add({
      type: value.pinError ? "warning" : "success",
      title: gt("Skill file created"),
      description: value.pinError
        ? gt("The pin could not be updated. {reason}", { reason: reason(value.pinError) })
        : value.pinned
          ? gt("The skill was pinned.")
          : !value.discovered
            ? gt("The provider has not reported this skill yet.")
            : undefined,
    });
  };
  return (
    <details className="min-w-0 border-b border-border pb-3">
      <summary className="cursor-pointer text-sm font-medium">
        {gt("Create new prompt skill")}
      </summary>
      {unavailable ? (
        <p className="mt-2 text-sm text-muted-foreground">
          {instanceIds.length === 0
            ? gt("No provider instance is available for skill creation.")
            : reason("denied")}
        </p>
      ) : (
        <form
          className="mt-2 space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            void create(event.currentTarget);
          }}
        >
          <div className="grid min-w-0 gap-2 @min-[42rem]:grid-cols-2">
            <Select name="instance" defaultValue={instanceIds[0]}>
              <SelectTrigger aria-label={gt("Provider instance")}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {instanceIds.map((id) => (
                  <SelectItem key={id} value={id}>
                    {id}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            {showProject ? (
              <Select name="scope" defaultValue="project">
                <SelectTrigger aria-label={gt("Skill location")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="project">{gt("Project")}</SelectItem>
                  <SelectItem value="user">{gt("Personal")}</SelectItem>
                </SelectPopup>
              </Select>
            ) : null}
          </div>
          <Input
            name="name"
            size="sm"
            required
            aria-label={gt("Skill name")}
            placeholder={gt("Skill name")}
            onChange={(event) => event.currentTarget.setCustomValidity("")}
          />
          <Input
            name="description"
            size="sm"
            maxLength={1024}
            aria-label={gt("Description")}
            placeholder={gt("Description")}
          />
          <Textarea
            name="body"
            aria-label={gt("Skill instructions")}
            placeholder={gt("Skill instructions")}
            maxLength={ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES}
          />
          {canPin && !snapshot.paused && !snapshot.locked ? (
            <label className="flex items-center gap-2 text-sm">
              <Checkbox name="pin" />
              {gt("Pin if the provider discovers this skill")}
            </label>
          ) : null}
          <Button type="submit" size="sm" disabled={snapshot.busy}>
            {gt("Create prompt")}
          </Button>
          {snapshot.busy ? <p className="text-xs text-muted-foreground">{reason("busy")}</p> : null}
        </form>
      )}
    </details>
  );
}
