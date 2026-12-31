import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  isWsConnectRestoring,
  wsConnectAccountAtom,
  wsConnectAddressAtom,
} from "@t3tools/client-runtime/relay";
import {
  environmentAccessLabel,
  type ConnectEnvironmentRow,
  type ConnectEnvironmentsView,
} from "@t3tools/client-runtime/relay/connect-environments";
import {
  personalHostErrorText,
  personalHostRemovalText,
  personalHostStatusText,
  type PersonalHostRow,
} from "@t3tools/client-runtime/relay/personal-host-settings";
import type { EnvironmentId } from "@t3tools/contracts";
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
    return <NotAnswering onRetry={() => void wsConnectController.refreshSession()} />;
  }
  return (
    <ListRow
      label={gt("Sign in to {product}", { product: "Connect" })}
      description={gt("Sign in to Connect to add machines from your account and your teams.")}
      onPress={() => navigation.navigate("SettingsWsConnect")}
    />
  );
}

function Notice({ text }: { readonly text: string }) {
  return (
    <Text accessibilityLiveRegion="polite" className="p-4 text-sm text-foreground-muted">
      {text}
    </Text>
  );
}

function NotAnswering({ onRetry }: { readonly onRetry: () => void }) {
  const gt = useGT();
  return (
    <>
      <Notice
        text={gt("Connect is not answering. The environments on this device keep working.")}
      />
      <ListActionRow icon="arrow.clockwise" label={gt("Try again")} onPress={onRetry} />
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
  // Everything that answers is chosen until the user says otherwise.
  const [picked, setPicked] = useState<ReadonlyMap<EnvironmentId, boolean>>(new Map());
  const [adding, setAdding] = useState(false);
  const isChosen = ({ environmentId, ready }: ConnectEnvironmentRow) =>
    picked.get(environmentId) ?? ready;
  const chosen = rows.filter(isChosen);

  async function add() {
    const environmentIds = chosen.map(({ environmentId }) => environmentId);
    setAdding(true);
    setPicked(new Map(environmentIds.map((environmentId) => [environmentId, true])));
    const failed = await connectEnvironments.add(registry, environmentIds);
    setAdding(false);
    setPicked(new Map());
    if (failed.length === 0) onAdded?.();
    else Dialog.alert(gt("Could not add {environments}", { environments: failed.join(", ") }));
  }

  return (
    <>
      {status === "failed" ? <NotAnswering onRetry={onRefresh} /> : null}
      {rows.map((row) => {
        const { environmentId, label, address, teams, own, ready } = row;
        const selected = isChosen(row);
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
              selected={selected}
              disabled={adding}
              onPress={() => setPicked(new Map(picked).set(environmentId, !selected))}
            />
            {own && !ready ? <RemoveFromAccount own={own} disabled={adding} /> : null}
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
            disabled={chosen.length === 0}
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

/** For a machine that is gone: nothing on this device could take it out of the account. */
function RemoveFromAccount({
  own: { label, accountRemoval, connecting, status },
  disabled,
}: {
  readonly own: PersonalHostRow;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  if (accountRemoval === null || connecting || status === "checking") return null;
  return (
    <ListActionRow
      tone="danger"
      label={gt("Remove {label} from account", { label })}
      disabled={disabled}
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
