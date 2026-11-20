import type {
  TeamHostAdminController,
  TeamHostAdminErrorReason,
  TeamHostAdminProfile,
} from "@t3tools/client-runtime/relay/team-host-admin";
import type { EnvironmentId } from "@t3tools/contracts";
import type { WsConnectAdminUser } from "@t3tools/contracts/wsConnectAuth";
import { useGT } from "gt-react";
import { useId, useState, useSyncExternalStore } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Textarea } from "../ui/textarea";

type AdminState = ReturnType<TeamHostAdminController["getSnapshot"]>;

export function TeamHostAdminPanel({
  controller,
  hosts,
  users,
  onLoadUsers,
}: {
  readonly controller: TeamHostAdminController;
  readonly hosts: ReadonlyMap<
    EnvironmentId,
    {
      readonly label: string;
      readonly canApproveViewer: boolean;
      readonly canApproveOperator: boolean;
    }
  >;
  readonly users: ReadonlyArray<WsConnectAdminUser> | null;
  readonly onLoadUsers: () => void;
}) {
  const gt = useGT();
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const { busy, environmentId, enrollments, review } = state;
  const relay = enrollments?.find((entry) => entry.environmentId === environmentId);
  const choices = new Map([...hosts].map(([id, access]) => [id, access.label]));
  const approved = environmentId === null ? undefined : hosts.get(environmentId);
  const host = approved ? state.host : null;
  const installed = host?.enrollment;
  for (const { environmentId } of enrollments ?? []) {
    if (!choices.has(environmentId)) choices.set(environmentId, environmentId);
  }
  const confirm = async (message: string, action: () => Promise<void>) => {
    if (await requestConfirmDialog(message, { variant: "destructive", initialFocus: "cancel" })) {
      await action();
    }
  };

  return (
    <div className="min-w-0 space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{gt("Manage team servers")}</h3>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void controller.refresh()}
        >
          {enrollments === null
            ? gt("Load team server settings")
            : gt("Refresh team server settings")}
        </Button>
      </div>
      <AdminError reason={state.relayError} />
      {enrollments !== null || choices.size > 0 ? (
        choices.size === 0 ? (
          <p className="text-sm text-muted-foreground">
            {gt(
              "Connect to an environment with access and relay management permissions to enroll it.",
            )}
          </p>
        ) : (
          <div
            className="flex flex-wrap gap-2"
            aria-label={gt("Choose an environment")}
            role="group"
          >
            {[...choices].map(([id, label]) => (
              <Button
                key={id}
                size="sm"
                variant={id === environmentId ? "default" : "outline"}
                aria-pressed={id === environmentId}
                disabled={busy}
                onClick={() => void controller.select(id)}
              >
                {label}
              </Button>
            ))}
          </div>
        )
      ) : null}
      {environmentId !== null ? (
        <div className="space-y-3 rounded-lg border border-border p-3">
          <p className="break-all text-sm font-medium">
            {choices.get(environmentId) ?? environmentId}
          </p>
          <div className="space-y-1 text-xs text-muted-foreground" role="status">
            <p>
              {enrollments === null
                ? gt("Relay status unknown")
                : relay?.status === "active"
                  ? gt("Relay access active")
                  : relay?.status === "pending"
                    ? gt("Relay enrollment pending")
                    : relay?.status === "disabled"
                      ? gt("Relay access disabled")
                      : gt("No relay enrollment")}
            </p>
            <p>
              {!host
                ? gt("Host status unknown")
                : installed
                  ? gt("Host linked")
                  : gt("Host unlinked")}
            </p>
            {host ? (
              <p>
                {gt("Host key fingerprint")}{" "}
                <span className="break-all font-mono">{host.hostKeyThumbprint}</span>
              </p>
            ) : null}
            {installed ? (
              <p className="break-all font-mono">
                {installed.relayIssuer} · {installed.enrollmentId}
              </p>
            ) : null}
          </div>
          <AdminError reason={state.hostError} />
          {!review &&
          installed &&
          relay?.status === "pending" &&
          installed.enrollmentId === relay.enrollmentId ? (
            <p className="text-xs text-muted-foreground">
              {gt(
                "The host approved this enrollment. Unlink it from the host to start a new review.",
              )}
            </p>
          ) : null}
          {relay?.enrollment ? (
            <p className="text-xs text-muted-foreground">
              {gt("Profile ceiling")} · <ProfileLabel profile={relay.enrollment.profile} />
            </p>
          ) : null}
          {review ? (
            <Review
              key={`${review.enrollmentId}:${review.hostKeyThumbprint}`}
              controller={controller}
              review={review}
              busy={busy}
              blocked={
                !approved || (review.profile === "trusted-operator" && !approved.canApproveOperator)
              }
            />
          ) : host &&
            !installed &&
            enrollments &&
            relay?.status !== "active" &&
            approved?.canApproveViewer ? (
            <EnrollmentForm
              key={environmentId}
              controller={controller}
              busy={busy}
              canApproveOperator={approved.canApproveOperator}
            />
          ) : null}
          <div className="flex flex-wrap gap-2">
            {relay && relay.status !== "disabled" ? (
              <Button
                size="sm"
                variant="destructive-outline"
                disabled={busy}
                onClick={() =>
                  void confirm(gt("Disable team access on the relay?"), () =>
                    controller.disable(relay.enrollmentId, relay.revision),
                  )
                }
              >
                {gt("Disable relay access")}
              </Button>
            ) : null}
            {installed && approved ? (
              <Button
                size="sm"
                variant="destructive-outline"
                disabled={busy}
                onClick={() =>
                  void confirm(gt("Unlink this host and end its team sessions?"), () =>
                    controller.unlink(installed.enrollmentId),
                  )
                }
              >
                {gt("Unlink from host")}
              </Button>
            ) : null}
          </div>
          {relay?.status === "active" && relay.enrollment && state.grants ? (
            <Grants
              controller={controller}
              enrollmentId={relay.enrollmentId}
              users={users}
              onLoadUsers={onLoadUsers}
              grants={state.grants}
              ceiling={relay.enrollment.profile}
              busy={busy}
            />
          ) : null}
          <AdminError reason={state.grantError} />
        </div>
      ) : null}
    </div>
  );
}

