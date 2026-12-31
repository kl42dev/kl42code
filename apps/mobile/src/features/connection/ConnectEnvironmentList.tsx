import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  isWsConnectRestoring,
  wsConnectAccountAtom,
  wsConnectAddressAtom,
} from "@t3tools/client-runtime/relay";
import {
  chosenConnectRows,
  connectEnvironmentsNotice,
  connectNotAnsweringText,
  environmentAccessLabel,
  toggleConnectRow,
  type ConnectEnvironmentsView,
  type ConnectSelection,
} from "@t3tools/client-runtime/relay/connect-environments";
import {
  personalHostErrorText,
  personalHostRemovalText,
  personalHostStatusText,
  type PersonalHostRow,
} from "@t3tools/client-runtime/relay/personal-host-settings";
import { useGT, useMessages } from "gt-react-native";
import { useContext, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { connectEnvironments, personalHosts } from "../../connection/personalHosts";
import { isWsConnectAvailable } from "../cloud/publicConfig";
import { wsConnectController } from "../cloud/wsConnect";

/** The environments of the signed-in Connect account that this device does not have yet. */
export function ConnectEnvironmentList({ onAdded }: { readonly onAdded?: () => void }) {
  const gt = useGT();
  return isWsConnectAvailable() ? (
    <ListSection title={gt("From Connect")}>
      <Offers onAdded={onAdded} />
    </ListSection>
  ) : null;
}

function Offers({ onAdded }: { readonly onAdded: (() => void) | undefined }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const registry = useContext(RegistryContext);
  const address = useAtomValue(wsConnectAddressAtom);
  const account = useAtomValue(wsConnectAccountAtom);
  const view = useAtomValue(connectEnvironments.view);
  if (view !== null) {
    return (
      <Offered
        view={view}
        onRefresh={() => void connectEnvironments.refresh(registry)}
        onAdded={onAdded}
      />
    );
  }
  if (address === null || isWsConnectRestoring(account)) {
    return <Notice text={gt("Loading your environments…")} />;
  }
  if (account.restoreStatus === "failed") {
    return (
      <Notice
        text={connectNotAnsweringText(m)}
        onRetry={() => void wsConnectController.refreshSession()}
      />
    );
  }
  return (
    <ListRow
      label={gt("Sign in to {product}", { product: "Connect" })}
      description={gt("Sign in to Connect to add machines from your account and your teams.")}
      onPress={() => navigation.navigate("SettingsWsConnect")}
    />
  );
}

function Notice({
  text,
  onRetry = null,
}: {
  readonly text: string;
  readonly onRetry?: (() => void) | null;
}) {
  const gt = useGT();
  return (
    <>
      <Text accessibilityLiveRegion="polite" className="p-4 text-sm text-foreground-muted">
        {text}
      </Text>
      {onRetry ? (
        <ListActionRow icon="arrow.clockwise" label={gt("Try again")} onPress={onRetry} />
      ) : null}
    </>
  );
}

function Offered({
  view,
  onRefresh,
  onAdded,
}: {
  readonly view: ConnectEnvironmentsView;
  readonly onRefresh: () => void;
  readonly onAdded: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const { rows, status, checking } = view;
  const [selection, setSelection] = useState<ConnectSelection>(null);
  const [adding, setAdding] = useState(false);
  const chosen = chosenConnectRows(rows, selection);
  const notice = connectEnvironmentsNotice(view, m);

  async function add() {
    const environmentIds = chosen.map(({ environmentId }) => environmentId);
    setAdding(true);
    setSelection(new Set(environmentIds));
    const { failed, selection: left } = await connectEnvironments.add(registry, environmentIds);
    setAdding(false);
    setSelection(left);
    if (failed.length === 0) onAdded?.();
    else Dialog.alert(gt("Could not add {environments}", { environments: failed.join(", ") }));
  }

  return (
    <>
      {notice ? <Notice text={notice} onRetry={status === "failed" ? onRefresh : null} /> : null}
      {rows.map((row) => {
        const { environmentId, label, address, teams, own, ready } = row;
        return (
          <View key={environmentId}>
            <SelectionRow
              role="checkbox"
              title={label}
              subtitle={[
                environmentAccessLabel(teams, m),
                address === label ? null : address,
                own && !ready ? personalHostStatusText(own, m) : null,
              ]
                .filter(Boolean)
                .join(" · ")}
              subtitleNumberOfLines={4}
              selected={chosen.includes(row)}
              disabled={adding}
              onPress={() => setSelection(toggleConnectRow(rows, selection, environmentId))}
            />
            {own ? <RemoveFromAccount own={own} disabled={adding} /> : null}
          </View>
        );
      })}
      {rows.length === 0 && status !== "failed" ? (
        <Notice
          text={
            checking
              ? gt("Loading your environments…")
              : gt("Every environment in your Connect account is on this device.")
          }
        />
      ) : null}
      <View className="flex-row flex-wrap gap-2 p-4">
        {rows.length > 0 ? (
          <Button
            size="compact"
            tone="primary"
            loading={adding}
            disabled={status === "loading" || chosen.length === 0}
            label={
              chosen.length > 1 && chosen.length === rows.length
                ? gt("Add all ({count})", { count: chosen.length })
                : gt("Add ({count})", { count: chosen.length })
            }
            onPress={() => void add()}
          />
        ) : null}
        {status === "failed" ? null : (
          <Button
            size="compact"
            disabled={checking || adding}
            label={checking ? gt("Checking…") : gt("Refresh")}
            onPress={onRefresh}
          />
        )}
      </View>
    </>
  );
}

/** Nothing else on this device lists a machine that is only in the account. */
function RemoveFromAccount({
  own: { label, accountRemoval, connecting },
  disabled,
}: {
  readonly own: PersonalHostRow;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  if (accountRemoval === null) return null;
  return (
    <ListActionRow
      tone="danger"
      label={gt("Remove {label} from account", { label })}
      disabled={disabled || connecting}
      onPress={() =>
        Dialog.confirm({
          title: gt("Remove {label} from account", { label }),
          message: personalHostRemovalText(label, accountRemoval, m),
          confirmText: gt("Remove from account"),
          destructive: true,
          onConfirm: () =>
            void personalHosts.removePersonalHost(registry, accountRemoval).then((error) => {
              if (error) Dialog.alert(personalHostErrorText(error, m));
            }),
        })
      }
    />
  );
}
