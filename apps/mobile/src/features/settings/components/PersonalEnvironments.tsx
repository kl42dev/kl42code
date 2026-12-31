import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  personalHostErrorText,
  personalHostStatusText,
  personalHostSummaryText,
  type PersonalHostDirectoryView,
} from "@t3tools/client-runtime/relay/personal-host-settings";
import {
  isWsConnectRestoring,
  wsConnectAccountAtom,
  wsConnectAddressAtom,
} from "@t3tools/client-runtime/relay";
import { useGT, useMessages } from "gt-react-native";
import { useContext, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { ListRow } from "../../../components/ui/ListRow";
import { personalHosts } from "../../../connection/personalHosts";
import { isWsConnectAvailable } from "../../cloud/publicConfig";
import { PersonalEnvironmentManagement } from "./PersonalEnvironmentManagement";
import { SettingsSection } from "./SettingsSection";
import { WsConnectActions, WsConnectSection } from "./WsConnectSettingsParts";

/** The signed-in account's environments on Settings → Connect, with enrollment. */
export function PersonalEnvironmentsPanel() {
  const gt = useGT();
  const view = useAtomValue(personalHosts.view);
  const [managing, setManaging] = useState(false);
  if (view === null || view.status === "unsupported") return null;
  return (
    <WsConnectSection title={gt("Personal environments")}>
      <PersonalEnvironmentRows
        view={view}
        empty={gt("No environments are enrolled in this account yet.")}
      />
      <Button
        size="compact"
        label={managing ? gt("Done") : gt("Manage my relay environments")}
        onPress={() => setManaging(!managing)}
      />
      {managing ? <PersonalEnvironmentManagement /> : null}
    </WsConnectSection>
  );
}

/** The same environments beside the ones saved on this device, or the way to sign in to them. */
export function PersonalRelayEnvironmentRows({ className }: { readonly className?: string }) {
  return isWsConnectAvailable() ? <PersonalRelayEnvironments className={className} /> : null;
}

function PersonalRelayEnvironments({ className }: { readonly className: string | undefined }) {
  const gt = useGT();
  const navigation = useNavigation();
  const address = useAtomValue(wsConnectAddressAtom);
  const state = useAtomValue(wsConnectAccountAtom);
  const view = useAtomValue(personalHosts.view);
  if (address === null) return null;
  const openAccount = () => navigation.navigate("SettingsWsConnect");
  if (state.account === null) {
    const restoring = isWsConnectRestoring(state);
    return (
      <View className={className}>
        <SettingsSection title={gt("Connect", { $context: "product name" })}>
          <ListRow
            label={restoring ? gt("Open Connect") : gt("Sign in")}
            {...(restoring
              ? {}
              : { accessibilityLabel: gt("Sign in to {product}", { product: "Connect" }) })}
            description={gt("Connect to the environments in your account in one tap.")}
            onPress={openAccount}
          />
        </SettingsSection>
      </View>
    );
  }
  if (view === null || view.status === "unsupported") return null;
  return (
    <View className={className}>
      <SettingsSection title={gt("Personal environments")}>
        <View className="gap-3 p-4">
          <PersonalEnvironmentRows
            view={view}
            empty={gt(
              "No environments are enrolled in this account yet. Enroll them under Settings → Connect.",
            )}
          />
          {view.status === "ready" && view.rows.length === 0 ? (
            <Button size="compact" label={gt("Open Connect")} onPress={openAccount} />
          ) : null}
        </View>
      </SettingsSection>
    </View>
  );
}

function PersonalEnvironmentRows({
  view,
  empty,
}: {
  readonly view: PersonalHostDirectoryView;
  readonly empty: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const { rows, status, connectable, summary, error } = view;
  return (
    <>
      <WsConnectActions>
        {connectable > 0 || view.connecting ? (
          <Button
            size="compact"
            tone="primary"
            disabled={connectable === 0}
            label={
              connectable > 0
                ? gt("Connect all ({count})", { count: connectable })
                : gt("Connecting…")
            }
            onPress={() => void personalHosts.connectAll(registry)}
          />
        ) : null}
        <Button
          size="compact"
          disabled={status === "loading" || view.checking}
          label={view.checking ? gt("Checking…") : gt("Refresh")}
          onPress={() => void personalHosts.refresh(registry)}
        />
      </WsConnectActions>
      {summary ? (
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
          {personalHostSummaryText(summary, m)}
        </Text>
      ) : null}
      {status === "loading" ? (
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
          {gt("Loading personal environments…")}
        </Text>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {personalHostErrorText(error, m)}
        </Text>
      ) : null}
      {status === "ready" && rows.length === 0 ? (
        <Text className="text-sm text-foreground-muted">{empty}</Text>
      ) : null}
      {rows.map((row) => (
        <PersonalEnvironmentRow key={row.enrollmentId} row={row} />
      ))}
    </>
  );
}

function PersonalEnvironmentRow({
  row,
}: {
  readonly row: PersonalHostDirectoryView["rows"][number];
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const { label, origin, origins, status, connecting, signInAgain } = row;
  return (
    <View className="flex-row flex-wrap items-center gap-2 border-b border-border-subtle pb-3">
      <View className="min-w-40 flex-1 gap-1">
        <Text className="text-sm font-t3-semibold text-foreground">{label}</Text>
        <Text selectable className="text-xs text-foreground-muted">
          {origin ?? origins.join(" · ")}
        </Text>
        <Text accessibilityLiveRegion="polite" className="text-xs text-foreground-muted">
          {personalHostStatusText(row, m)}
        </Text>
      </View>
      {status === "reachable" || signInAgain ? (
        <Button
          size="compact"
          disabled={connecting}
          label={signInAgain ? gt("Sign in again") : gt("Connect")}
          accessibilityLabel={
            signInAgain
              ? gt("Sign in again to {label}", { label })
              : gt("Connect to {label}", { label })
          }
          onPress={() => void personalHosts.connectOne(registry, row.enrollmentId)}
        />
      ) : null}
    </View>
  );
}
