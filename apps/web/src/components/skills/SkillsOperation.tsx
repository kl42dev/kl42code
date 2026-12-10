import type {
  SkillsOperationCapability,
  SkillsOperationHistoryItem,
  SkillsOperationIntent,
  SkillsOperationOffer,
  SkillsOperationTitle,
  SkillsOperationView,
} from "@t3tools/client-runtime/state/skillsManager";
import { msg, useGT, useMessages } from "gt-react";
import { useId } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  operationInterruptionLabels,
  operationReasonLabels,
  operationStatusLabels,
  SkillsAction,
  SkillsDisabledReason,
  SkillsGitEffect,
  useSkillsOperationAction,
} from "./SkillsFeedback";
import type { SkillsViewProps } from "./useSkillsManager";

const intents = {
  setup: msg("Set up skills"),
  install: msg("Install"),
  update: msg("Update"),
  "remove-copy": msg("Remove copy"),
  unlink: msg("Unlink", { $context: "Remove a skill link" }),
  relink: msg("Relink"),
  forget: msg("Forget placement"),
} satisfies Record<SkillsOperationIntent, string>;

export const operationModes = {
  copy: msg("Copy", { $context: "Skill placement mode: a copy" }),
  link: msg("Link"),
};

const dispositions = {
  restore: msg("Restore previous state"),
  "restore-saved": msg("Restore saved copy"),
  acknowledge: msg("Acknowledge"),
};

const destinationLabels = {
  "thread-checkout": msg("Thread worktree"),
  project: msg("Project"),
  environment: msg("Environment"),
};

const targetKinds = {
  absent: msg("Absent"),
  directory: msg("Folder"),
  file: msg("File"),
  link: msg("Symlink"),
  other: msg("Other"),
};

export const operationHistoryLabel = msg("Operation History");

export function useSkillsOperationTitle() {
  const gt = useGT();
  const resolve = useMessages();
  return ({ intent, direction, mode, disposition }: SkillsOperationTitle) => {
    const action = resolve(intents[intent]);
    const title =
      direction === "undo"
        ? gt("Undo · {action}", { action })
        : direction === "repair"
          ? gt("Repair · {action}", { action })
          : action;
    return [
      title,
      mode && resolve(operationModes[mode]),
      disposition && resolve(dispositions[disposition]),
    ]
      .filter(Boolean)
      .join(" · ");
  };
}

export function SkillsOperationOffers({
  offers,
  adapter,
}: {
  readonly offers: readonly SkillsOperationOffer[];
  readonly adapter: SkillsViewProps["adapter"];
}) {
  const resolve = useMessages();
  const run = useSkillsOperationAction(adapter);
  if (!offers.length) return null;
  return (
    <div className="flex flex-wrap items-start gap-2">
      {offers.map(({ id, intent, capability, modes, destination }) => {
        const mode = modes.find(({ capability }) => capability.enabled)?.mode;
        const label = resolve(destinationLabels[destination.kind]);
        return (
          <SkillsAction
            key={id}
            capability={capability}
            opensDetail
            onClick={() =>
              run(() => (mode ? adapter.openOperation(id, { mode }) : adapter.openOperation(id)))
            }
          >
            {resolve(intents[intent])} · {label}
            {destination.kind !== "environment" && destination.projectName ? (
              <span dir="auto"> · {destination.projectName}</span>
            ) : null}
          </SkillsAction>
        );
      })}
    </div>
  );
}

type OperationProps = {
  readonly adapter: SkillsViewProps["adapter"];
  readonly view: SkillsOperationView;
};

