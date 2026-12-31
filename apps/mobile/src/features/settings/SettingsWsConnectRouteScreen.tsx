import { useGT } from "gt-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { WsConnectFormScrollView } from "./components/WsConnectSettingsParts";
import { SettingsScreen } from "./components/SettingsScreen";
import { WsConnectAccountSettings } from "./components/WsConnectAccountSettings";

export function SettingsWsConnectRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={gt("Connect", { $context: "product name" })}>
      <WsConnectFormScrollView
        alwaysBounceVertical
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <WsConnectAccountSettings />
      </WsConnectFormScrollView>
    </SettingsScreen>
  );
}
