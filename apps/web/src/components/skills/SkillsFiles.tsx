import type {
  SkillsFileOpenTarget,
  SkillsTargetId,
} from "@t3tools/client-runtime/state/skillsManager";
import {
  ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES,
  SKILL_INVENTORY_DISABLED_REASONS,
} from "@t3tools/contracts";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { msg, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { SkillsAction, useSkillsFeedback, useSkillsReason } from "./SkillsFeedback";
import { usePinTargetLabel } from "./SkillsPins";
import { SkillsCopyLabel, SkillsPinButton, useSkillBadgeLabel } from "./SkillsRows";
import type { SkillsDetailProps } from "./useSkillsManager";

const fileStatuses = {
  held: msg("Showing held provider observations."),
  missing: msg("File missing"),
  unreadable: msg("File unreadable"),
  forbidden: msg("Access denied"),
  virtual: msg(
    "This skill has no local file T3 Code can read. The provider loads its instructions itself.",
  ),
};

export function SkillsInventoryDetail({
  detail,
  adapter,
  snapshot,
  onOpenFile,
}: SkillsDetailProps<"inventory"> & {
  readonly onOpenFile?: ((target: SkillsFileOpenTarget) => void) | undefined;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const reason = useSkillsReason();
  const badge = useSkillBadgeLabel();
  const feedback = useSkillsFeedback("file");
  const labelPinTarget = usePinTargetLabel();
  const saveReasonId = useId();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [draft, setDraft] = useState<{
    readonly target: SkillsTargetId;
    readonly text: string;
  } | null>(null);
  const [targetChanged, setTargetChanged] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const { controls, target } = snapshot;
  const { content, displayPath, openFile } = detail;
  const dirty = draft !== null && draft.text !== content;
  if (draft && !dirty) {
    setDraft(null);
    setTargetChanged(false);
  }
  const saveFile = async () => {
    if (!controls.saveFile.enabled || !dirty) return;
    const result = await adapter.saveFile(draft.text, draft.target);
    if (result.ok) {
      setDraft((current) => (current === draft ? null : current));
      setTargetChanged(false);
    } else if (result.error === "target-changed") setTargetChanged(true);
    else if (result.error !== "conflict") feedback(result);
  };
  return (
    <>
      <h3 className="font-medium wrap-anywhere">{detail.copyIdentity.name}</h3>
      {detail.row.description ? <p className="wrap-anywhere">{detail.row.description}</p> : null}
      <SkillsCopyLabel identity={detail.copyIdentity} />
      {displayPath && displayPath !== detail.copyIdentity.path ? (
        <code dir="auto">{displayPath}</code>
      ) : null}
      {openFile && onOpenFile ? (
        <SkillsAction
          size="xs"
          variant="ghost"
          capability={openFile.capability}
          onClick={() => {
            const result = adapter.openInventoryFile(openFile.id);
            if (result.ok) onOpenFile(result.value);
            else feedback(result);
          }}
        >
          {gt("Open file")}
        </SkillsAction>
      ) : null}
      <div className="flex flex-wrap items-start gap-2">
        {snapshot.filePins.map((pin) => (
          <SkillsPinButton key={pin.key} adapter={adapter} pin={pin} rowRef={detail.row.ref} />
        ))}
      </div>
      <ul className="space-y-1 text-sm wrap-anywhere text-muted-foreground">
        {detail.observations?.map((observation) => {
          const disabledReason = SKILL_INVENTORY_DISABLED_REASONS.find(
            (value) => value === observation.disabledReason,
          );
          return (
            <li key={JSON.stringify([observation.instanceId, observation.listingOrder])}>
              {observation.instanceId} · {observation.nativeName} · {badge(observation.provenance)}{" "}
              · {observation.enabled ? gt("Enabled") : gt("Disabled")}
              {disabledReason ? ` · ${reason(disabledReason)}` : ""}
              {observation.pinKey ? (
                <div>
                  {gt("Skill pin key")} <code>{observation.pinKey}</code>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      {detail.status !== "found" ? <p>{resolve(fileStatuses[detail.status])}</p> : null}
      {detail.truncated ? <p>{gt("This preview is truncated.")}</p> : null}
      {detail.validUtf8 === false ? <p>{gt("This file is not valid UTF-8.")}</p> : null}
      {detail.saveError ? (
        <p role="alert" className="text-sm">
          {reason(detail.saveError)}
        </p>
      ) : null}
      {controls.rereadFile.reason !== "not-applicable" ? (
        <SkillsAction
          capability={controls.rereadFile}
          onClick={() => void adapter.rereadFile().then(feedback)}
        >
          {gt("Reload skill file")}
        </SkillsAction>
      ) : null}
      {content !== null ? (
        <>
          <Button size="xs" variant="ghost" onClick={() => setShowRaw(!showRaw)}>
            {showRaw ? gt("Show instructions") : gt("Show raw SKILL.md")}
          </Button>
          {showRaw ? (
            <pre className="max-h-80 overflow-y-auto text-sm wrap-anywhere whitespace-pre-wrap">
              {content}
            </pre>
          ) : (
            <ChatMarkdown
              text={maskMarkdownFrontmatter(content).trim()}
              cwd={target.checkout?.path}
              environmentId={target.environmentId}
              className="text-sm"
            />
          )}
        </>
      ) : null}
      {content !== null || draft ? (
        <>
          <form
            className="space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              void saveFile();
            }}
          >
            <Textarea
              aria-label={gt("Skill file")}
              aria-describedby={controls.saveFile.enabled ? undefined : saveReasonId}
              maxLength={ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES}
              value={draft?.text ?? content ?? ""}
              onChange={(event) => {
                const text = event.currentTarget.value;
                setDraft((previous) => ({ target: previous?.target ?? target.id, text }));
              }}
              readOnly={!controls.saveFile.enabled}
            />
            {targetChanged ? (
              <p role="alert" className="text-sm">
                {reason("target-changed")}
              </p>
            ) : null}
            <div className="flex flex-wrap items-start gap-2">
              {dirty ? (
                <p className="text-xs text-muted-foreground">{gt("Unsaved changes")}</p>
              ) : null}
              <Button
                size="sm"
                variant="outline"
                disabled={!dirty}
                onClick={() => {
                  setDraft(null);
                  setTargetChanged(false);
                }}
              >
                {gt("Discard")}
              </Button>
              <fieldset disabled={!dirty}>
                <SkillsAction type="submit" capability={controls.saveFile} reasonId={saveReasonId}>
                  {gt("Save skill file")}
                </SkillsAction>
              </fieldset>
            </div>
          </form>
          {confirmDelete ? (
            <div className="space-y-2">
              <p>{gt("Delete this skill file?")}</p>
              {detail.cleanupTarget ? (
                <p className="text-sm text-muted-foreground">
                  {gt("Pin list to check")} · {labelPinTarget(detail.cleanupTarget)}
                </p>
              ) : (
                <p className="text-sm text-muted-foreground">{gt("No pin cleanup is planned.")}</p>
              )}
              <div className="flex flex-wrap items-start gap-2">
                <SkillsAction
                  capability={controls.deleteFile}
                  variant="destructive"
                  onClick={() => {
                    void adapter.deleteFile().then((result) => {
                      if (result.ok) setConfirmDelete(false);
                      else if (result.error !== "conflict") feedback(result);
                    });
                  }}
                >
                  {gt("Delete")}
                </SkillsAction>
                <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>
                  {gt("Cancel")}
                </Button>
              </div>
            </div>
          ) : (
            <SkillsAction capability={controls.deleteFile} onClick={() => setConfirmDelete(true)}>
              {gt("Delete prompt")}
            </SkillsAction>
          )}
        </>
      ) : null}
    </>
  );
}
