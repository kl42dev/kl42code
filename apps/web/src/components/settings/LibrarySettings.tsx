import type { ConnectRegistryScope } from "@t3tools/contracts/connectRegistry";
import { useHasConnectRegistryPublicConfig } from "../../cloud/wsConnect";
import { ConnectRegistrySettings } from "./ConnectRegistrySettings";

export function LibrarySettings({
  scope = null,
  enabled = true,
}: {
  readonly scope?: ConnectRegistryScope | null;
  readonly enabled?: boolean;
} = {}) {
  const configured = useHasConnectRegistryPublicConfig();
  return configured ? <ConnectRegistrySettings scope={scope} enabled={enabled} /> : null;
}
