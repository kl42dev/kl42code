import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { isolateBidiText } from "../state/connectRegistry.ts";
import type { TeamHostWorkspacePhase } from "./teamHostWorkspace.ts";

const UUID_TEAM_ID_PREFIX = /^[0-9a-f]{8}-[0-9a-f]{4}-/iu;

export function formatTeamHostShortTeamId(teamId: string): string {
  if (UUID_TEAM_ID_PREFIX.test(teamId)) return teamId.slice(0, 8);
  if (teamId.length <= 12) return teamId;
  return `${teamId.slice(0, 4)}…${teamId.slice(-4)}`;
}

export function formatTeamHostTeamLabel(teamId: string, name: string | null): string {
  const shortId = formatTeamHostShortTeamId(teamId);
  return name === null ? shortId : `${isolateBidiText(name)} (${shortId})`;
}

const phaseMessages = {
  available: msg("Disconnected"),
  connecting: msg("Connecting…"),
  connected: msg("Connected"),
  offline: msg("This device is offline."),
  retrying: msg("Cannot reach the host. Check your LAN or NetBird connection."),
  denied: msg("Team access was denied. Refresh your grants or contact an administrator."),
  "proof-invalid": msg(
    "Device proof was rejected. Refresh team servers and reconnect to try again.",
  ),
  "relay-internal": msg(
    "The relay reported an internal error. Refresh team servers and try again.",
  ),
  unavailable: msg("The host could not be verified or reached. Check the approved HTTPS route."),
} satisfies Record<TeamHostWorkspacePhase, string>;

export function teamHostPhaseText(phase: TeamHostWorkspacePhase, m: MFunctionType): string {
  return m(phaseMessages[phase]);
}
