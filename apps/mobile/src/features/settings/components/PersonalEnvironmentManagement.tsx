import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  accountOnlyRemoval,
  isBatchEnrollable,
  personalHostAccessNote,
  personalHostDrafts,
  personalHostEligibilityText,
  personalHostErrorText,
  personalHostLeftoverNote,
  personalHostReEnrollNote,
  personalHostRemovalText,
  type PersonalHostDraft,
  type PersonalHostError,
  type PersonalHostManagementRow,
  type PersonalHostRemoval,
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
  const [changed, setChanged] = useState<RemovalNotice | null>(null);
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
      {changed ? (
        <View accessibilityRole="alert" className="gap-1">
          <Text className="text-xs font-t3-semibold text-danger-foreground">{changed.label}</Text>
          <Text className="text-xs text-danger-foreground">
            {personalHostErrorText(changed.error, m)}
          </Text>
        </View>
      ) : null}
      {rows.length === 0 ? (
        <Text className="text-sm text-foreground-muted">
          {gt("Add an environment to this device first, then enroll it here.")}
        </Text>
      ) : null}
      {rows.map((row) => (
        <ManagementRow
          key={row.environmentId}
          row={row}
          onEdit={() => setEnrolling([row])}
          onChanged={setChanged}
        />
      ))}
      {enrolling ? <EnrollSheet rows={enrolling} onClose={() => setEnrolling(null)} /> : null}
    </View>
  );
}

interface RemovalNotice {
  readonly label: string;
  readonly error: PersonalHostError;
}

function ManagementRow({
  row,
  onEdit,
  onChanged,
}: {
  readonly row: PersonalHostManagementRow;
  readonly onEdit: () => void;
  /** Reports a removal that needs another review, which its row may no longer show. */
  readonly onChanged: (notice: RemovalNotice | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const [removing, setRemoving] = useState(false);
  const [failed, setFailed] = useState<{
    readonly key: string;
    readonly error: PersonalHostError;
  } | null>(null);
  const { label, record, eligibility, removal } = row;
  const eligible = eligibility === "eligible";
  // Names everything a confirmation was opened for, so that a change of any of it closes it.
  const key = JSON.stringify(removal);
  const error = failed?.key === key ? failed.error : null;
  const accountOnly = removal && error ? accountOnlyRemoval(removal, error) : null;

  async function remove(reviewed: PersonalHostRemoval) {
    setRemoving(true);
    setFailed(null);
    onChanged(null);
    const problem = await personalHosts.removePersonalHost(registry, reviewed);
    if (problem?.reason === "enrollment-changed") onChanged({ label, error: problem });
    else setFailed(problem && { key, error: problem });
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
        {removal?.mode === "host-only"
          ? personalHostLeftoverNote(m)
          : record && eligible
            ? gt("Enrolled")
            : personalHostEligibilityText(eligibility, m)}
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
        {eligibility === "check-failed" ? (
          <Button
            size="compact"
            label={gt("Check again")}
            accessibilityLabel={gt("Check {label} again", { label })}
            onPress={() => personalHosts.checkEnrollment(registry, row.environmentId)}
          />
        ) : null}
        {removal || record ? (
          <RemoveButton
            key={key}
            label={label}
            removal={removal}
            disabled={removing}
            onConfirm={remove}
          />
        ) : null}
        {accountOnly ? (
          <RemoveButton
            label={label}
            removal={accountOnly}
            disabled={removing}
            onConfirm={remove}
          />
        ) : null}
      </WsConnectActions>
    </WsConnectRow>
  );
}

/** Asks before one removal. While what it would do is unknown, it cannot be pressed. */
function RemoveButton({
  label,
  removal,
  disabled,
  onConfirm,
}: {
  readonly label: string;
  readonly removal: PersonalHostRemoval | null;
  readonly disabled: boolean;
  readonly onConfirm: (removal: PersonalHostRemoval) => Promise<void>;
}) {
  const gt = useGT();
  const m = useMessages();
  const accountOnly = removal?.mode === "account-only";
  return (
    <WsConnectConfirmButton
      label={accountOnly ? gt("Remove from account only") : gt("Remove")}
      ariaLabel={
        accountOnly
          ? gt("Remove {label} from account only", { label })
          : gt("Remove {label}", { label })
      }
      title={gt("Remove {label}?", { label })}
      description={removal ? personalHostRemovalText(label, removal, m) : ""}
      disabled={disabled || removal === null}
      onConfirm={() => {
        if (removal) void onConfirm(removal);
      }}
    />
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
