import type {
  SkillsPackageTarget,
  SkillsSelectionIntent,
  SkillsTargetId,
} from "@t3tools/client-runtime/state/skillsManager";
import type {
  LibraryBlockedMcpComponent,
  LibraryLockedComponent,
  LibrarySelectionEntry,
  LibrarySelectionPreview,
} from "@t3tools/contracts/library";
import type { LibraryCheckoutPin as CheckoutPin } from "@t3tools/contracts/libraryRpc";
import { msg, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { LibraryMcpAuthor } from "../settings/LibraryMcpAuthor";
import { ProjectLibrary } from "../settings/ProjectLibrary";
import {
  SkillsAction,
  SkillsDisabledReason,
  useSkillsFeedback,
  useSkillsReason,
} from "./SkillsFeedback";
import type { SkillsDetailProps, SkillsViewProps } from "./useSkillsManager";

const lockLabels = {
  absent: msg("No checkout lock"),
  valid: msg("Lock is current."),
  missing: msg("Lock missing"),
  stale: msg("Lock is stale"),
  invalid: msg("Lock is invalid"),
  unavailable: msg("Unavailable"),
  conflict: msg("Selection conflict"),
  "declaration-invalid": msg("Invalid t3.json declaration"),
} satisfies Record<CheckoutPin["status"], string>;

function SelectionEntryText({ entry }: { readonly entry: LibrarySelectionEntry }) {
  const gt = useGT();
  return (
    <>
      {entry.packageId} · {entry.revisionId} ·{" "}
      {entry.componentIds?.join(", ") ?? gt("Whole package")}
    </>
  );
}

function LockedComponents({
  components,
}: {
  readonly components: readonly LibraryLockedComponent[];
}) {
  const gt = useGT();
  if (!components.length) return null;
  return (
    <ul className="space-y-1">
      {components.map((component) => (
        <li
          key={JSON.stringify([component.packageId, component.revisionId, component.componentId])}
        >
          {component.exposedName} · {component.packageId}/{component.componentId} ·{" "}
          {component.revisionId} · {component.digest} ·{" "}
          {component.via === "dependency" ? gt("Dependency") : gt("Selected")}
        </li>
      ))}
    </ul>
  );
}

function BlockedMcp({
  components,
}: {
  readonly components: readonly LibraryBlockedMcpComponent[];
}) {
  const gt = useGT();
  const reason = useSkillsReason();
  if (!components.length) return null;
  return (
    <ul className="space-y-1">
      {components.map((component) => (
        <li
          key={JSON.stringify([component.packageId, component.revisionId, component.componentId])}
        >
          {gt("Blocked MCP")} · {component.packageId}/{component.componentId} ·{" "}
          {component.revisionId}
          {component.reason ? <> · {reason(component.reason)}</> : null}
        </li>
      ))}
    </ul>
  );
}

function SkillsCheckoutSummary({ pin }: { readonly pin: CheckoutPin | null }) {
  const gt = useGT();
  const resolve = useMessages();
  if (pin?.checkoutState === "worktree-missing") return <p>{gt("Worktree missing")}</p>;
  if (pin === null) return <p>{gt("Checkout lock status unknown")}</p>;
  return (
    <div className="space-y-1 text-sm wrap-anywhere text-muted-foreground">
      <p>{resolve(lockLabels[pin.status])}</p>
      <p>
        {pin.applies === "repository"
          ? gt("Applies: checkout declaration (t3.json)")
          : pin.applies === "environment"
            ? gt("Applies: environment selection")
            : gt("Applies: nothing selected")}
      </p>
      {pin.applies === "repository" && pin.lockGeneration !== null ? (
        <p>
          {gt("Lock generation")} · {pin.lockGeneration}
        </p>
      ) : null}
      {pin.lockDigest ? <p>{pin.lockDigest}</p> : null}
      {pin.selection.length ? (
        <>
          <p>{gt("Declared selection")}</p>
          <ul>
            {pin.selection.map((entry) => (
              <li key={JSON.stringify([entry.packageId, entry.revisionId])}>
                <SelectionEntryText entry={entry} />
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <LockedComponents components={pin.locked} />
      {pin.blockedMcp ? <BlockedMcp components={pin.blockedMcp} /> : null}
    </div>
  );
}

export function SkillsCheckoutDetail({ detail, adapter, snapshot }: SkillsDetailProps<"checkout">) {
  const gt = useGT();
  const reason = useSkillsReason();
  const feedback = useSkillsFeedback();
  const worktree = !detail.registered && snapshot.target.checkout?.kind === "worktree";
  return (
    <>
      <h3 className="font-medium">
        {worktree ? gt("Thread worktree") : gt("Registered checkout")}
      </h3>
      <p className="text-sm wrap-anywhere">{detail.path}</p>
      <SkillsCheckoutSummary pin={detail.pin} />
      {detail.pinUnavailableReason ? (
        <p className="text-sm text-muted-foreground">{reason(detail.pinUnavailableReason)}</p>
      ) : null}
      {worktree ? (
        <p className="text-sm text-muted-foreground">{gt("Worktree locks are read-only here.")}</p>
      ) : null}
      {detail.registered ? (
        <SkillsAction
          capability={snapshot.controls.writeLock}
          onClick={() => void adapter.writeLock().then(feedback)}
        >
          {gt("Write checkout lock")}
        </SkillsAction>
      ) : null}
    </>
  );
}

const selectionLabels = {
  component: msg("Select component"),
  whole: msg("Select whole package"),
  "remove-component": msg("Remove component"),
  "remove-package": msg("Remove package"),
} satisfies Record<SkillsSelectionIntent, string>;

export function SkillsLocalDetail({ detail, adapter, snapshot }: SkillsDetailProps<"local">) {
  const gt = useGT();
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
          {(["component", "whole", "remove-component", "remove-package"] as const).map((intent) =>
            !ref.componentId && (intent === "component" || intent === "remove-component") ? null : (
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
              source: team.ref.scope === "private" ? gt("Personal") : team.displayName,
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
  adapter,
  snapshot,
}: SkillsViewProps & {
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
          <SkillsDisabledReason capability={controls.openLocalTools} />
          <ProjectLibrary
            key={project.projectId}
            environmentId={environmentId}
            projectId={project.projectId}
            connected={controls.openLocalTools.enabled}
          />
        </>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            {gt("Choose a project checkout for saved Library selections.")}
          </p>
          <SkillsDisabledReason capability={controls.openLocalTools} />
          <LibraryMcpAuthor
            key={environmentId}
            environmentId={environmentId}
            connected={controls.openLocalTools.enabled}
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
