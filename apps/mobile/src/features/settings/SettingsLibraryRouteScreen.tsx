import type { StaticScreenProps } from "@react-navigation/native";

import { SettingsSkillsRouteScreen } from "../skills/SkillsScreens";
import {
  resolveLibraryDeepLinkParams,
  type LibraryDeepLinkParams,
} from "../skills/useSkillsManager";

/** Legacy Library deep link route: forwards to Skills / Package tools with translated params. */
export function SettingsLibraryRouteScreen(
  props: StaticScreenProps<LibraryDeepLinkParams | undefined>,
) {
  const mapped = resolveLibraryDeepLinkParams(props.route.params);
  return <SettingsSkillsRouteScreen route={{ ...props.route, params: mapped }} />;
}
