import type {
  SkillsConnectActions,
  SkillsManagerAdapter,
  SkillsPackageTarget,
} from "@t3tools/client-runtime/state/skillsManager";
import type { ConnectRegistryScope } from "@t3tools/contracts/connectRegistry";
import { useGT } from "gt-react";
import { useState } from "react";

import { useRevisionPublisherText } from "../settings/ConnectRegistryParts";
import { LibrarySettings } from "../settings/LibrarySettings";
import { Button } from "../ui/button";
import {
  SkillsAction,
  SkillsDisabledReason,
  useSkillsFeedback,
  useSkillsReason,
} from "./SkillsFeedback";
import { useSkillChipLabel, useSkillSpaceLabel } from "./SkillsRows";
import type { SkillsDetailProps } from "./useSkillsManager";

export function SkillsConnectDetail({
  detail,
  adapter,
}: Pick<SkillsDetailProps<"connect">, "detail" | "adapter">) {
  const gt = useGT();
  const chipLabel = useSkillChipLabel();
  const spaceLabel = useSkillSpaceLabel();
  const publisher = useRevisionPublisherText();
  const { action, row } = detail;
  const chip = row.chips.find((entry) => entry.ref.source.scope === action?.source.scope);
  const selected = detail.remoteActions?.find(
    ({ ref }) => ref.source.scope === action?.source.scope,
  );
  const component = "componentId" in row.ref ? row.ref.componentId : null;
  const comparison = selected && component ? adapter.compareHead(selected.ref, component) : null;
  return (
    <>
      <h3 className="font-medium wrap-anywhere">{row.name}</h3>
      {row.description ? <p className="text-sm wrap-anywhere">{row.description}</p> : null}
      {detail.spaceLabel ? (
        <p className="text-sm wrap-anywhere text-muted-foreground">
          {spaceLabel(detail.spaceLabel)}
        </p>
      ) : null}
      {chip && action ? (
        <div className="space-y-1 text-sm wrap-anywhere text-muted-foreground">
          <p>
            {chipLabel(chip)} · {publisher(chip.publisher ?? undefined)}
          </p>
          <p>
            <time dateTime={chip.publishedAt}>{chip.publishedAt}</time>
          </p>
          <p>
            {action.packageId} · {action.revisionId}
          </p>
          {comparison === "present" ? (
            <p>{gt("The latest revision includes this skill.")}</p>
          ) : null}
          {comparison === "removed" ? (
            <p>{gt("The latest revision no longer includes this skill.")}</p>
          ) : null}
        </div>
      ) : null}
      {selected ? (
        <RevisionActions key={JSON.stringify(selected.ref)} action={selected} adapter={adapter} />
      ) : null}
      <div className="flex flex-wrap items-start gap-2">
        {detail.tools ? (
          <SkillsAction
            capability={detail.tools}
            onClick={() => adapter.openPackageTools(row.ref, action?.source)}
          >
            {gt("Package tools")}
          </SkillsAction>
        ) : null}
        {!selected || row.chips.length > 1
          ? detail.remoteActions?.map((entry) => {
              const source = row.chips.find(
                (chip) => chip.ref.source.scope === entry.ref.source.scope,
              );
              return (
                <SkillsAction
                  key={entry.ref.source.scope}
                  capability={entry.open}
                  onClick={() => adapter.openDetail(row.ref, entry.ref.source)}
                >
                  {source ? chipLabel(source) : gt("WS Connect")}
                </SkillsAction>
              );
            })
          : null}
      </div>
    </>
  );
}

function RevisionActions({
  action,
  adapter,
}: {
  readonly action: SkillsConnectActions;
  readonly adapter: SkillsManagerAdapter;
}) {
  const gt = useGT();
  const feedback = useSkillsFeedback();
  const [confirmRemove, setConfirmRemove] = useState(false);
  return (
    <div className="flex flex-wrap items-start gap-2">
      {action.pull.map((destination) => (
        <SkillsAction
          key={destination.environmentId}
          capability={destination.capability}
          onClick={() =>
            void adapter.previewPull(action.ref, destination.environmentId).then(feedback)
          }
        >
          {gt("Review pull to {destination}", { destination: destination.label })}
        </SkillsAction>
      ))}
      <SkillsAction
        capability={action.continueHead}
        onClick={() => adapter.continueHead(action.ref)}
      >
        {gt("Continue revision")}
      </SkillsAction>
      {confirmRemove ? (
        <>
          <SkillsAction
            variant="destructive"
            capability={action.remove}
            onClick={() => {
              void adapter.removeRevision(action.ref).then((result) => {
                feedback(result);
                if (result.ok) setConfirmRemove(false);
              });
            }}
          >
            {gt("Confirm removal")}
          </SkillsAction>
          <Button size="sm" variant="ghost" onClick={() => setConfirmRemove(false)}>
            {gt("Cancel")}
          </Button>
        </>
      ) : (
        <SkillsAction capability={action.remove} onClick={() => setConfirmRemove(true)}>
          {gt("Remove revision")}
        </SkillsAction>
      )}
    </div>
  );
}

