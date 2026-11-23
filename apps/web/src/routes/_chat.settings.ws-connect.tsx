import { createFileRoute, redirect } from "@tanstack/react-router";

import { isWsConnectAvailable } from "../cloud/publicConfig";
import { SettingsPageContainer } from "../components/settings/settingsLayout";
import { WsConnectAccountSettings } from "../components/settings/WsConnectAccountSettings";

function SettingsWsConnectRoute() {
  return (
    <SettingsPageContainer>
      <WsConnectAccountSettings />
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/_chat/settings/ws-connect")({
  beforeLoad: () => {
    if (!isWsConnectAvailable()) {
      throw redirect({ to: "/settings/connections", search: true, replace: true });
    }
  },
  component: SettingsWsConnectRoute,
});
