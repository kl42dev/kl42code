import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import type { LibraryRevisionSummary } from "@t3tools/contracts/library";
import { supportsLibraryPortable } from "@t3tools/client-runtime/state/libraryWorkflow";
import { useGT } from "gt-react";

import { useConnectRegistryWorkflow } from "../../state/connectRegistry";
import { library } from "../../state/library";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import {
  ConnectRegistryStatus,
  RegistrySpacePicker,
  RevisionFileList,
  useRegistrySpaceText,
  useRevisionPublisherText,
} from "./ConnectRegistryParts";

const PUBLISH_LISTS = { packages: false, projects: false };

export function RegistryPublish(props: {
  readonly environmentId: EnvironmentId;
  readonly revision: LibraryRevisionSummary;
  readonly connected: boolean;
}) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const allowed = useAtomValue(library.exportRevision.permissionAtom(props.environmentId));
  const portable = supportsLibraryPortable(config);
  const [workflow, state] = useConnectRegistryWorkflow({
    include: PUBLISH_LISTS,
    enabled: portable,
  });
  const { scopeVersion } = state;
  const spaceText = useRegistrySpaceText()(state.spaceDescriptor);
  const publisherText = useRevisionPublisherText();
  if (!portable) return null;
  const ready = state.availability.status === "ready";
  const review = state.publish;
  const limits =
    state.availability.status === "ready" ? state.availability.capabilities.limits : null;
  return (
    <div className="min-w-0 space-y-3 border-t border-border pt-3">
      <p className="min-w-0 wrap-anywhere text-sm font-medium">{spaceText.publishHeading}</p>
      <ConnectRegistryStatus
        state={state}
        capabilitiesOnly
        onRefresh={() => void workflow.refresh(scopeVersion, PUBLISH_LISTS)}
      />
      <RegistrySpacePicker
        space={state.space}
        teamAvailable={state.teamAvailable}
        teamScopes={state.teamScopes}
        teamChoices={state.teamChoices}
        activeTeamChoice={state.activeTeamChoice}
        teamsStatus={state.teamsStatus}
        onSelect={(space) => void workflow.selectSpace(scopeVersion, space, PUBLISH_LISTS)}
        onRetryTeams={() => void workflow.retryTeams(scopeVersion)}
      />
      {ready ? (
        <Button
          size="sm"
          variant="outline"
          disabled={!allowed || !props.connected || state.busy}
          onClick={() =>
            void workflow.previewPublish(scopeVersion, {
              environmentId: props.environmentId,
              packageId: props.revision.packageId,
              revisionId: props.revision.revisionId,
            })
          }
        >
          {gt("Review publish")}
        </Button>
      ) : null}
      {ready && !allowed ? (
        <p className="text-xs text-muted-foreground">
          {gt("This connection cannot export revisions (filesystem.read required).")}
        </p>
      ) : null}
      {review ? (
        <div className="min-w-0 space-y-3">
          <p className="break-all text-xs text-muted-foreground">
            {review.view.summary.packageId} · {review.view.summary.version ?? ""} ·{" "}
            {review.view.summary.revisionId}
          </p>
          <p className="text-xs text-muted-foreground">
            {gt("Files")}: {review.view.files.length} · {review.totalBytes} B
          </p>
          <RevisionFileList files={review.view.files} />
          {review.tooLarge && limits ? (
            <p role="alert" className="text-sm text-destructive">
              {gt(
                "Too large for the registry. The limit is {bytes} B and {files} files per revision.",
                {
                  bytes: String(limits.revisionDecodedBytes),
                  files: String(limits.revisionFiles),
                },
              )}
            </p>
          ) : (
            <>
              <p className="min-w-0 wrap-anywhere text-xs text-muted-foreground">
                {spaceText.publishReviewNotice}
              </p>
              <p className="min-w-0 wrap-anywhere text-xs text-muted-foreground">
                {gt(
                  "Package bytes (including file paths, URLs, commands, and arguments) are visible to recipients. Only declared secret slots stay unbound; review this exact revision before confirming.",
                )}
              </p>
            </>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm-multiline"
              variant="outline"
              className="max-w-full shrink text-left"
              disabled={review.tooLarge || !ready || !allowed || !props.connected || state.busy}
              onClick={() => void workflow.confirmPublish(scopeVersion, review)}
            >
              <span className="min-w-0 wrap-anywhere">{spaceText.publishHeading}</span>
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={state.busy}
              onClick={() => workflow.cancelPublish(scopeVersion)}
            >
              {gt("Cancel publish")}
            </Button>
          </div>
        </div>
      ) : null}
      {state.published ? (
        <p className="min-w-0 wrap-anywhere text-xs text-muted-foreground">
          {state.published.created ? spaceText.publishedCreated : spaceText.publishedExisting} ·{" "}
          {publisherText(state.published.summary.publisher)} · {state.published.summary.revisionId}
        </p>
      ) : null}
    </div>
  );
}
