import type {
  SkillsDetail,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import { canCommitLibrarySelection } from "@t3tools/client-runtime/state/libraryWorkflow";
import type { LibrarySelectionEntry } from "@t3tools/contracts/library";
import type { LibraryCheckoutPin as CheckoutPin } from "@t3tools/contracts/libraryRpc";
import { msg, useGT, useMessages } from "gt-react";

import { LibraryCheckoutPin } from "../settings/LibraryCheckoutPin";
import { LibraryMcpAuthor } from "../settings/LibraryMcpAuthor";
import { ProjectLibrary } from "../settings/ProjectLibrary";
import { SkillsAction, useSkillsFeedback, useSkillsReason } from "./SkillsFeedback";
import type { SkillsDetailProps } from "./useSkillsManager";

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

function SkillsCheckoutSummary({ pin }: { readonly pin: CheckoutPin | null }) {
  const gt = useGT();
  const m = useMessages();
  if (pin?.checkoutState === "worktree-missing") return <p>{gt("Worktree missing")}</p>;
  if (pin === null) return <p>{gt("Checkout lock status unknown")}</p>;
  return (
    <div className="space-y-1 text-sm wrap-anywhere text-muted-foreground">
      <p>{m(lockLabels[pin.status])}</p>
      <p>
        {pin.applies === "repository"
          ? gt("Applies: checkout declaration (t3.json)")
          : pin.applies === "environment"
            ? gt("Applies: environment selection")
            : gt("Applies: nothing selected")}
      </p>
      {pin.lockDigest ? <p>{pin.lockDigest}</p> : null}
      {pin.locked.length ? (
        <ul>
          {pin.locked.map((component) => (
            <li key={JSON.stringify([component.packageId, component.componentId])}>
              {component.exposedName} · {component.revisionId} · {component.digest}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function SkillsCheckoutDetail({ detail, adapter, snapshot }: SkillsDetailProps<"checkout">) {
  const gt = useGT();
  const reason = useSkillsReason();
  const feedback = useSkillsFeedback();
  const worktree = !detail.registered && snapshot.launch.checkout === "worktree";
  return (
    <>
      <h3 className="font-medium">
        {worktree ? gt("Thread worktree") : gt("Registered checkout")}
      </h3>
      <p className="text-sm wrap-anywhere">{detail.path}</p>
      <SkillsCheckoutSummary pin={detail.pin} />
      {worktree ? (
        <p className="text-sm text-muted-foreground">{gt("Worktree locks are read-only here.")}</p>
      ) : null}
      {detail.registered && snapshot.packageTools ? (
        <SkillsAction
          reason={
            snapshot.busy
              ? reason("busy")
              : snapshot.permissions.writeLock
                ? undefined
                : reason("denied")
          }
          onClick={() => void adapter.writeLock().then(feedback)}
        >
          {gt("Write checkout lock")}
        </SkillsAction>
      ) : null}
    </>
  );
}

export function SkillsLocalDetail({ detail, adapter, snapshot }: SkillsDetailProps<"local">) {
  const gt = useGT();
  const reason = useSkillsReason();
  const feedback = useSkillsFeedback();
  const { ref, revision, selection, review } = detail;
  const { permissions, busy } = snapshot;
  const readOnly = busy
    ? reason("busy")
    : !permissions.previewSelection
      ? reason("denied")
      : undefined;
  const entries = review?.entries ?? selection?.entries ?? [];
  const matching = (entry: LibrarySelectionEntry) =>
    entry.packageId === ref.packageId && entry.revisionId === ref.revisionId;
  const preview = (next: readonly LibrarySelectionEntry[]) =>
    void adapter.previewSelection(next).then(feedback);
  const add = (componentId: typeof ref.componentId) => {
    const existing = entries.find(matching);
    if (componentId && existing && !existing.componentIds) return;
    preview([
      ...entries.filter((entry) => !matching(entry)),
      {
        packageId: ref.packageId,
        revisionId: ref.revisionId,
        ...(componentId
          ? { componentIds: [...new Set([...(existing?.componentIds ?? []), componentId])] }
          : {}),
      },
    ]);
  };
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
      {snapshot.launch.project ? <SkillsCheckoutSummary pin={detail.checkout} /> : null}
      {selection ? (
        <div className="space-y-3 border-t border-border pt-3">
          <h4 className="font-medium">{gt("Saved project selection")}</h4>
          <ul className="space-y-1 text-sm wrap-anywhere">
            {selection.entries.map((entry) => (
              <li key={JSON.stringify([entry.packageId, entry.revisionId])}>
                {entry.packageId} · {entry.revisionId} ·{" "}
                {entry.componentIds?.join(", ") ?? gt("Whole package")}
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            {ref.componentId ? (
              <SkillsAction reason={readOnly} onClick={() => add(ref.componentId)}>
                {gt("Select component")}
              </SkillsAction>
            ) : null}
            <SkillsAction reason={readOnly} onClick={() => add(null)}>
              {gt("Select whole package")}
            </SkillsAction>
            {entries.length ? (
              <SkillsAction reason={readOnly} onClick={() => preview([])}>
                {gt("Clear selection draft")}
              </SkillsAction>
            ) : null}
          </div>
          {review ? (
            <>
              <h4 className="font-medium">{gt("Review selection changes")}</h4>
              <ul className="space-y-1 text-sm wrap-anywhere">
                {review.preview.changes.map((change) => (
                  <li key={JSON.stringify([change.packageId, change.componentId, change.change])}>
                    {change.packageId}/{change.componentId} · {reason(change.change)}
                  </li>
                ))}
                {review.preview.conflicts.map((conflict) => (
                  <li key={JSON.stringify(conflict)}>
                    {conflict._tag === "ExposedNameCollision"
                      ? conflict.exposedName
                      : `${conflict.packageId}/${conflict.componentId}`}
                  </li>
                ))}
                {review.preview.blockedMcp?.map((component) => (
                  <li
                    key={JSON.stringify([
                      component.packageId,
                      component.revisionId,
                      component.componentId,
                    ])}
                  >
                    {gt("Blocked MCP")} · {component.packageId}/{component.componentId}
                  </li>
                ))}
              </ul>
              <div className="flex flex-wrap gap-2">
                <SkillsAction
                  reason={
                    busy
                      ? reason("busy")
                      : !permissions.commitSelection
                        ? reason("denied")
                        : !canCommitLibrarySelection(review.preview)
                          ? gt("Resolve selection conflicts before saving.")
                          : undefined
                  }
                  onClick={() => void adapter.commitSelection().then(feedback)}
                >
                  {gt("Save reviewed selection")}
                </SkillsAction>
                <SkillsAction onClick={() => adapter.openDetail(ref)}>
                  {gt("Discard selection review")}
                </SkillsAction>
              </div>
            </>
          ) : null}
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <SkillsAction
          reason={
            snapshot.permissions.list || snapshot.permissions.previewExport
              ? undefined
              : reason("denied")
          }
          onClick={() => adapter.openPackageTools(ref)}
        >
          {gt("Package tools")}
        </SkillsAction>
        {snapshot.teams
          .filter((team) => team.status === "ready")
          .map((team) => (
            <SkillsAction
              key={team.ref.scope}
              reason={
                busy ? reason("busy") : permissions.previewExport ? undefined : reason("denied")
              }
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

export function SkillsLocalPackageTools({
  detail,
  adapter,
  snapshot,
}: {
  readonly detail?: Extract<SkillsDetail, { kind: "package" }>;
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
}) {
  const gt = useGT();
  const reason = useSkillsReason();
  const feedback = useSkillsFeedback();
  const { project } = snapshot.launch;
  const { environmentId } = snapshot.context;
  const readRevision = adapter.canUsePackageTools("readRevision");
  const localRef = detail?.target.kind === "local" ? detail.target.ref : null;
  const revision = localRef && snapshot.rows.find((row) => row.ref === localRef);
  return (
    <div className="min-w-0 space-y-4">
      {project ? (
        <>
          <h4 className="font-medium">{gt("Registered checkout")}</h4>
          <p className="text-sm wrap-anywhere text-muted-foreground">{project.workspaceRoot}</p>
          {adapter.canUsePackageTools("inspectCheckout") ? (
            <>
              <SkillsAction onClick={() => void adapter.openCheckout(true).then(feedback)}>
                {gt("Inspect registered checkout")}
              </SkillsAction>
              <LibraryCheckoutPin
                key={project.projectId}
                environmentId={environmentId}
                projectId={project.projectId}
                connected
              />
            </>
          ) : (
            <p className="text-sm text-muted-foreground">{reason("denied")}</p>
          )}
          {adapter.canUsePackageTools("list") ||
          adapter.canUsePackageTools("inspect") ||
          adapter.canUsePackageTools("inspectSource") ||
          adapter.canUsePackageTools("previewTransfer") ? (
            <ProjectLibrary
              key={project.projectId}
              environmentId={environmentId}
              projectId={project.projectId}
              connected
            />
          ) : null}
        </>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            {gt("Choose a project checkout for saved Library selections.")}
          </p>
          {adapter.canUsePackageTools("list") ? (
            <LibraryMcpAuthor
              environmentId={environmentId}
              connected
              onAuthored={adapter.refresh}
            />
          ) : null}
        </>
      )}
      {localRef && revision && readRevision ? (
        <SkillsAction onClick={() => adapter.openDetail(localRef)}>{revision.name}</SkillsAction>
      ) : null}
    </div>
  );
}
