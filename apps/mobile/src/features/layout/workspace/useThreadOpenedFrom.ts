import { NavigationContext, NavigationRouteContext } from "@react-navigation/native";
import { use, useSyncExternalStore } from "react";
import { threadOpenedFrom } from "./workspace-detail-selection";

/** `threadOpenedFrom` for the route around this component; null outside a navigator. */
export function useThreadOpenedFrom() {
  const navigation = use(NavigationContext);
  const route = use(NavigationRouteContext);
  return useSyncExternalStore(
    (onChange) => navigation?.addListener("state", onChange) ?? (() => {}),
    () => threadOpenedFrom(navigation?.getState(), route?.key),
  );
}
