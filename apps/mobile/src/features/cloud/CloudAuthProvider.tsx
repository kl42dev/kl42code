import { ClerkProvider, getClerkInstance } from "@clerk/expo";
import { tokenCache } from "@clerk/expo/token-cache";
import { useEffect, type ReactNode } from "react";
import { AppState } from "react-native";

import { whenProtectedDataAvailable } from "../../lib/protectedData";
import { cloudAccountService, deactivateCloudRelayAccount } from "./cloudAccountService";
import { isWsConnectAvailable, resolveCloudPublicConfig } from "./publicConfig";
import { wsConnectAddressController, wsConnectController } from "./wsConnect";

// Build-time constant: null when this build has no cloud config.
const publishableKey = isWsConnectAvailable()
  ? null
  : resolveCloudPublicConfig().clerk.publishableKey;

if (publishableKey) {
  // The same native singleton ClerkProvider renders with, so the service
  // observes it for the app's lifetime without a React subscription.
  cloudAccountService.attach(getClerkInstance({ publishableKey }));
} else {
  // Without cloud config no account can ever activate, so drop anything a
  // previous build with cloud enabled left registered.
  deactivateCloudRelayAccount();
}

export function CloudAuthProvider(props: { readonly children: ReactNode }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- validates the persisted WS Connect session on startup and app activation
  useEffect(() => {
    if (publishableKey) return;
    const refresh = () =>
      void whenProtectedDataAvailable()
        .then(wsConnectAddressController.load)
        .then(wsConnectController.refreshSession);
    refresh();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") refresh();
    });
    return () => subscription.remove();
  }, []);

  if (!publishableKey) {
    return props.children;
  }

  return (
    <ClerkProvider publishableKey={publishableKey} tokenCache={tokenCache}>
      {props.children}
    </ClerkProvider>
  );
}
