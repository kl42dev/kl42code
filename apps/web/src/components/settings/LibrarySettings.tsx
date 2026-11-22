import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { hasConnectRegistryPublicConfig, hasWsConnectPublicConfig } from "../../cloud/publicConfig";
import { Button } from "../ui/button";
import { ConnectRegistrySettings } from "./ConnectRegistrySettings";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** Account-wide Library: points to each checkout's own Library and lists published packages. */
export function LibrarySettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const registry = hasConnectRegistryPublicConfig();
  return (
    <SettingsPageContainer>
      <SettingsSection {...searchableSetting("library-checkouts")}>
        <SettingsRow
          title={gt("Local Library")}
          description={gt(
            "Each project checkout keeps its own imports, selections and pins under Projects → Agent capabilities.",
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
              "Packages published to your Private Library or Team Library are listed under Connect registry.",
            )}
          />
        ) : null}
        {hasWsConnectPublicConfig() ? (
          <SettingsRow
            title={gt("WS Connect")}
            description={gt("Sign in to use Connect registry and Team Library.")}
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
