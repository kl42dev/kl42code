import type {
  TeamHostAdminController,
  TeamHostAdminErrorReason,
  TeamHostAdminProfile,
} from "@t3tools/client-runtime/relay/team-host-admin";
import type { EnvironmentId } from "@t3tools/contracts";
import type { WsConnectAdminUser } from "@t3tools/contracts/wsConnectAuth";
import { useGT } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
import { Alert, View } from "react-native";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { ThemedSwitch } from "../../../components/ui/ThemedSwitch";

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
  const confirm = (message: string, label: string, action: () => Promise<void>) =>
    Alert.alert(message, undefined, [
      { text: gt("Cancel"), style: "cancel" },
      { text: label, style: "destructive", onPress: () => void action() },
    ]);

  return (
    <View className="gap-3 border-t border-border-subtle pt-4">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <Text className="text-sm font-t3-semibold text-foreground">
          {gt("Manage team servers")}
        </Text>
        <Button
          size="compact"
          disabled={busy}
          onPress={() => void controller.refresh()}
          label={
            enrollments === null
              ? gt("Load team server settings")
              : gt("Refresh team server settings")
          }
        />
      </View>
      <AdminError reason={state.relayError} />
      {enrollments !== null || choices.size > 0 ? (
        choices.size === 0 ? (
          <Text className="text-sm text-foreground-muted">
            {gt(
              "Connect to an environment with access and relay management permissions to enroll it.",
            )}
          </Text>
        ) : (
          <View className="flex-row flex-wrap gap-2">
            {[...choices].map(([id, label]) => (
              <Button
                key={id}
                size="compact"
                tone={id === environmentId ? "primary" : "secondary"}
                label={label}
                disabled={busy}
                onPress={() => void controller.select(id)}
              />
            ))}
          </View>
        )
      ) : null}
      {environmentId !== null ? (
        <View className="gap-3 rounded-xl border border-border-subtle p-3">
          <Text className="text-sm font-t3-semibold text-foreground">
            {choices.get(environmentId) ?? environmentId}
          </Text>
          <View accessibilityLiveRegion="polite" className="gap-1">
            <Text className="text-xs text-foreground-muted">
              {enrollments === null
                ? gt("Relay status unknown")
                : relay?.status === "active"
                  ? gt("Relay access active")
                  : relay?.status === "pending"
                    ? gt("Relay enrollment pending")
                    : relay?.status === "disabled"
                      ? gt("Relay access disabled")
                      : gt("No relay enrollment")}
            </Text>
            <Text className="text-xs text-foreground-muted">
              {!host
                ? gt("Host status unknown")
                : installed
                  ? gt("Host linked")
                  : gt("Host unlinked")}
            </Text>
            {installed ? (
              <Text selectable className="text-xs text-foreground-muted">
                {installed.relayIssuer} · {installed.enrollmentId}
              </Text>
            ) : null}
          </View>
          <AdminError reason={state.hostError} />
          {host ? (
            <View className="gap-0.5">
              <Text className="text-xs text-foreground-muted">{gt("Host key fingerprint")}</Text>
              <Text selectable className="text-sm text-foreground">
                {host.hostKeyThumbprint}
              </Text>
            </View>
          ) : null}
          {!review &&
          installed &&
          relay?.status === "pending" &&
          installed.enrollmentId === relay.enrollmentId ? (
            <Text className="text-xs text-foreground-muted">
              {gt(
                "The host approved this enrollment. Unlink it from the host to start a new review.",
              )}
            </Text>
          ) : null}
          {relay?.enrollment ? (
            <Text className="text-xs text-foreground-muted">
              {gt("Profile ceiling")} · <ProfileLabel profile={relay.enrollment.profile} />
            </Text>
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
          <View className="flex-row flex-wrap gap-2">
            {relay && relay.status !== "disabled" ? (
              <Button
                size="compact"
                tone="danger"
                disabled={busy}
                label={gt("Disable relay access")}
                onPress={() =>
                  confirm(gt("Disable team access on the relay?"), gt("Disable relay access"), () =>
                    controller.disable(relay.enrollmentId, relay.revision),
                  )
                }
              />
            ) : null}
            {installed && approved ? (
              <Button
                size="compact"
                tone="danger"
                disabled={busy}
                label={gt("Unlink from host")}
                onPress={() =>
                  confirm(
                    gt("Unlink this host and end its team sessions?"),
                    gt("Unlink from host"),
                    () => controller.unlink(installed.enrollmentId),
                  )
                }
              />
            ) : null}
          </View>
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
        </View>
      ) : null}
    </View>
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
  const [origins, setOrigins] = useState("");
  const [selectedProfile, setProfile] = useState<TeamHostAdminProfile>("viewer");
  const profile = canApproveOperator ? selectedProfile : "viewer";
  return (
    <View className="gap-2">
      <Text className="text-sm text-foreground">{gt("Approved HTTPS origins")}</Text>
      <AppTextInput
        accessibilityLabel={gt("Approved HTTPS origins")}
        multiline
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        className="min-h-20 rounded-xl bg-card px-3 py-2 text-base text-foreground"
        value={origins}
        onChangeText={setOrigins}
        editable={!busy}
      />
      <Text className="text-xs text-foreground-muted">
        {gt(
          "Enter up to eight HTTPS origins, one per line in connection order. Use the exact origin without a trailing slash.",
        )}
      </Text>
      <Text className="text-sm text-foreground">{gt("Profile ceiling")}</Text>
      <View className="flex-row flex-wrap gap-2">
        <Button
          size="compact"
          tone={profile === "viewer" ? "primary" : "secondary"}
          disabled={busy}
          label={gt("Viewer")}
          onPress={() => setProfile("viewer")}
        />
        <Button
          size="compact"
          tone={profile === "trusted-operator" ? "primary" : "secondary"}
          disabled={busy || !canApproveOperator}
          label={gt("Trusted Operator")}
          onPress={() => setProfile("trusted-operator")}
        />
      </View>
      <OperatorDetail />
      <Button
        size="compact"
        tone="primary"
        disabled={busy || origins.trim().length === 0}
        label={gt("Create enrollment challenge")}
        onPress={() => void controller.begin(origins, profile)}
      />
    </View>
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
  const fields = [
    [gt("Environment ID"), review.environmentId],
    [gt("Enrollment ID"), review.enrollmentId],
    ...(!review.hostAccepted ? [[gt("Challenge expires"), review.challengeExpiresAt]] : []),
    [gt("Relay issuer"), review.relayIssuer],
    [gt("Relay key fingerprint"), review.relayKeyThumbprint],
    [gt("Host key fingerprint"), review.hostKeyThumbprint],
    [gt("Approved HTTPS origins"), review.origins.join("\n")],
    [gt("Profile ceiling"), review.profile === "viewer" ? gt("Viewer") : gt("Trusted Operator")],
  ];
  return (
    <View className="gap-2 border-t border-border-subtle pt-3">
      <Text className="text-sm font-t3-semibold text-foreground">
        {review.hostAccepted ? gt("Review host acceptance") : gt("Review relay trust")}
      </Text>
      {fields.map(([label, value]) => (
        <View key={label} className="gap-0.5">
          <Text className="text-xs text-foreground-muted">{label}</Text>
          <Text selectable className="text-sm text-foreground">
            {value}
          </Text>
        </View>
      ))}
      {review.profile === "trusted-operator" ? <OperatorDetail /> : null}
      {review.hostAccepted ? (
        <View className="flex-row items-center gap-2">
          <ThemedSwitch
            accessibilityLabel={gt("I compared this fingerprint with the one shown on the host.")}
            value={fingerprintConfirmed}
            onValueChange={setFingerprintConfirmed}
          />
          <Text className="flex-1 text-sm text-foreground">
            {gt("I compared this fingerprint with the one shown on the host.")}
          </Text>
        </View>
      ) : null}
      <View className="flex-row flex-wrap gap-2">
        <Button
          size="compact"
          tone="primary"
          disabled={busy || blocked || (review.hostAccepted && !fingerprintConfirmed)}
          label={review.hostAccepted ? gt("Complete relay enrollment") : gt("Approve on host")}
          onPress={() =>
            void (review.hostAccepted
              ? controller.complete(fingerprintConfirmed ? review.hostKeyThumbprint : "")
              : controller.accept())
          }
        />
        <Button
          size="compact"
          disabled={busy}
          label={gt("Cancel review")}
          onPress={controller.cancelReview}
        />
      </View>
    </View>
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
    <View className="gap-2 border-t border-border-subtle pt-3">
      <Text className="text-sm font-t3-semibold text-foreground">{gt("Member grants")}</Text>
      {ceiling === "trusted-operator" ? <OperatorDetail /> : null}
      {users === null ? (
        <Button size="compact" disabled={busy} label={gt("Load users")} onPress={onLoadUsers} />
      ) : (
        users.map((user) => {
          const grant = grants.find((item) => item.accountId === user.userId);
          const profile = grant?.enabled ? grant.profile : null;
          return (
            <View key={user.userId} className="gap-2 border-b border-border-subtle pb-2">
              <Text className="text-sm text-foreground">
                {user.username} · {profile ? <ProfileLabel profile={profile} /> : gt("No grant")}
                {!user.enabled ? <> · {gt("Disabled")}</> : null}
              </Text>
              <View className="flex-row flex-wrap gap-2">
                <Button
                  size="compact"
                  disabled={busy || !user.enabled || profile === "viewer"}
                  label={gt("Grant Viewer")}
                  onPress={() =>
                    void controller.setGrant(enrollmentId, user, grant?.version ?? 0, "viewer")
                  }
                />
                {ceiling === "trusted-operator" ? (
                  <Button
                    size="compact"
                    disabled={busy || !user.enabled || profile === "trusted-operator"}
                    label={gt("Grant Trusted Operator")}
                    onPress={() =>
                      void controller.setGrant(
                        enrollmentId,
                        user,
                        grant?.version ?? 0,
                        "trusted-operator",
                      )
                    }
                  />
                ) : null}
                {profile ? (
                  <Button
                    size="compact"
                    tone="danger"
                    disabled={busy}
                    label={gt("Revoke grant")}
                    onPress={() =>
                      void controller.setGrant(enrollmentId, user, grant?.version ?? 0, null)
                    }
                  />
                ) : null}
              </View>
            </View>
          );
        })
      )}
    </View>
  );
}

function ProfileLabel({ profile }: { readonly profile: TeamHostAdminProfile }) {
  const gt = useGT();
  return <>{profile === "viewer" ? gt("Viewer") : gt("Trusted Operator")}</>;
}

function OperatorDetail() {
  const gt = useGT();
  return (
    <Text className="text-xs text-foreground-muted">
      {gt(
        "Trusted Operators can run agents with the authority of the account that runs the T3 host.",
      )}
    </Text>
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
    <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
      {messages[reason]}
    </Text>
  );
}
