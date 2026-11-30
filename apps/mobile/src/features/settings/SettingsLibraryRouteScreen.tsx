import { useGT } from "gt-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { isWsConnectAvailable } from "../cloud/publicConfig";
import { useHasConnectRegistryPublicConfig } from "../cloud/wsConnect";
import { ConnectRegistrySettings } from "./components/ConnectRegistrySettings";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

/** Account-wide Library: points to project Library selections and lists published packages. */
export function SettingsLibraryRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const registryConfigured = useHasConnectRegistryPublicConfig();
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
            registryConfigured
              ? gt(
                  "Imported and authored revisions are stored in each environment's Library. Author portable MCP packages or choose a project's revisions under Projects → Agent capabilities; a checkout's t3.json can pin its own. Packages published to your Private Library or team Libraries are listed under Connect registry.",
                )
              : gt(
                  "Imported and authored revisions are stored in each environment's Library. Author portable MCP packages or choose a project's revisions under Projects → Agent capabilities; a checkout's t3.json can pin its own.",
                )
          }
        >
          <SettingsRow icon="folder" label={gt("Local Library")} target="SettingsProjectOverview" />
          {isWsConnectAvailable() ? (
            <SettingsRow icon="person.2" label={gt("WS Connect")} target="SettingsWsConnect" />
          ) : null}
        </SettingsSection>
        <ConnectRegistrySettings />
      </ScrollView>
    </SettingsScreen>
  );
}
