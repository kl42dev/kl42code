import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import {
  formatConnectRegistryTeamLabel,
  registrySpaceLockedAtom,
  type ConnectRegistryAvailability,
  type ConnectRegistryFailure,
  type ConnectRegistrySpaceDescriptor,
  type ConnectRegistryState,
  type ConnectRegistryTeamChoice,
  type ConnectRegistryTeamsStatus,
  type ConnectRegistryWorkflow,
} from "@t3tools/client-runtime/state/connectRegistry";
import type {
  ConnectRegistryRevisionSummary,
  ConnectRegistryScope,
} from "@t3tools/contracts/connectRegistry";
import type { LibraryRevisionFile } from "@t3tools/contracts/library";
import { T, useGT, Var } from "gt-react";

import { isWsConnectAvailable } from "../../cloud/publicConfig";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

function useAvailabilityText() {
  const gt = useGT();
  return (availability: ConnectRegistryAvailability["status"]) => {
    switch (availability) {
      case "signed-out":
        return gt("Sign in to T3 Connect to use the registry. The local Library stays available.");
      case "unknown":
        return gt("Registry not checked yet.");
      case "checking":
        return gt("Checking the Connect registry…");
      case "ready":
        return gt("Connect registry available.");
      case "unsupported":
        return gt("This Connect relay has no registry. The local Library stays available.");
      case "disabled":
        return gt("The registry is turned off on this Connect relay.");
      case "incompatible":
        return gt("This Connect relay uses a different registry version. Update T3 Code.");
      case "unauthorized":
        return gt("T3 Connect rejected this session. Sign in again.");
      case "offline":
        return gt(
          "Connect registry unreachable. The local Library stays available; try again later.",
        );
    }
  };
}

function useFailureText() {
  const gt = useGT();
  const availability = useAvailabilityText();
  return (failure: ConnectRegistryFailure) => {
    switch (failure.kind) {
      case "signed-out":
      case "unsupported":
      case "disabled":
      case "incompatible":
      case "unauthorized":
      case "offline":
        return availability(failure.kind);
      case "team-unavailable":
        return gt("That team Library is no longer available. Returned to Private Library.");
      case "space-forbidden":
        return failure.target === "private"
          ? gt("Could not open your Private Library. You do not have access to do that.")
          : gt(
              "You do not have access to do that in that team's Library. Returned to Private Library.",
            );
      case "origin-changed":
        return gt("The Connect relay changed. Check the registry again.");
      case "not-found":
        return failure.resource === "revision"
          ? gt("That revision is missing from the selected Library space.")
          : gt("That registry record no longer exists. Refresh and try again.");
      case "conflict":
        switch (failure.reason) {
          case "revision_mismatch":
            return gt(
              "This record changed elsewhere (now revision {revision}). Reload it before saving.",
              { revision: String(failure.currentRevision ?? "?") },
            );
          case "project_exists":
            return gt(
              "A different project already uses this registry ID. Cancel the registration and start again.",
            );
          case "placement_exists":
            return gt("This checkout is already linked with different settings.");
          case "revision_referenced":
            return gt(
              "Projects still select this revision: {projects}. Remove it from their desired selection first.",
              { projects: failure.referencedBy.join(", ") },
            );
        }
        return gt("Registry request failed. Refresh and try again.");
      case "limit":
        return gt("Registry limit reached: {limit}.", { limit: failure.limit });
      case "invalid-revision":
        return gt("The registry rejected this revision: {reason}.", { reason: failure.reason });
      case "invalid-input":
        return failure.field === "name"
          ? gt("Enter a project name of up to 256 characters.")
          : gt(
              "Enter an https, ssh or user@host:path Git remote without credentials. A ref or commit needs a remote.",
            );
      case "changed":
        return gt("The revision changed since you reviewed it. Review it again.");
      case "portable-unsupported":
        return gt(
          "That environment cannot export or import portable revisions. Update its server.",
        );
      case "access-denied":
        return gt("This connection lacks permission for that environment operation.");
      case "library":
        return gt("The environment rejected the revision: {reason}.", { reason: failure.reason });
      case "request-failed":
        return gt("Registry request failed. Refresh and try again.");
    }
  };
}