function EnrollmentForm({
  controller,
  busy,
  canApproveOperator,
}: {
  readonly controller: TeamHostAdminController;
  readonly busy: boolean;
  readonly canApproveOperator: boolean;
}) {
  const gt = useGT();
  const originsId = useId();
  const [origins, setOrigins] = useState("");
  const [selectedProfile, setProfile] = useState<TeamHostAdminProfile>("viewer");
  const profile = canApproveOperator ? selectedProfile : "viewer";
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        void controller.begin(origins, profile);
      }}
    >
      <label htmlFor={originsId} className="block text-sm">
        {gt("Approved HTTPS origins")}
      </label>
      <Textarea
        id={originsId}
        rows={2}
        value={origins}
        onChange={(event) => setOrigins(event.currentTarget.value)}
        required
        disabled={busy}
        spellCheck={false}
        autoCapitalize="none"
      />
      <p className="text-xs text-muted-foreground">
        {gt(
          "Enter up to eight HTTPS origins, one per line in connection order. Use the exact origin without a trailing slash.",
        )}
      </p>
      <fieldset className="space-y-2" disabled={busy}>
        <legend className="mb-1 text-sm">{gt("Profile ceiling")}</legend>
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant={profile === "viewer" ? "default" : "outline"}
            aria-pressed={profile === "viewer"}
            onClick={() => setProfile("viewer")}
          >
            {gt("Viewer")}
          </Button>
          <Button
            size="sm"
            variant={profile === "trusted-operator" ? "default" : "outline"}
            disabled={!canApproveOperator}
            aria-pressed={profile === "trusted-operator"}
            onClick={() => setProfile("trusted-operator")}
          >
            {gt("Trusted Operator")}
          </Button>
        </div>
        <OperatorDetail />
        <Button size="sm" type="submit" disabled={origins.trim().length === 0}>
          {gt("Create enrollment challenge")}
        </Button>
      </fieldset>
    </form>
  );
}