export function SkillsRelayReview({
  detail,
  adapter,
  snapshot,
}: SkillsDetailProps<"pull" | "publish">) {
  const gt = useGT();
  const feedback = useSkillsFeedback();
  const label = (scope: ConnectRegistryScope) =>
    scope === "private"
      ? gt("Personal")
      : (snapshot.teams.find((team) => team.ref.scope === scope)?.displayName ?? gt("WS Connect"));
  const { review } = detail;
  const coordinates = detail.kind === "pull" ? detail.review.ref : detail.review;
  const source =
    detail.kind === "pull" ? label(detail.review.ref.source.scope) : detail.sourceEnvironmentLabel;
  const destination =
    detail.kind === "pull" ? detail.destinationLabel : label(detail.review.destination.scope);
  return (
    <>
      <h3 className="font-medium">
        {detail.kind === "pull" ? gt("Review pull") : gt("Review publish")}
      </h3>
      <dl className="text-sm wrap-anywhere">
        <dt className="text-muted-foreground">{gt("Source")}</dt>
        <dd>{source}</dd>
        <dt className="mt-2 text-muted-foreground">{gt("Destination")}</dt>
        <dd>{destination}</dd>
        <dt className="mt-2 text-muted-foreground">{gt("Package revision")}</dt>
        <dd>
          {coordinates.packageId} · {coordinates.revisionId}
        </dd>
      </dl>
      <p className="text-xs text-muted-foreground">
        {gt("Files")} · {review.files.length} · {review.totalBytes} B
      </p>
      {review.files.length ? (
        <ul className="max-h-72 space-y-1 overflow-y-auto text-sm wrap-anywhere">
          {review.files.map((file) => (
            <li key={file.path}>
              {file.path} · {file.size} B · {file.sha256}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex flex-wrap items-start gap-2">
        <SkillsAction
          capability={snapshot.controls.confirmRelayReview}
          onClick={() => void adapter.confirmRelayReview().then(feedback)}
        >
          {detail.kind === "pull" ? gt("Import confirmed revision") : gt("Publish revision")}
        </SkillsAction>
        <SkillsAction capability={snapshot.controls.closeDetail} onClick={adapter.closeDetail}>
          {gt("Cancel")}
        </SkillsAction>
      </div>
    </>
  );
}

export function SkillsConnectPackages({
  detail,
  target,
  adapter,
  snapshot,
}: SkillsDetailProps<"package"> & {
  readonly target: Extract<SkillsPackageTarget, { kind: "connect" }>;
}) {
  const gt = useGT();
  const label = useSkillSpaceLabel();
  const reason = useSkillsReason();
  const publisher = useRevisionPublisherText();
  const feedback = useSkillsFeedback();
  const { spaceLabel } = detail;
  if (target.packageId === null) {
    return (
      <>
        {spaceLabel && spaceLabel.kind !== "account" ? (
          <h3 className="font-medium wrap-anywhere">{label(spaceLabel)}</h3>
        ) : null}
        <SkillsDisabledReason capability={detail.tools} />
        <div inert={!detail.tools.enabled}>
          <LibrarySettings scope={target.scope} enabled={detail.tools.enabled} />
        </div>
      </>
    );
  }
  return (
    <>
      <h3 className="font-medium wrap-anywhere">
        {spaceLabel ? `${label(spaceLabel)} · ` : null}
        {target.packageId}
      </h3>
      {detail.error ? (
        <p role="alert" className="wrap-anywhere">
          {reason(detail.error)}
        </p>
      ) : null}
      {detail.revisions.map((revision) => {
        const action = detail.remoteActions?.find(
          ({ ref }) => ref.revisionId === revision.revisionId,
        );
        return (
          <div
            key={revision.revisionId}
            className="space-y-2 border-t border-border pt-2 text-sm wrap-anywhere"
          >
            <p>
              {revision.name ?? revision.packageId} · {revision.revisionId}
            </p>
            <p className="text-muted-foreground">
              {publisher(revision.publisher)} · {revision.publishedAt}
            </p>
            {action ? <RevisionActions action={action} adapter={adapter} /> : null}
          </div>
        );
      })}
      <SkillsAction
        capability={snapshot.controls.loadPackageHistory}
        onClick={() => void adapter.loadPackageHistory().then(feedback)}
      >
        {detail.error ? gt("Retry") : gt("Load more")}
      </SkillsAction>
    </>
  );
}
