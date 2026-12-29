import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  canRemoveWithoutHost,
  isBatchEnrollable,
  personalHostAccessNote,
  personalHostDrafts,
  personalHostEligibilityText,
  personalHostErrorText,
  personalHostReEnrollNote,
  personalHostRemovalText,
  type PersonalHostDraft,
  type PersonalHostError,
  type PersonalHostManagementRow,
} from "@t3tools/client-runtime/relay/personal-host-settings";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useContext, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { personalHosts } from "../../../connection/personalHosts";
import {
  WsConnectActions,
  WsConnectConfirmButton,
  WsConnectField,
  WsConnectRow,
  WsConnectSheet,
} from "./WsConnectSettingsParts";

/** Mounted only while open: it asks each saved environment what this device may do there. */
export function PersonalEnvironmentManagement() {
  const gt = useGT();
  const m = useMessages();
  const rows = useAtomValue(personalHosts.management);
  const [enrolling, setEnrolling] = useState<ReadonlyArray<PersonalHostManagementRow> | null>(null);
  const batch = rows.filter(isBatchEnrollable);
  return (
    <View className="gap-3">
      <Text className="text-xs text-foreground-muted">{personalHostAccessNote(m)}</Text>
      {batch.length > 0 ? (
        <Button
          size="compact"
          tone="primary"
          label={gt("Enroll all eligible ({count})", { count: batch.length })}
          onPress={() => setEnrolling(batch)}
        />
      ) : null}
      {rows.length === 0 ? (
        <Text className="text-sm text-foreground-muted">
          {gt("Add an environment to this device first, then enroll it here.")}
        </Text>
      ) : null}
      {rows.map((row) => (
        <ManagementRow key={row.environmentId} row={row} onEdit={() => setEnrolling([row])} />
      ))}
      {enrolling ? <EnrollSheet rows={enrolling} onClose={() => setEnrolling(null)} /> : null}
    </View>
  );
}

function ManagementRow({
  row,
  onEdit,
}: {
  readonly row: PersonalHostManagementRow;
  readonly onEdit: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<PersonalHostError | null>(null);
  const { label, record, eligibility } = row;
  const eligible = eligibility === "eligible";
  const relayOnly =
    (!eligible && eligibility !== "checking") || (error !== null && canRemoveWithoutHost(error));

  async function remove() {
    if (record === null) return;
    setRemoving(true);
    setError(null);
    setError(await personalHosts.removePersonalHost(registry, record, { relayOnly }));
    setRemoving(false);
  }

  return (
    <WsConnectRow>
      <Text className="text-sm font-t3-semibold text-foreground">{label}</Text>
      {record?.enrollment ? (
        <Text selectable className="text-xs text-foreground-muted">
          {record.enrollment.origins.join(" · ")}
        </Text>
      ) : null}
      <Text className="text-xs text-foreground-muted">
        {record && eligible ? gt("Enrolled") : personalHostEligibilityText(eligibility, m)}
      </Text>
      {error ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {personalHostErrorText(error, m)}
        </Text>
      ) : null}
      <WsConnectActions>
        {eligible ? (
          <Button
            size="compact"
            disabled={removing}
            label={record ? gt("Edit addresses") : gt("Enroll")}
            accessibilityLabel={
              record ? gt("Edit addresses of {label}", { label }) : gt("Enroll {label}", { label })
            }
            onPress={onEdit}
          />
        ) : null}
        {record ? (
          <WsConnectConfirmButton
            label={relayOnly ? gt("Remove from account only") : gt("Remove")}
            ariaLabel={
              relayOnly
                ? gt("Remove {label} from account only", { label })
                : gt("Remove {label}", { label })
            }
            title={gt("Remove {label}?", { label })}
            description={personalHostRemovalText(label, relayOnly, m)}
            disabled={removing || eligibility === "checking"}
            onConfirm={() => void remove()}
          />
        ) : null}
      </WsConnectActions>
    </WsConnectRow>
  );
}

/** Reviews one environment or several at once. Those that fail stay open to correct and retry. */
function EnrollSheet({
  rows,
  onClose,
}: {
  readonly rows: ReadonlyArray<PersonalHostManagementRow>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const updating = rows.some(({ record }) => record !== null);
  const [busy, setBusy] = useState(false);
  const [drafts, setDrafts] = useState(() => personalHostDrafts(rows));
  const edit = (
    environmentId: EnvironmentId,
    change: Partial<Pick<PersonalHostDraft, "label" | "addresses">>,
  ) =>
    setDrafts((current) =>
      current.map((draft) =>
        draft.environmentId === environmentId ? { ...draft, ...change, invalid: false } : draft,
      ),
    );

  async function submit() {
    setBusy(true);
    const left = await personalHosts.enrollDrafts(registry, drafts);
    setBusy(false);
    if (left.length === 0) onClose();
    else setDrafts(left);
  }

  return (
    <WsConnectSheet
      title={updating ? gt("Edit addresses") : gt("Enroll personal environments")}
      onClose={onClose}
      footer={
        <Button
          fullWidth
          tone="primary"
          loading={busy}
          label={
            busy
              ? gt("Working…")
              : updating
                ? gt("Save")
                : gt("Enroll ({count})", { count: drafts.length })
          }
          onPress={() => void submit()}
        />
      }
    >
      <Text className="text-sm text-foreground-muted">
        {updating
          ? personalHostReEnrollNote(m)
          : gt(
              "Every device signed in to your WS Connect account can then connect to them. Keep only addresses your other devices can reach.",
            )}
      </Text>
      {drafts.map(({ environmentId, name, label, addresses, invalid, error }) => (
        <View key={environmentId} className="gap-2 border-t border-border-subtle pt-3">
          <Text accessibilityRole="header" className="text-sm font-t3-semibold text-foreground">
            {name}
          </Text>
          <WsConnectField
            label={gt("Name")}
            value={label}
            maxLength={128}
            autoComplete="off"
            autoCorrect={false}
            editable={!busy}
            onChangeText={(value) => edit(environmentId, { label: value })}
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
            onChangeText={(value) => edit(environmentId, { addresses: value })}
          />
          {invalid || error ? (
            <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
              {error
                ? personalHostErrorText(error, m)
                : gt(
                    "Enter a name and 1 to 8 addresses. Use HTTPS, or HTTP on a private network, without a path.",
                  )}
            </Text>
          ) : null}
        </View>
      ))}
    </WsConnectSheet>
  );
}
