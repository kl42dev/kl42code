import type {
  ConnectSkillsActionRef,
  ConnectSkillsScopeRef,
} from "@t3tools/client-runtime/state/connectRegistry";
import type {
  SkillsDetail,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import { useHasConnectRegistryPublicConfig } from "../../cloud/wsConnect";
import { useGT } from "gt-react";
import { useState } from "react";

import { LibrarySettings } from "../settings/LibrarySettings";
import { useRevisionPublisherText } from "../settings/ConnectRegistryParts";
import { SkillsAction, useSkillsFeedback, useSkillsReason } from "./SkillsFeedback";
import { isSkillsConnectSignedOut, useSkillChipLabel } from "./SkillsRows";
import type { SkillsDetailProps } from "./useSkillsManager";

function useConnectScopeLabel(snapshot: SkillsManagerSnapshot) {
  const gt = useGT();
  return (source: ConnectSkillsScopeRef) =>
    source.scope === "private"
      ? gt("Personal")
      : (snapshot.teams.find((team) => team.ref.scope === source.scope)?.displayName ??
        source.scope);
}

export function SkillsConnectDetail({ detail, adapter, snapshot }: SkillsDetailProps<"connect">) {
  const gt = useGT();
  const chipLabel = useSkillChipLabel();
  const publisher = useRevisionPublisherText();
  const registryConfigured = useHasConnectRegistryPublicConfig();
  const { action, row } = detail;
  const chip = row.chips.find((entry) => entry.ref.source.scope === action?.source.scope);
  return (
    <>
      <h3 className="font-medium wrap-anywhere">{row.name}</h3>
      {row.description ? <p className="text-sm wrap-anywhere">{row.description}</p> : null}
      {chip && action ? (
        <>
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
          </div>
          <div className="flex flex-wrap gap-2">
            <SkillsPullAction action={action} adapter={adapter} snapshot={snapshot} />
            {registryConfigured ? (
              <SkillsAction onClick={() => adapter.openPackageTools(row.ref, action.source)}>
                {gt("Package tools")}
              </SkillsAction>
            ) : null}
            {chip.skillsNextCursor ? (
              <SkillsAction onClick={() => adapter.continueHead(action)}>
                {gt("Continue revision")}
              </SkillsAction>
            ) : null}
          </div>
        </>
      ) : row.chips.length === 0 ? (
        registryConfigured ? (
          <SkillsAction onClick={() => adapter.openPackageTools(row.ref)}>
            {gt("Package tools")}
          </SkillsAction>
        ) : null
      ) : (
        <p className="text-sm text-muted-foreground">{gt("Choose a source for this skill.")}</p>
      )}
      {row.chips.length > 1 ? (
        <div className="flex flex-wrap gap-2">
          {row.chips.map((entry) => (
            <SkillsAction
              key={entry.ref.source.scope}
              onClick={() => adapter.openDetail(row.ref, entry.ref.source)}
            >
              {chipLabel(entry)}
            </SkillsAction>
          ))}
        </div>
      ) : null}
    </>
  );
}

function SkillsPullAction({
  action,
  adapter,
  snapshot,
}: {
  readonly action: ConnectSkillsActionRef;
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
}) {
  const gt = useGT();
  const reason = useSkillsReason();
  const feedback = useSkillsFeedback();
  const status = snapshot.sources.find((source) => source.id === action.source.scope);
  const blocked = snapshot.busy
    ? reason("busy")
    : status?.stale
      ? reason("offline")
      : !snapshot.permissions.importRevision
        ? reason("destination-denied")
        : undefined;
  return (
    <SkillsAction
      reason={blocked}
      onClick={() =>
        void adapter.previewPull(action, snapshot.context.environmentId).then(feedback)
      }
    >
      {gt("Review pull")}
    </SkillsAction>
  );
}

export function SkillsRelayReview({
  detail,
  adapter,
  snapshot,
}: SkillsDetailProps<"pull" | "publish">) {
  const gt = useGT();
  const reason = useSkillsReason();
  const feedback = useSkillsFeedback();
  const label = useConnectScopeLabel(snapshot);
  const { review } = detail;
  const coordinates = detail.kind === "pull" ? detail.review.ref : detail.review;
  const source =
    detail.kind === "pull" ? label(detail.review.ref.source) : detail.review.environmentId;
  const destination =
    detail.kind === "pull" ? detail.destination : label(detail.review.destination);
  const allowed =
    detail.kind === "pull" ? snapshot.permissions.confirmPull : snapshot.permissions.confirmPublish;
  const blocked = snapshot.busy
    ? reason("busy")
    : detail.kind === "publish" && detail.review.tooLarge
      ? gt("This revision exceeds the registry limits.")
      : !allowed
        ? reason("denied")
        : undefined;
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
      <div className="flex flex-wrap gap-2">
        <SkillsAction
          reason={blocked}
          onClick={() => void adapter.confirmRelayReview().then(feedback)}
        >
          {detail.kind === "pull" ? gt("Import confirmed revision") : gt("Publish revision")}
        </SkillsAction>
        <SkillsAction onClick={adapter.closeDetail}>{gt("Cancel")}</SkillsAction>
      </div>
    </>
  );
}

export function SkillsConnectPackages({
  detail,
  adapter,
  snapshot,
}: {
  readonly detail?: Extract<SkillsDetail, { kind: "package" }>;
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
}) {
  const gt = useGT();
  const label = useConnectScopeLabel(snapshot);
  const reason = useSkillsReason();
  const publisher = useRevisionPublisherText();
  const feedback = useSkillsFeedback();
  const [remove, setRemove] = useState<ConnectSkillsActionRef | null>(null);
  if (isSkillsConnectSignedOut(snapshot)) return <p>{gt("Sign in to browse Connect skills.")}</p>;
  if (detail?.target.kind !== "connect" || detail.target.packageId === null) {
    return <LibrarySettings />;
  }
  const scope = detail.target.source.scope;
  const role = snapshot.teams.find((team) => team.ref.scope === scope)?.role;
  return (
    <>
      <h3 className="font-medium wrap-anywhere">
        {label(detail.target.source)} · {detail.target.packageId}
      </h3>
      {detail.error ? (
        <p role="alert" className="wrap-anywhere">
          {reason(detail.error)}
        </p>
      ) : null}
      {detail.revisions.map((revision) => {
        const action = detail.actions.find((entry) => entry.revisionId === revision.revisionId);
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
            {action ? (
              <div className="flex flex-wrap items-start gap-2">
                <SkillsPullAction action={action} adapter={adapter} snapshot={snapshot} />
                {role === "admin" || role === "owner" ? (
                  remove === action ? (
                    <>
                      <SkillsAction
                        variant="destructive"
                        reason={snapshot.busy ? reason("busy") : undefined}
                        onClick={() =>
                          void adapter.removeRevision(action).then((result) => {
                            feedback(result);
                            if (result.ok) setRemove(null);
                          })
                        }
                      >
                        {gt("Confirm removal")}
                      </SkillsAction>
                      <SkillsAction onClick={() => setRemove(null)}>{gt("Cancel")}</SkillsAction>
                    </>
                  ) : (
                    <SkillsAction onClick={() => setRemove(action)}>
                      {gt("Remove revision")}
                    </SkillsAction>
                  )
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}
      {detail.nextCursor || detail.error ? (
        <SkillsAction
          reason={snapshot.busy ? reason("busy") : undefined}
          onClick={() => void adapter.loadPackageHistory().then(feedback)}
        >
          {detail.error ? gt("Retry") : gt("Load more")}
        </SkillsAction>
      ) : null}
    </>
  );
}
