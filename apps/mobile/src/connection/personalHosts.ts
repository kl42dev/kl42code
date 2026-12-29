import { createPersonalHostSettings } from "@t3tools/client-runtime/relay/personal-host-settings";

import { serverEnvironment } from "../state/server";
import { environmentCatalog } from "./catalog";
import { connectionAtomRuntime } from "./runtime";

/** One directory for every settings page, so a check or connect started on one shows on the other. */
export const personalHosts = createPersonalHostSettings(connectionAtomRuntime, {
  catalogAtom: environmentCatalog.catalogValueAtom,
  configAtom: serverEnvironment.configValueAtom,
});
