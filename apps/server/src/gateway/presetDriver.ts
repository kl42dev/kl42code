import { type GatewayPresetEntry, ProviderDriverKind } from "@t3tools/contracts";

export const gatewayPresetDriver = (entry: GatewayPresetEntry): ProviderDriverKind =>
  ProviderDriverKind.make(entry.config.harness);
