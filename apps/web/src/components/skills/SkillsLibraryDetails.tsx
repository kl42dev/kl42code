import type {
  SkillsPackageTarget,
  SkillsSelectionEditIntent,
  SkillsTargetId,
} from "@t3tools/client-runtime/state/skillsManager";
import type { LibrarySelectionPreview } from "@t3tools/contracts/library";
import { msg, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { LibraryMcpAuthor } from "../settings/LibraryMcpAuthor";
import { ProjectLibrary } from "../settings/ProjectLibrary";
import { SkillsCheckoutSummary } from "./SkillsCheckoutDetail";
import { useSkillSpaceLabel } from "./SkillsRows";
import {
  SkillsAction,
  SkillsDisabledReason,
  useSkillsFeedback,
  useSkillsReason,
} from "./SkillsFeedback";
import { BlockedMcp, LockedComponents, SelectionEntryText } from "./SkillsSelectionEntries";
import type { SkillsDetailProps } from "./useSkillsManager";

const selectionLabels = {
  component: msg("Select component"),
  whole: msg("Select whole package"),
  "remove-component": msg("Remove component"),
  "remove-package": msg("Remove package"),
  clear: msg("Clear all"),
} satisfies Record<SkillsSelectionEditIntent, string>;

export function SkillsLocalDetail({ detail, adapter, snapshot }: SkillsDetailProps<"local">) {
  const gt = useGT();
  const spaceLabel = useSkillSpaceLabel();
  const resolve = useMessages();
  const reason = useSkillsReason();
  const feedback = useSkillsFeedback();
  const { ref, revision, review, selection, selected, tools, removeSelectionEntries } = detail;
  const { target, localSelectionEdits: edits } = snapshot;
  const [reviewTarget, setReviewTarget] = useState<SkillsTargetId | null>(() =>
    review ? target.id : null,
  );
  const [targetChanged, setTargetChanged] = useState(false);

  function preview(run: () => ReturnType<typeof adapter.previewSelectionIntent>) {
    if (!review) setReviewTarget(target.id);
    setTargetChanged(false);
    void run().then(feedback);
  }

  return (
    <>
      <h3 className="font-medium wrap-anywhere">{revision.summary.name ?? ref.packageId}</h3>
      <p className="text-sm wrap-anywhere text-muted-foreground">
        {ref.packageId} · {ref.revisionId}
      </p>
      <ul className="space-y-1 text-sm wrap-anywhere">
        {revision.components.map((component) => (
          <li key={component.id}>
            {component.exposedName} · {component.id} · {component.digest}
          </li>
        ))}
      </ul>
      {target.project ? <SkillsCheckoutSummary pin={detail.checkout} /> : null}
      <div className="space-y-3 border-t border-border pt-3">
        {selection ? (
          <>
            <h4 className="font-medium">{gt("Saved project selection")}</h4>
            {selected ? (
              <p className="text-sm wrap-anywhere text-muted-foreground">
                {selected.kind === "whole"
                  ? gt("Whole package")
                  : selected.kind === "components"
                    ? selected.ids.join(", ")
                    : gt("Not selected")}
              </p>
            ) : null}
          </>
        ) : null}
        <div className="flex flex-wrap items-start gap-2">
          {(["component", "whole", "remove-component", "remove-package", "clear"] as const).map(
            (intent) =>
              (!ref.componentId && (intent === "component" || intent === "remove-component")) ||
              (intent === "clear" &&
                (!edits.clear || edits.clear.reason === "needs-detail")) ? null : (
                <SkillsAction
                  key={intent}
                  capability={edits[intent]}
                  onClick={() => preview(() => adapter.previewSelectionIntent(intent))}
                >
                  {resolve(selectionLabels[intent])}
                </SkillsAction>
              ),
          )}
        </div>
        {removeSelectionEntries?.length ? (
          <div className="space-y-1 text-sm">
            <h4 className="font-medium">
              {review ? gt("Draft selection") : gt("Selection entries")}
            </h4>
            <ul className="space-y-1">
              {removeSelectionEntries.map((entry) => (
                <li
                  key={JSON.stringify([entry.packageId, entry.revisionId])}
                  className="flex flex-wrap items-start gap-2 wrap-anywhere"
                >
                  <span>
                    <SelectionEntryText entry={entry} />
                  </span>
                  <SkillsAction
                    size="xs"
                    capability={entry.remove}
                    onClick={() => preview(() => adapter.previewRemoveSelection(entry))}
                  >
                    {gt("Remove {name}", { name: entry.packageId })}
                  </SkillsAction>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {review ? (
          <>
            <h4 className="font-medium">{gt("Review selection changes")}</h4>
            <SelectionPreview preview={review.preview} />
            {targetChanged ? (
              <p role="alert" className="text-sm">
                {reason("target-changed")}
              </p>
            ) : null}
            <div className="flex flex-wrap items-start gap-2">
              <SkillsAction
                capability={edits.commit}
                onClick={() => {
                  if (reviewTarget === null) return;
                  void adapter.commitSelection(reviewTarget).then((result) => {
                    if (!result.ok && result.error === "target-changed") setTargetChanged(true);
                    else feedback(result);
                  });
                }}
              >
                {gt("Save reviewed selection")}
              </SkillsAction>
              <SkillsAction
                capability={edits.discard}
                onClick={() => {
                  adapter.discardSelectionReview();
                  setTargetChanged(false);
                  setReviewTarget(null);
                }}
              >
                {gt("Discard selection review")}
              </SkillsAction>
            </div>
          </>
        ) : null}
      </div>
      <div className="flex flex-wrap items-start gap-2">
        {tools ? (
          <SkillsAction capability={tools} onClick={() => adapter.openPackageTools(ref)}>
            {gt("Package tools")}
          </SkillsAction>
        ) : null}
        {snapshot.teams.map((team) => (
          <SkillsAction
            key={team.ref.scope}
            capability={team.publish}
            onClick={() => void adapter.previewPublish(ref, team.ref).then(feedback)}
          >
            {gt("Review publish to {source}", {
              source: spaceLabel(team.spaceLabel),
            })}
          </SkillsAction>
        ))}
      </div>
    </>
  );
}

function SelectionPreview({ preview }: { readonly preview: LibrarySelectionPreview }) {
  const gt = useGT();
  const reason = useSkillsReason();
  return (
    <div className="space-y-2 text-sm wrap-anywhere">
      <p>
        {gt("Project")} · {preview.projectId} · {gt("Selection generation")} ·{" "}
        {preview.baseGeneration}
      </p>
      <ul className="space-y-1">
        {preview.changes.map((change) => (
          <li key={JSON.stringify([change.packageId, change.componentId, change.change])}>
            {change.packageId}/{change.componentId} · {reason(change.change)}
            {change.fromRevisionId ? (
              <>
                {" "}
                · {gt("From revision")} {change.fromRevisionId}
              </>
            ) : null}
            {change.toRevisionId ? (
              <>
                {" "}
                · {gt("To revision")} {change.toRevisionId}
              </>
            ) : null}
          </li>
        ))}
      </ul>
      {preview.conflicts.map((conflict) => (
        <div key={JSON.stringify(conflict)} className="space-y-1 text-destructive">
          {conflict._tag === "ExposedNameCollision" ? (
            <>
              <p>
                {gt("Exposed name collision")} · {conflict.exposedName}
              </p>
              <ul>
                {conflict.components.map((item) => (
                  <li key={JSON.stringify([item.packageId, item.componentId])}>
                    {item.packageId}/{item.componentId}
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p>
              {gt("Component version conflict")} · {conflict.packageId}/{conflict.componentId} ·{" "}
              {conflict.revisionIds.join(", ")}
            </p>
          )}
        </div>
      ))}
      {preview.blockedMcp ? <BlockedMcp components={preview.blockedMcp} /> : null}
      {preview.locked.length ? <h5 className="font-medium">{gt("Locked components")}</h5> : null}
      <LockedComponents components={preview.locked} />
    </div>
  );
}

export function SkillsLocalPackageTools({
  target,
  detail,
  adapter,
  snapshot,
}: SkillsDetailProps<"package"> & {
  readonly target: Extract<SkillsPackageTarget, { kind: "local" }>;
}) {
  const gt = useGT();
  const feedback = useSkillsFeedback();
  const { controls } = snapshot;
  const { environmentId, project } = snapshot.target;
  const selected = target.ref && snapshot.rows.find((row) => row.ref === target.ref);
  return (
    <div className="min-w-0 space-y-4">
      {project ? (
        <>
          <h3 className="font-medium">{gt("Registered checkout")}</h3>
          <p className="text-sm wrap-anywhere text-muted-foreground">{project.workspaceRoot}</p>
          <SkillsAction
            capability={controls.openRegisteredCheckout}
            onClick={() => void adapter.openCheckout(true).then(feedback)}
          >
            {gt("Inspect registered checkout")}
          </SkillsAction>
          <SkillsDisabledReason capability={detail.tools} />
          <ProjectLibrary
            key={project.projectId}
            environmentId={environmentId}
            projectId={project.projectId}
            connected={detail.tools.enabled}
          />
        </>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            {gt("Choose a project checkout for saved Library selections.")}
          </p>
          <SkillsDisabledReason capability={detail.tools} />
          <LibraryMcpAuthor
            key={environmentId}
            environmentId={environmentId}
            connected={detail.tools.enabled}
            onAuthored={adapter.refresh}
          />
        </>
      )}
      {selected ? (
        <SkillsAction capability={selected.open} onClick={() => adapter.openDetail(selected.ref)}>
          {selected.name}
        </SkillsAction>
      ) : null}
    </div>
  );
}