function TeamIdentity(props: { readonly name: string; readonly disambiguator: string | null }) {
  const gt = useGT();
  return (
    <>
      <bdi className="wrap-anywhere">{props.name}</bdi>
      {props.disambiguator ? (
        <>
          {" · "}
          <span
            data-slot="team-id-badge"
            className="inline-block shrink-0 rounded bg-muted px-1 py-0.5 font-mono text-2xs font-normal text-muted-foreground"
          >
            {gt("ID {id}", { id: props.disambiguator })}
          </span>
        </>
      ) : null}
    </>
  );
}

function useRegistrySpaceLabel() {
  const gt = useGT();
  return (descriptor: ConnectRegistrySpaceDescriptor) => {
    switch (descriptor.kind) {
      case "private":
        return gt("Private Library");
      case "legacy-team":
        return gt("Team Library");
      case "team":
        return (
          <T>
            Team:{" "}
            <Var>
              <TeamIdentity name={descriptor.name} disambiguator={descriptor.disambiguator} />
            </Var>
          </T>
        );
    }
  };
}

export function useRegistrySpaceText() {
  const gt = useGT();
  return (descriptor: ConnectRegistrySpaceDescriptor) => {
    const teamIdentity =
      descriptor.kind === "team" ? (
        <TeamIdentity name={descriptor.name} disambiguator={descriptor.disambiguator} />
      ) : null;
    return {
      publishHeading:
        descriptor.kind === "private" ? (
          gt("Publish to Private Library")
        ) : descriptor.kind === "legacy-team" ? (
          gt("Publish to Team Library")
        ) : (
          <T>
            Publish to team <Var>{teamIdentity}</Var>
          </T>
        ),
      publishReviewNotice:
        descriptor.kind === "private" ? (
          gt(
            "Publishing uploads exactly these files to your Private Library. Only you will be able to use it. Review their contents for accidental secrets.",
          )
        ) : descriptor.kind === "legacy-team" ? (
          gt(
            "Publishing uploads exactly these files to Team Library. Members of your team will be able to use it. Review their contents for accidental secrets.",
          )
        ) : (
          <T>
            Publishing uploads exactly these files to team <Var>{teamIdentity}</Var>. Members of
            team <Var>{teamIdentity}</Var> will be able to use it. Review their contents for
            accidental secrets.
          </T>
        ),
      publishedCreated:
        descriptor.kind === "private" ? (
          gt("Published to Private Library")
        ) : descriptor.kind === "legacy-team" ? (
          gt("Published to Team Library")
        ) : (
          <T>
            Published to team <Var>{teamIdentity}</Var>
          </T>
        ),
      publishedExisting:
        descriptor.kind === "private" ? (
          gt("Already in Private Library")
        ) : descriptor.kind === "legacy-team" ? (
          gt("Already in Team Library")
        ) : (
          <T>
            Already in team <Var>{teamIdentity}</Var>
          </T>
        ),
      reviewPullHeading:
        descriptor.kind === "private" ? (
          gt("Review revision from Private Library")
        ) : descriptor.kind === "legacy-team" ? (
          gt("Review revision from Team Library")
        ) : (
          <T>
            Review revision from team <Var>{teamIdentity}</Var>
          </T>
        ),
      projectSectionHeading:
        descriptor.kind === "private" ? (
          gt("Connect registry project in Private Library")
        ) : descriptor.kind === "legacy-team" ? (
          gt("Connect registry project in Team Library")
        ) : (
          <T>
            Connect registry project in team <Var>{teamIdentity}</Var>
          </T>
        ),
      linkCheckoutButton: (name: string) =>
        descriptor.kind === "private" ? (
          gt("Link this checkout to {name} in Private Library", { name })
        ) : descriptor.kind === "legacy-team" ? (
          gt("Link this checkout to {name} in Team Library", { name })
        ) : (
          <T>
            Link this checkout to <Var>{name}</Var> in team <Var>{teamIdentity}</Var>
          </T>
        ),
      registerHeading:
        descriptor.kind === "private" ? (
          gt("Register a new registry project in Private Library")
        ) : descriptor.kind === "legacy-team" ? (
          gt("Register a new registry project in Team Library")
        ) : (
          <T>
            Register a new registry project in team <Var>{teamIdentity}</Var>
          </T>
        ),
      registerButton:
        descriptor.kind === "private" ? (
          gt("Register and link in Private Library")
        ) : descriptor.kind === "legacy-team" ? (
          gt("Register and link in Team Library")
        ) : (
          <T>
            Register and link in team <Var>{teamIdentity}</Var>
          </T>
        ),
    };
  };
}

