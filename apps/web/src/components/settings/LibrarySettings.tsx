import { useHasConnectRegistryPublicConfig } from "../../cloud/wsConnect";
import { ConnectRegistrySettings } from "./ConnectRegistrySettings";

export function LibrarySettings() {
  const configured = useHasConnectRegistryPublicConfig();
  return configured ? <ConnectRegistrySettings /> : null;
}
