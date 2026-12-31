import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  connectAccountMembership,
  environmentTeams,
} from "@t3tools/client-runtime/relay/connect-environments";
import {
  accountOnlyRemoval,
  personalHostAccessNote,
  personalHostEligibilityText,
  personalHostErrorText,
  personalHostLeftoverNote,
  personalHostReEnrollNote,
  personalHostRemovalText,
  type PersonalHostError,
  type PersonalHostManagementRow,
  type PersonalHostRemoval,
} from "@t3tools/client-runtime/relay/personal-host-settings";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useContext, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { personalHosts } from "../../connection/personalHosts";
import { environmentPresentations } from "../../state/presentation";
import { isWsConnectAvailable } from "../cloud/publicConfig";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { WsConnectField, WsConnectSheet } from "./components/WsConnectSettingsParts";

/**
 * Whether the user's other devices find this environment in their Connect account, and the way back
 * in once it ended this device's session. Mount it only while it is on screen: it asks the saved
 * environments what this device may do there.
 */
export function ConnectAccountSection({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  return isWsConnectAvailable() &&
    presentation !== null &&
    environmentTeams(presentation.entry).length === 0 ? (
    <>
      {presentation.entry.enabled && presentation.connection.phase !== "connected" ? (
        <SignInAgain environmentId={environmentId} />
      ) : null}
      <AccountSwitch environmentId={environmentId} />
    </>
  ) : null;
}

function SignInAgain({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const view = useAtomValue(personalHosts.view);
  const row = view?.rows.find((host) => host.environmentId === environmentId && host.signInAgain);
  return row ? (
    <SettingsSection>
      <ListActionRow
        icon="arrow.clockwise"
        label={gt("Sign in again")}
        loading={row.connecting}
        onPress={() =>
          void personalHosts.connectOne(registry, row.enrollmentId).then((result) => {
            if (result?.error) Dialog.alert(personalHostErrorText(result.error, m));
          })
        }
      />
    </SettingsSection>
  ) : null;
}

function AccountSwitch({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const rows = useAtomValue(personalHosts.management);
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [failed, setFailed] = useState<{
    readonly removal: PersonalHostRemoval;
    readonly error: PersonalHostError;
  } | null>(null);
  const row = rows.find((candidate) => candidate.environmentId === environmentId);
  if (!row) return null;
  const { label, record, eligibility, removal } = row;
  const { kept, changeable, leftover } = connectAccountMembership(row);
  const eligible = eligibility === "eligible";
  const accountOnly = failed && accountOnlyRemoval(failed.removal, failed.error);

  const remove = (reviewed: PersonalHostRemoval) =>
    Dialog.confirm({
      title:
        reviewed.mode === "host-only"
          ? gt("Sign out devices from {label}", { label })
          : gt("Remove {label} from account", { label }),
      message: personalHostRemovalText(label, reviewed, m),
      confirmText: reviewed.mode === "host-only" ? gt("Sign out") : gt("Remove"),
      destructive: true,
      onConfirm: () => {
        setRemoving(true);
        void personalHosts.removePersonalHost(registry, reviewed).then((error) => {
          setFailed(error && { removal: reviewed, error });
          setRemoving(false);
        });
      },
    });

  return (
    <SettingsSection
      title={gt("Connect", { $context: "product name" })}
      {...(kept ? { footer: personalHostAccessNote(m) } : {})}
    >
      <SettingsSwitchRow
        label={gt("Keep in my Connect account")}
        subtitle={[
          leftover
            ? personalHostLeftoverNote(m)
            : record?.enrollment
              ? record.enrollment.origins.join(" · ")
              : eligible
                ? gt("Your other devices can then add it from Connect.")
                : personalHostEligibilityText(eligibility, m),
          record && !eligible ? personalHostEligibilityText(eligibility, m) : null,
        ]
          .filter(Boolean)
          .join("\n")}
        value={kept}
        disabled={removing || !changeable}
        onValueChange={(checked) => {
          if (checked) setEditing(true);
          else if (removal) remove(removal);
        }}
      />
      {failed ? (
        <Text accessibilityRole="alert" className="px-4 pb-3 text-sm text-danger-foreground">
          {personalHostErrorText(failed.error, m)}
        </Text>
      ) : null}
      {record && eligible ? (
        <ListActionRow
          label={gt("Edit addresses")}
          disabled={removing}
          onPress={() => setEditing(true)}
        />
      ) : null}
      {eligibility === "check-failed" ? (
        <ListActionRow
          label={gt("Check again")}
          onPress={() => personalHosts.checkEnrollment(registry, environmentId)}
        />
      ) : null}
      {leftover ? (
        <ListActionRow
          tone="danger"
          label={gt("Sign out devices from {label}", { label })}
          disabled={removing}
          onPress={() => remove(leftover)}
        />
      ) : null}
      {accountOnly ? (
        <ListActionRow
          tone="danger"
          label={gt("Remove from account only")}
          disabled={removing}
          onPress={() => remove(accountOnly)}
        />
      ) : null}
      {editing ? <DetailsSheet row={row} onClose={() => setEditing(false)} /> : null}
    </SettingsSection>
  );
}

/** Reviews the name and addresses that the account's other devices get. */
function DetailsSheet({
  row,
  onClose,
}: {
  readonly row: PersonalHostManagementRow;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const [updating] = useState(row.record !== null);
  const [label, setLabel] = useState(row.suggested.label);
  const [addresses, setAddresses] = useState(row.suggested.origins.join("\n"));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PersonalHostError | null>(null);

  async function submit() {
    setBusy(true);
    const problem = await personalHosts.enroll(registry, {
      environmentId: row.environmentId,
      label,
      addresses,
    });
    setBusy(false);
    setError(problem);
    if (problem === null) onClose();
  }

  return (
    <WsConnectSheet
      title={updating ? gt("Edit addresses") : gt("Keep in my Connect account")}
      // Covers the button, Android's back and a swipe down on iOS, which only asks to close.
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <View className="gap-3">
          {error ? (
            <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
              {personalHostErrorText(error, m)}
            </Text>
          ) : null}
          <Button
            fullWidth
            tone="primary"
            loading={busy}
            label={busy ? gt("Working…") : gt("Save")}
            onPress={() => void submit()}
          />
        </View>
      }
    >
      <Text className="text-sm text-foreground-muted">
        {updating
          ? personalHostReEnrollNote(m)
          : gt(
              "Every device signed in to your Connect account can then connect to it. Keep only addresses your other devices can reach.",
            )}
      </Text>
      <WsConnectField
        label={gt("Name")}
        value={label}
        maxLength={128}
        autoComplete="off"
        autoCorrect={false}
        editable={!busy}
        onChangeText={setLabel}
      />
      <WsConnectField
        label={gt("Addresses, one per line")}
        value={addresses}
        multiline
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        editable={!busy}
        onChangeText={setAddresses}
      />
    </WsConnectSheet>
  );
}