export function useRevisionPublisherText() {
  const gt = useGT();
  return (publisher: ConnectRegistryRevisionSummary["publisher"]) =>
    gt("Published by {publisher}", { publisher: publisher?.username ?? gt("unknown") });
}

export function useTeamAdminReason() {
  const gt = useGT();
  return (descriptor: ConnectRegistrySpaceDescriptor) => {
    if (descriptor.kind === "private") return undefined;
    if (descriptor.kind === "team") {
      return gt(
        "You are a member of team {team}. Only team administrators can change projects and placements or remove published revisions.",
        {
          team: formatConnectRegistryTeamLabel(descriptor, {
            idLabel: gt("ID"),
            isolateName: true,
          }),
        },
      );
    }
    return gt(
      "Only team administrators can change registry projects and placements or remove published revisions.",
    );
  };
}

export function RegistrySpacePicker(props: {
  readonly space: ConnectRegistryScope;
  readonly teamAvailable: boolean;
  readonly teamScopes: boolean;
  readonly teamChoices: ReadonlyArray<ConnectRegistryTeamChoice>;
  readonly activeTeamChoice: ConnectRegistryTeamChoice | null;
  readonly teamsStatus: ConnectRegistryTeamsStatus;
  readonly onSelect: (space: ConnectRegistryScope) => void;
  readonly onRetryTeams?: () => void;
}) {
  const gt = useGT();
  const spaceLocked = useAtomValue(registrySpaceLockedAtom);
  const teamsFailed = props.teamsStatus === "error";
  const teamsLoading = props.teamsStatus === "loading";
  if (!props.teamAvailable && !teamsFailed) return null;

  const teamsRetryNotice = teamsFailed ? (
    <div className="flex flex-wrap items-center gap-2">
      <p className="text-xs text-muted-foreground">{gt("Could not load your teams")}</p>
      {props.onRetryTeams ? (
        <Button
          size="sm"
          variant="outline"
          disabled={spaceLocked || teamsLoading}
          onClick={props.onRetryTeams}
        >
          {gt("Retry teams")}
        </Button>
      ) : null}
    </div>
  ) : null;

  if (!props.teamAvailable) {
    return teamsRetryNotice;
  }

  if (!props.teamScopes || props.teamChoices.length <= 1) {
    const onlyChoice = props.teamChoices[0];
    const teamValue: ConnectRegistryScope = onlyChoice ? onlyChoice.scope : "team";
    const teamOptionLabel =
      onlyChoice && !onlyChoice.isUntouchedLegacyDefault ? (
        <T>
          Team:{" "}
          <Var>
            <TeamIdentity name={onlyChoice.name} disambiguator={onlyChoice.disambiguator} />
          </Var>
        </T>
      ) : (
        gt("Team Library")
      );
    return (
      <div className="min-w-0 space-y-2">
        <ToggleGroup
          aria-label={gt("Library space")}
          className="max-w-full flex-wrap"
          disabled={spaceLocked}
          value={[props.space]}
          onValueChange={([space]) => {
            if (space === "private" || space === teamValue) props.onSelect(space);
          }}
        >
          <Toggle value="private" className="h-auto max-w-full shrink whitespace-normal text-left">
            <span className="py-1">{gt("Private Library")}</span>
          </Toggle>
          <Toggle
            value={teamValue}
            className="h-auto max-w-full shrink whitespace-normal text-left"
          >
            <span className="min-w-0 py-1 wrap-anywhere">{teamOptionLabel}</span>
          </Toggle>
        </ToggleGroup>
        {teamsRetryNotice}
      </div>
    );
  }

  const formatTeamOption = (choice: ConnectRegistryTeamChoice) => {
    const identity = <TeamIdentity name={choice.name} disambiguator={choice.disambiguator} />;
    return choice.team.role === "admin" ? (
      <T>
        Team: <Var>{identity}</Var> · Team admin
      </T>
    ) : (
      <T>
        Team: <Var>{identity}</Var> · Member
      </T>
    );
  };
  const privateOptionLabel = gt("Private Library · Only you");
  const selectedDisplay = props.activeTeamChoice
    ? formatTeamOption(props.activeTeamChoice)
    : privateOptionLabel;

  return (
    <div className="min-w-0 space-y-2">
      <div className="w-full sm:w-80">
        <Select<ConnectRegistryScope>
          disabled={spaceLocked}
          value={props.space}
          onValueChange={(value) => {
            if (value) props.onSelect(value);
          }}
        >
          <SelectTrigger aria-label={gt("Library space")} className="h-auto">
            <SelectValue className="min-w-0 whitespace-normal wrap-anywhere">
              <span className="block py-1.5">{selectedDisplay}</span>
            </SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false} className="w-(--anchor-width)">
            <SelectItem value="private" className="min-w-0 whitespace-normal wrap-anywhere">
              {privateOptionLabel}
            </SelectItem>
            {props.teamChoices.map((choice) => (
              <SelectItem
                key={choice.team.id}
                value={choice.scope}
                className="min-w-0 whitespace-normal wrap-anywhere"
              >
                {formatTeamOption(choice)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      {teamsRetryNotice}
    </div>
  );
}

export function RegistryManagementNotice(props: {
  readonly ready: boolean;
  readonly canManage: boolean;
  readonly spaceDescriptor: ConnectRegistrySpaceDescriptor;
}) {
  const gt = useGT();
  if (props.spaceDescriptor.kind === "private" || props.canManage || !props.ready) return null;
  return (
    <p className="min-w-0 wrap-anywhere text-xs text-muted-foreground">
      {props.spaceDescriptor.kind === "team" ? (
        <T>
          You are a member of team{" "}
          <Var>
            <TeamIdentity
              name={props.spaceDescriptor.name}
              disambiguator={props.spaceDescriptor.disambiguator}
            />
          </Var>
          . Only team administrators can change projects and placements or remove published
          revisions.
        </T>
      ) : (
        gt(
          "Only team administrators can change registry projects and placements or remove published revisions.",
        )
      )}
    </p>
  );
}

export function ConnectRegistryStatus(props: {
  readonly state: ConnectRegistryState;
  readonly onRefresh: () => void;
  readonly capabilitiesOnly?: boolean;
}) {
  const gt = useGT();
  const availability = useAvailabilityText();
  const failure = useFailureText();
  const status = props.state.availability.status;
  const loading = status === "checking" || props.state.refreshing;
  const failed =
    status === "offline" ||
    status === "unsupported" ||
    status === "disabled" ||
    status === "incompatible" ||
    status === "unauthorized" ||
    props.state.refreshError !== null;
  const repeatsAvailability = props.state.error !== null && props.state.error.kind === status;
  const hasLoadedLists = props.state.packages !== null || props.state.projects !== null;
  const waitingForLists =
    status === "ready" &&
    !props.capabilitiesOnly &&
    (props.state.packages === null || props.state.projects === null);
  const statusText =
    status === "ready" && props.state.refreshing
      ? gt("Refreshing the Connect registry…")
      : waitingForLists && props.state.refreshError !== null
        ? null
        : availability(waitingForLists ? "unknown" : status);
  const refreshFailedWhileReady =
    status === "ready" &&
    hasLoadedLists &&
    props.state.refreshError !== null &&
    props.state.refreshError.kind !== "team-unavailable" &&
    props.state.refreshError.kind !== "space-forbidden" &&
    props.state.error === props.state.refreshError;
  const signInTarget = isWsConnectAvailable() ? "/settings/ws-connect" : "/settings/connections";
  return (
    <div className="min-w-0 space-y-2">
      {statusText ? (
        <p className="break-words text-xs text-muted-foreground">{statusText}</p>
      ) : null}
      {props.state.error && !repeatsAvailability ? (
        <p role="alert" className="break-words text-sm text-destructive">
          {refreshFailedWhileReady
            ? gt("Could not refresh the Connect registry. Showing the last loaded data.")
            : failure(props.state.error)}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {status === "signed-out" ? (
          <Button render={<Link to={signInTarget} />} size="sm" variant="outline">
            {gt("Sign in")}
          </Button>
        ) : (
          <>
            <Button
              size="sm"
              variant="outline"
              disabled={props.state.busy || loading}
              onClick={props.onRefresh}
            >
              {failed ? gt("Retry") : gt("Refresh")}
            </Button>
            {status === "unauthorized" ? (
              <Button render={<Link to={signInTarget} />} size="sm" variant="outline">
                {gt("Sign in")}
              </Button>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

export function RevisionFileList(props: { readonly files: ReadonlyArray<LibraryRevisionFile> }) {
  return (
    <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all text-xs">
      {props.files
        .map(
          (file) =>
            `${file.path} · ${file.size} B · ${file.executable ? "x" : "-"} · ${file.sha256}`,
        )
        .join("\n")}
    </pre>
  );
}

/** The second step of every irreversible registry action. */
export function RegistryRemovalConfirm(props: {
  readonly removal: ConnectRegistryState["removal"];
  readonly spaceDescriptor: ConnectRegistrySpaceDescriptor;
  readonly busy: boolean;
  readonly ready: boolean;
  readonly canManage: boolean;
  readonly scopeVersion: number;
  readonly workflow: ConnectRegistryWorkflow;
}) {
  const gt = useGT();
  const spaceLabel = useRegistrySpaceLabel();
  const removal = props.removal;
  if (!removal) return null;
  const description =
    removal.kind === "revision"
      ? gt(
          "Remove {packageId} {revision} from the registry? Environment Libraries keep their copies.",
          { packageId: removal.packageId, revision: removal.revisionId },
        )
      : removal.kind === "project"
        ? gt(
            "Remove registry project {projectId} and all its placements? Local projects and files are not changed.",
            { projectId: removal.projectId },
          )
        : gt(
            "Unlink {environment} / {project} from registry project {projectId}? The local project is not changed.",
            {
              environment: removal.environmentId,
              project: removal.localProjectId,
              projectId: removal.projectId,
            },
          );
  return (
    <div className="min-w-0 space-y-2 rounded-lg border border-destructive/32 p-3">
      <p className="min-w-0 wrap-anywhere text-xs text-muted-foreground">
        {spaceLabel(props.spaceDescriptor)}
      </p>
      <p className="break-all text-sm">{description}</p>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="destructive"
          disabled={props.busy || !props.ready || !props.canManage}
          onClick={() => void props.workflow.confirmRemoval(props.scopeVersion, removal)}
        >
          {removal.kind === "placement" ? gt("Unlink") : gt("Remove")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={props.busy}
          onClick={() => props.workflow.cancelRemoval(props.scopeVersion)}
        >
          {gt("Keep")}
        </Button>
      </div>
    </div>
  );
}