export function SkillsOperation({ adapter, view }: OperationProps) {
  const gt = useGT();
  const resolve = useMessages();
  const title = useSkillsOperationTitle();
  const run = useSkillsOperationAction(adapter);
  return (
    <div className="space-y-3 text-sm wrap-anywhere">
      <h3 className="font-medium">{title(view.title)}</h3>
      {view.state === "ready" ? <ReadyOperation view={view} adapter={adapter} /> : null}
      {view.state === "preparing" ? <p role="status">{gt("Preparing review…")}</p> : null}
      {view.state === "submitting" ? <p role="status">{gt("Applying operation…")}</p> : null}
      {view.state === "settled" ? (
        <>
          <p role="status">{resolve(operationStatusLabels[view.status])}</p>
          <ul className="list-inside list-disc">
            {view.targets.map(({ status, reason }, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- The receipt exposes target outcomes by position.
              <li key={index}>
                {resolve(operationStatusLabels[status])}
                {reason ? <> · {resolve(operationReasonLabels[reason])}</> : null}
              </li>
            ))}
          </ul>
          <SkillsOperationRecordActions adapter={adapter} item={view} />
        </>
      ) : null}
      {view.state === "refused" || view.state === "unchanged" ? (
        <>
          <p role="status">{resolve(operationReasonLabels[view.reason])}</p>
          {view.correctiveCommand ? <CorrectiveCommand command={view.correctiveCommand} /> : null}
          {view.title.direction === "repair" ? (
            <RepairChoices
              adapter={adapter}
              options={view.dispositions}
              selected={view.title.disposition}
            />
          ) : null}
          {view.overwriteEdited ? (
            <SkillsAction
              capability={view.overwriteEdited}
              onClick={() => run(() => adapter.setOperationChoice({ overwriteEdited: true }))}
            >
              {gt("Overwrite local edits")}
            </SkillsAction>
          ) : null}
          {view.switchToCopy ? (
            <SwitchToCopy adapter={adapter} capability={view.switchToCopy} />
          ) : null}
        </>
      ) : null}
      {view.state === "interrupted" ? (
        <>
          <p role="status">{resolve(operationInterruptionLabels[view.kind])}</p>
          {view.reason ? <p>{resolve(operationReasonLabels[view.reason])}</p> : null}
          {view.tryAgain ? (
            <SkillsAction capability={view.tryAgain} onClick={() => run(adapter.retryOperation)}>
              {gt("Try again")}
            </SkillsAction>
          ) : null}
        </>
      ) : null}
      {"previewAgain" in view ? (
        <SkillsAction
          capability={view.previewAgain}
          onClick={() => run(adapter.previewOperationAgain)}
        >
          {gt("Preview again")}
        </SkillsAction>
      ) : null}
      {"openHistory" in view ? (
        <SkillsAction
          capability={view.openHistory}
          onClick={() => run(adapter.openOperationHistory)}
        >
          {resolve(operationHistoryLabel)}
        </SkillsAction>
      ) : null}
    </div>
  );
}

type ReadyView = Extract<SkillsOperationView, { state: "ready" }>;

