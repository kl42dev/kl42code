import { isolateBidiText } from "../state/connectRegistry.ts";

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
