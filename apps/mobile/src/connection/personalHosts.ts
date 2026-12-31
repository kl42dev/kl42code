import { createConnectEnvironments } from "@t3tools/client-runtime/relay/connect-environments";
import { createPersonalHostSettings } from "@t3tools/client-runtime/relay/personal-host-settings";
import { createTeamHostSharing } from "@t3tools/client-runtime/relay/team-host-sharing";

import { serverEnvironment } from "../state/server";
import { environmentCatalog } from "./catalog";
import { connectionAtomRuntime } from "./runtime";

/** One directory for every settings page, so a check or connect started on one shows on the other. */
export const personalHosts = createPersonalHostSettings(connectionAtomRuntime, {
  catalogAtom: environmentCatalog.catalogValueAtom,
  configAtom: serverEnvironment.configValueAtom,
});

export const connectEnvironments = createConnectEnvironments(connectionAtomRuntime, {
  personalHosts,
  catalogAtom: environmentCatalog.catalogValueAtom,
});

/** The environments that this account shares with its teams. */
export const teamHostSharing = createTeamHostSharing(connectionAtomRuntime, {
  catalogAtom: environmentCatalog.catalogValueAtom,
  configAtom: serverEnvironment.configValueAtom,
});
