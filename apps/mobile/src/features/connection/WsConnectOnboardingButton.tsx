import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { wsConnectAccountAtom, wsConnectAddressAtom } from "@t3tools/client-runtime/relay";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { Button } from "../../components/ui/Button";
import { isWsConnectAvailable } from "../cloud/publicConfig";
import { openSettings } from "../settings/settings-navigation";

/** The way to an account's environments from a client that has none saved yet. */
export function WsConnectOnboardingButton() {
  return isWsConnectAvailable() ? <OnboardingButton /> : null;
}

function OnboardingButton() {
  const gt = useGT();
  const navigation = useNavigation();
  const address = useAtomValue(wsConnectAddressAtom);
  const { account } = useAtomValue(wsConnectAccountAtom);
  if (address === null) return null;
  return (
    <View className="mt-3 items-center">
      <Button
        label={
          account
            ? gt("Connect my WS Connect environments")
            : gt("Sign in to {product}", { product: "WS Connect" })
        }
        onPress={() => openSettings(navigation, "SettingsWsConnect")}
      />
    </View>
  );
}
