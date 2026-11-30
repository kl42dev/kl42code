import {
  ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES,
  ActivePromptSkillName,
  ProviderInstanceId,
  type ActivePromptSkillScope,
} from "@t3tools/contracts";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import * as Schema from "effect/Schema";
import { msg, useGT, useMessages } from "gt-react";
import { useState } from "react";

import ChatMarkdown from "../ChatMarkdown";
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
  const [draft, setDraft] = useState<string | null>(null);
  const [showRaw, setShowRaw] = useState(false);
  const content = draft ?? detail.content;
  const dirty = draft !== null && draft !== detail.content;
  async function saveFile(content: string) {
    const result = await adapter.saveFile(content);
    feedback(result);
    if (result.ok) {
      setDraft(null);
      toastManager.add({ type: "success", title: gt("Skill file saved") });
    }
  }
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
      {detail.content !== null && content !== null ? (
        <>
          <Button size="xs" variant="ghost" onClick={() => setShowRaw(!showRaw)}>
            {showRaw ? gt("Show instructions") : gt("Show raw SKILL.md")}
          </Button>
          {showRaw ? (
            <pre className="max-h-80 overflow-y-auto text-sm wrap-anywhere whitespace-pre-wrap">
              {detail.content}
            </pre>
          ) : (
            <ChatMarkdown
              text={maskMarkdownFrontmatter(detail.content).trim()}
              cwd={detail.binding?.cwd ?? snapshot.launch.cwd ?? undefined}
              environmentId={context.environmentId}
              className="text-sm"
            />
          )}
          {detail.binding?.canEdit ? (
            <form
              className="space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (dirty && !busy && permissions.saveFile) void saveFile(content);
              }}
            >
              <Textarea
                aria-label={gt("Skill file")}
                maxLength={ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES}
                value={content}
                onChange={(event) => setDraft(event.currentTarget.value)}
                readOnly={busy || !permissions.saveFile}
              />
              <div className="flex flex-wrap items-center gap-2">
                {dirty ? (
                  <p className="text-xs text-muted-foreground">{gt("Unsaved changes")}</p>
                ) : null}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!dirty || busy}
                  onClick={() => setDraft(null)}
                >
                  {gt("Discard")}
                </Button>
                <Button size="sm" type="submit" disabled={!dirty || busy || !permissions.saveFile}>
                  {gt("Save skill file")}
                </Button>
              </div>
              {!permissions.saveFile ? (
                <p className="text-xs text-muted-foreground">{reason("denied")}</p>
              ) : null}
            </form>
          ) : (
            <p className="text-sm text-muted-foreground">{gt("Read-only")}</p>
          )}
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
  const [instanceChoice, setInstanceChoice] = useState<ProviderInstanceId | null>(null);
  const [location, setLocation] = useState<ActivePromptSkillScope>("project");
  const [pin, setPin] = useState(false);
  const instance =
    instanceChoice && instanceIds.includes(instanceChoice)
      ? instanceChoice
      : (instanceIds[0] ?? null);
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
    if (unavailable || snapshot.busy) return;
    const fields = new FormData(form);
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
        scope: showProject ? location : "user",
        name,
        ...(description ? { description } : {}),
        body: fields.get("body")?.toString() ?? "",
      },
      fields.has("pin"),
    );
    feedback(result);
    if (!result.ok) return;
    form.reset();
    setInstanceChoice(null);
    setLocation("project");
    setPin(false);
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
      ) : null}
      <form
        className="mt-2 space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          void create(event.currentTarget);
        }}
      >
        <div className="grid min-w-0 gap-2 @min-[42rem]:grid-cols-2">
          <Select
            value={instance}
            onValueChange={setInstanceChoice}
            disabled={unavailable || snapshot.busy}
          >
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
            <Select
              value={location}
              onValueChange={(next) => {
                if (next) setLocation(next);
              }}
            >
              <SelectTrigger aria-label={gt("Skill location")}>
                <SelectValue>{location === "project" ? gt("Project") : gt("Personal")}</SelectValue>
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
            <Checkbox name="pin" checked={pin} onCheckedChange={setPin} />
            {gt("Pin if the provider discovers this skill")}
          </label>
        ) : null}
        <Button type="submit" size="sm" disabled={unavailable || snapshot.busy}>
          {gt("Create prompt")}
        </Button>
        {snapshot.busy ? <p className="text-xs text-muted-foreground">{reason("busy")}</p> : null}
      </form>
    </details>
  );
}
