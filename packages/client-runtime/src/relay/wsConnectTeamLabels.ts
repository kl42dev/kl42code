export interface WsConnectTeamLabel {
  readonly name: string;
  readonly disambiguator: string | null;
}

interface LabelEntry {
  readonly team: Team;
  readonly compactId: string;
  length: number;
}

interface Team {
  readonly id: string;
  readonly name: string | null;
}

const INITIAL_DISAMBIGUATOR_LENGTH = 6;
const BIDI_CONTROLS = /\p{Bidi_Control}/gu;

export function isolateBidiText(text: string): string {
  return text ? `\u2068${text.replace(BIDI_CONTROLS, "")}\u2069` : text;
}

function normalizeDestinationLabel(label: string): string {
  return label.replace(BIDI_CONTROLS, "").trim().replace(/\s+/g, " ").toLowerCase();
}

function teamDisambiguator(id: string, compactId: string, length: number): string | null {
  if (length <= 0) return null;
  if (length > compactId.length) return id;
  return compactId.slice(0, length) || id;
}

export function wsConnectTeamIdText(id: string): string {
  return `ID ${id}`;
}

export function formatWsConnectTeamLabel(
  label: WsConnectTeamLabel,
  options?: { readonly isolateName: boolean },
): string {
  const name = options?.isolateName === false ? label.name : isolateBidiText(label.name);
  if (label.disambiguator === null) return name;
  const id = wsConnectTeamIdText(label.disambiguator);
  return name ? `${name} · ${id}` : id;
}

// Compare the whole label so a literal team name cannot imitate a generated label.
export function wsConnectTeamLabels(
  teams: ReadonlyArray<Team>,
  mode: "onCollision" | "always" = "onCollision",
): (id: string, fallbackName?: string | null) => WsConnectTeamLabel {
  const labels = new Map<string, LabelEntry>();
  const initialLength = mode === "always" ? INITIAL_DISAMBIGUATOR_LENGTH : 0;
  for (const team of teams) {
    if (!labels.has(team.id)) {
      labels.set(team.id, { team, compactId: team.id.replaceAll("-", ""), length: initialLength });
    }
  }
  const toLabel = ({ team, compactId, length }: LabelEntry) => ({
    name: (team.name ?? "").replace(BIDI_CONTROLS, ""),
    disambiguator: teamDisambiguator(team.id, compactId, length),
  });

  for (;;) {
    const groups = new Map<string, LabelEntry[]>();
    for (const entry of labels.values()) {
      const key = normalizeDestinationLabel(
        formatWsConnectTeamLabel(toLabel(entry), { isolateName: false }),
      );
      const group = groups.get(key);
      if (group) group.push(entry);
      else groups.set(key, [entry]);
    }

    let changed = false;
    for (const group of groups.values()) {
      if (group.length <= 1) continue;
      const withoutId = group.filter(({ length }) => length === 0);
      if (withoutId.length > 0) {
        for (const entry of withoutId) entry.length = INITIAL_DISAMBIGUATOR_LENGTH;
        changed = true;
      } else {
        for (const entry of group) {
          if (entry.length < entry.compactId.length + 1) {
            entry.length += 1;
            changed = true;
          }
        }
      }
    }
    if (!changed) break;
  }

  return (id, fallbackName) => {
    const entry = labels.get(id);
    return entry
      ? toLabel(entry)
      : {
          name: (fallbackName ?? "").replace(BIDI_CONTROLS, ""),
          disambiguator: teamDisambiguator(
            id,
            id.replaceAll("-", ""),
            INITIAL_DISAMBIGUATOR_LENGTH,
          ),
        };
  };
}
