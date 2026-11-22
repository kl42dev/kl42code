import { useGT } from "gt-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { hasConnectRegistryPublicConfig, hasWsConnectPublicConfig } from "../cloud/publicConfig";
import { ConnectRegistrySettings } from "./components/ConnectRegistrySettings";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

/** Account-wide Library: points to each checkout's own Library and lists published packages. */
export function SettingsLibraryRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={gt("Library")}>
      <ScrollView
        alwaysBounceVertical
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection
          title={gt("Project Library")}
          footer={
            hasConnectRegistryPublicConfig()
              ? gt(
                  "Each project checkout keeps its own imports, selections and pins under Projects → Agent capabilities. Packages published to your Private Library or Team Library are listed under Connect registry.",
                )
              : gt(
                  "Each project checkout keeps its own imports, selections and pins under Projects → Agent capabilities.",
                )
          }
        >
          <SettingsRow icon="folder" label={gt("Local Library")} target="SettingsProjectOverview" />
          {hasWsConnectPublicConfig() ? (
            <SettingsRow icon="person.2" label={gt("WS Connect")} target="SettingsWsConnect" />
          ) : null}
        </SettingsSection>
        <ConnectRegistrySettings />
      </ScrollView>
    </SettingsScreen>
  );
}