function Review({
  controller,
  review,
  busy,
  blocked,
}: {
  readonly controller: TeamHostAdminController;
  readonly review: NonNullable<AdminState["review"]>;
  readonly busy: boolean;
  readonly blocked: boolean;
}) {
  const gt = useGT();
  const [fingerprintConfirmed, setFingerprintConfirmed] = useState(false);
  return (
    <div className="min-w-0 space-y-2 border-t border-border pt-3">
      <h4 className="text-sm font-medium">
        {review.hostAccepted ? gt("Review host acceptance") : gt("Review relay trust")}
      </h4>
      <dl className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[auto_minmax(0,1fr)]">
        <dt>{gt("Environment ID")}</dt>
        <dd className="break-all font-mono">{review.environmentId}</dd>
        <dt>{gt("Enrollment ID")}</dt>
        <dd className="break-all font-mono">{review.enrollmentId}</dd>
        {!review.hostAccepted ? (
          <>
            <dt>{gt("Challenge expires")}</dt>
            <dd>
              <time dateTime={review.challengeExpiresAt}>{review.challengeExpiresAt}</time>
            </dd>
          </>
        ) : null}
        <dt>{gt("Relay issuer")}</dt>
        <dd className="break-all font-mono">{review.relayIssuer}</dd>
        <dt>{gt("Relay key fingerprint")}</dt>
        <dd className="break-all font-mono">{review.relayKeyThumbprint}</dd>
        <dt>{gt("Host key fingerprint")}</dt>
        <dd className="break-all font-mono">{review.hostKeyThumbprint}</dd>
        <dt>{gt("Approved HTTPS origins")}</dt>
        <dd className="break-all font-mono">
          {review.origins.map((origin) => (
            <div key={origin}>{origin}</div>
          ))}
        </dd>
        <dt>{gt("Profile ceiling")}</dt>
        <dd>
          <ProfileLabel profile={review.profile} />
        </dd>
      </dl>
      {review.profile === "trusted-operator" ? <OperatorDetail /> : null}
      {review.hostAccepted ? (
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={fingerprintConfirmed} onCheckedChange={setFingerprintConfirmed} />
          <span>{gt("I compared this fingerprint with the one shown on the host.")}</span>
        </label>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={busy || blocked || (review.hostAccepted && !fingerprintConfirmed)}
          onClick={() =>
            void (review.hostAccepted
              ? controller.complete(fingerprintConfirmed ? review.hostKeyThumbprint : "")
              : controller.accept())
          }
        >
          {review.hostAccepted ? gt("Complete relay enrollment") : gt("Approve on host")}
        </Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={controller.cancelReview}>
          {gt("Cancel review")}
        </Button>
      </div>
    </div>
  );
}

function Grants({
  controller,
  enrollmentId,
  users,
  onLoadUsers,
  grants,
  ceiling,
  busy,
}: {
  readonly controller: TeamHostAdminController;
  readonly enrollmentId: string;
  readonly users: ReadonlyArray<WsConnectAdminUser> | null;
  readonly onLoadUsers: () => void;
  readonly grants: NonNullable<AdminState["grants"]>;
  readonly ceiling: TeamHostAdminProfile;
  readonly busy: boolean;
}) {
  const gt = useGT();
  return (
    <div className="space-y-2 border-t border-border pt-3">
      <h4 className="text-sm font-medium">{gt("Member grants")}</h4>
      {ceiling === "trusted-operator" ? <OperatorDetail /> : null}
      {users === null ? (
        <Button size="sm" variant="outline" disabled={busy} onClick={onLoadUsers}>
          {gt("Load users")}
        </Button>
      ) : (
        <ul className="divide-y divide-border">
          {users.map((user) => {
            const grant = grants.find((item) => item.accountId === user.userId);
            const profile = grant?.enabled ? grant.profile : null;
            return (
              <li key={user.userId} className="space-y-2 py-2">
                <p className="break-all text-sm">
                  {user.username} · {profile ? <ProfileLabel profile={profile} /> : gt("No grant")}
                  {!user.enabled ? <> · {gt("Disabled")}</> : null}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || !user.enabled || profile === "viewer"}
                    onClick={() =>
                      void controller.setGrant(enrollmentId, user, grant?.version ?? 0, "viewer")
                    }
                  >
                    {gt("Grant Viewer")}
                  </Button>
                  {ceiling === "trusted-operator" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy || !user.enabled || profile === "trusted-operator"}
                      onClick={() =>
                        void controller.setGrant(
                          enrollmentId,
                          user,
                          grant?.version ?? 0,
                          "trusted-operator",
                        )
                      }
                    >
                      {gt("Grant Trusted Operator")}
                    </Button>
                  ) : null}
                  {profile ? (
                    <Button
                      size="sm"
                      variant="destructive-outline"
                      disabled={busy}
                      onClick={() =>
                        void controller.setGrant(enrollmentId, user, grant?.version ?? 0, null)
                      }
                    >
                      {gt("Revoke grant")}
                    </Button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function ProfileLabel({ profile }: { readonly profile: TeamHostAdminProfile }) {
  const gt = useGT();
  return profile === "viewer" ? gt("Viewer") : gt("Trusted Operator");
}

function OperatorDetail() {
  const gt = useGT();
  return (
    <p className="text-xs text-muted-foreground">
      {gt(
        "Trusted Operators can run agents with the authority of the account that runs the T3 host.",
      )}
    </p>
  );
}

function AdminError({ reason }: { readonly reason: TeamHostAdminErrorReason | null }) {
  const gt = useGT();
  if (!reason) return null;
  const messages = {
    scopeChanged: gt("The account or host connection changed. Refresh and start a new review."),
    sessionExpired: gt("Your WS Connect session ended. Sign in again."),
    hostAdminRequired: gt(
      "Host status requires a connected session with access and relay management permissions.",
    ),
    unsupportedHost: gt("This environment does not support team host access."),
    invalidOrigins: gt("Enter distinct, canonical HTTPS origins."),
    reviewMismatch: gt("The returned enrollment differs from the review. Refresh both statuses."),
    staleVersion: gt(
      "The enrollment or grant changed, or the challenge expired. Review the current status.",
    ),
    permissionDenied: gt("The server denied the requested team host action."),
    unavailable: gt(
      "The request could not be confirmed. Check the current status before retrying.",
    ),
  } satisfies Record<TeamHostAdminErrorReason, string>;
  return (
    <p role="alert" className="text-sm text-destructive">
      {messages[reason]}
    </p>
  );
}