function ReadyOperation({
  adapter,
  view,
}: {
  readonly adapter: OperationProps["adapter"];
  readonly view: ReadyView;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const run = useSkillsOperationAction(adapter);
  const aliasReasonId = useId();
  const { choices, title, repair } = view;
  return (
    <>
      {choices.modes.length ? (
        <div
          role="group"
          aria-label={gt("Install mode")}
          className="flex flex-wrap items-start gap-2"
        >
          {choices.modes.map(({ mode, capability }) => (
            <SkillsAction
              key={mode}
              capability={capability}
              pressed={mode === choices.selectedMode}
              onClick={() => run(() => adapter.setOperationChoice({ mode }))}
            >
              {resolve(operationModes[mode])}
            </SkillsAction>
          ))}
        </div>
      ) : null}
      {title.direction === "repair" ? (
        <RepairChoices
          adapter={adapter}
          options={choices.dispositions}
          selected={choices.selectedDisposition}
        />
      ) : null}
      {choices.claudeAlias ? (
        <div>
          <label className="flex items-center gap-2">
            <Checkbox
              checked={choices.claudeAlias.value}
              disabled={!choices.claudeAlias.capability.enabled}
              aria-describedby={choices.claudeAlias.capability.enabled ? undefined : aliasReasonId}
              onCheckedChange={(claudeAlias) =>
                run(() => adapter.setOperationChoice({ claudeAlias }))
              }
            />
            {gt("Add the Claude alias")}
          </label>
          <SkillsDisabledReason capability={choices.claudeAlias.capability} id={aliasReasonId} />
        </div>
      ) : null}
      {view.setupKeepsDirectories ? (
        <p>{gt("Undo keeps the directories created during setup.")}</p>
      ) : null}
      {view.overwritesLocalEdits ? (
        <p className="font-medium">{gt("This will overwrite local edits.")}</p>
      ) : null}
      {view.linkNotice ? (
        <>
          <p>{gt("Some providers may ignore symlinks that point outside the checkout.")}</p>
          {view.linkNotice.claudeAliasMissing ? (
            <p>
              {gt(
                "The Claude alias is missing. Run setup with the Claude alias to make linked skills visible to Claude.",
              )}
            </p>
          ) : null}
        </>
      ) : null}
      {view.linkNotice && view.switchToCopy ? (
        <SwitchToCopy adapter={adapter} capability={view.switchToCopy} />
      ) : null}
      {repair?.releasesOwnership ? <p>{gt("T3 Code will stop managing this copy.")}</p> : null}
      {repair?.dropsSavedUndo ? <p>{gt("The saved Undo will be discarded.")}</p> : null}
      {repair?.checkoutGone ? <p>{gt("The original checkout is gone.")}</p> : null}
      {repair?.checkoutUnregistered ? <p>{gt("This checkout is no longer registered.")}</p> : null}
      {repair?.manualClear ? (
        <p>{gt("Clear the conflicting path manually before restoring the copy.")}</p>
      ) : null}
      <ul className="space-y-2">
        {view.targets.map((target) => (
          <li key={target.path} className="space-y-1 rounded-lg border border-border p-2">
            <p dir="auto" className="font-medium">
              {target.leaf}
            </p>
            <code dir="auto">{target.path}</code>
            <p>
              {gt("{before} → {after}", {
                before: resolve(targetKinds[target.before]),
                after: resolve(targetKinds[target.after]),
              })}
            </p>
            {target.revisionChange ? <p>{gt("The skill revision will change.")}</p> : null}
            {target.notice &&
            !(target.notice === "claude-alias" && view.linkNotice?.claudeAliasMissing) ? (
              <p>{resolve(operationReasonLabels[target.notice])}</p>
            ) : null}
            <SkillsGitEffect
              target={target}
              removing={
                target.after === "absent" || title.intent === "unlink" || title.intent === "forget"
              }
            />
          </li>
        ))}
      </ul>
      <p>
        {view.undoAvailable
          ? gt("Undo is available for this operation.")
          : gt("Undo is unavailable for this operation.")}
      </p>
      {view.retryNotice ? (
        <p role="status">{resolve(operationReasonLabels[view.retryNotice])}</p>
      ) : null}
      <div className="flex flex-wrap items-start gap-2">
        <SkillsAction
          variant="default"
          capability={view.confirm}
          onClick={() => run(() => adapter.confirmOperation(view.confirmToken))}
        >
          {gt("Confirm")}
        </SkillsAction>
        <Button size="sm" variant="ghost" onClick={adapter.closeOperation}>
          {gt("Cancel")}
        </Button>
      </div>
    </>
  );
}

function RepairChoices({
  adapter,
  options,
  selected,
}: {
  readonly adapter: OperationProps["adapter"];
  readonly options: ReadyView["choices"]["dispositions"];
  readonly selected: SkillsOperationTitle["disposition"];
}) {
  const gt = useGT();
  const resolve = useMessages();
  const run = useSkillsOperationAction(adapter);
  if (!options.length) return null;
  return (
    <div
      role="group"
      aria-label={gt("Repair options")}
      className="flex flex-wrap items-start gap-2"
    >
      {options.map(({ value, capability }) => (
        <SkillsAction
          key={value}
          capability={capability}
          pressed={value === selected}
          onClick={() => run(() => adapter.setOperationChoice({ disposition: value }))}
        >
          {resolve(dispositions[value])}
        </SkillsAction>
      ))}
    </div>
  );
}

function SwitchToCopy({
  adapter,
  capability,
}: {
  readonly adapter: OperationProps["adapter"];
  readonly capability: SkillsOperationCapability;
}) {
  const gt = useGT();
  const run = useSkillsOperationAction(adapter);
  return (
    <SkillsAction capability={capability} onClick={() => run(adapter.switchOperationToCopy)}>
      {gt("Switch to Copy")}
    </SkillsAction>
  );
}

function CorrectiveCommand({ command }: { readonly command: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <code dir="ltr" className="select-all rounded bg-muted px-2 py-1 font-mono">
        {command}
      </code>
      <Button
        size="xs"
        variant="outline"
        aria-label={gt("Copy command")}
        onClick={() => copyToClipboard(command)}
      >
        {isCopied ? gt("Copied") : gt("Copy command")}
      </Button>
    </div>
  );
}

type OperationRecord = Pick<SkillsOperationHistoryItem, "opId" | "title" | "undo" | "repair"> & {
  readonly refresh: SkillsOperationCapability | null;
};

export function SkillsOperationRecordActions({
  adapter,
  item,
}: {
  readonly adapter: OperationProps["adapter"];
  readonly item: OperationRecord;
}) {
  const gt = useGT();
  const run = useSkillsOperationAction(adapter);
  const { opId, undo, repair, refresh } = item;
  return (
    <div className="flex flex-wrap items-start gap-2">
      {refresh ? (
        <SkillsAction
          capability={refresh}
          onClick={() => run(() => adapter.refreshOperation(opId))}
        >
          {gt("Refresh")}
        </SkillsAction>
      ) : null}
      {undo ? (
        <SkillsAction
          capability={undo}
          onClick={() => run(() => adapter.previewOperationUndo(opId, "undo"))}
        >
          {gt("Undo")}
        </SkillsAction>
      ) : null}
      {repair && item.title.mode === "copy" ? (
        <SkillsAction
          capability={repair}
          onClick={() => run(() => adapter.previewOperationUndo(opId, "repair"))}
        >
          {gt("Repair")}
        </SkillsAction>
      ) : null}
    </div>
  );
}
