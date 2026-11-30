import { useAtomValue } from "@effect/atom-react";
import { wsConnectAccountAtom, wsConnectOriginAtom } from "@t3tools/client-runtime/relay";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { isWsConnectAvailable } from "../../cloud/publicConfig";
import { useHasConnectRegistryPublicConfig } from "../../cloud/wsConnect";
import { Button } from "../ui/button";
import { ConnectRegistrySettings } from "./ConnectRegistrySettings";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** Account-wide Library: points to project Library selections and lists published packages. */
export function LibrarySettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const registry = useHasConnectRegistryPublicConfig();
  const wsConnectOrigin = useAtomValue(wsConnectOriginAtom);
  const { account } = useAtomValue(wsConnectAccountAtom);
  return (
    <SettingsPageContainer>
      <SettingsSection {...searchableSetting("library-checkouts")}>
        <SettingsRow
          title={gt("Local Library")}
          description={gt(
            "Imported and authored revisions are stored in each environment's Library. Author portable MCP packages or choose a project's revisions under Projects → Agent capabilities; a checkout's t3.json can pin its own.",
          )}
          control={
            <Button
              render={<Link to="/settings/projects" hash="project-library" />}
              size="sm"
              variant="outline"
            >
              <T>Open project Library</T>
            </Button>
          }
        />
        {registry ? (
          <SettingsRow
            title={gt("Published packages")}
            description={gt(
              "Packages published to your Private Library or team Libraries are listed under Connect registry.",
            )}
          />
        ) : null}
        {isWsConnectAvailable() ? (
          <SettingsRow
            title={gt("WS Connect")}
            description={
              account && wsConnectOrigin
                ? gt("Signed in to {server}", { server: wsConnectOrigin })
                : gt("Sign in to use Connect registry and team Libraries.")
            }
            control={
              <Button render={<Link to="/settings/ws-connect" />} size="sm" variant="outline">
                <T>Open WS Connect</T>
              </Button>
            }
          />
        ) : null}
      </SettingsSection>
      {registry ? <ConnectRegistrySettings /> : null}
    </SettingsPageContainer>
  );
}
