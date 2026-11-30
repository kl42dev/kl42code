import type {
  SkillsManagerAdapter,
  SkillsRemoteChip,
  SkillsRowView,
} from "@t3tools/client-runtime/state/skillsManager";
import { msg, useGT, useMessages } from "gt-react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { useSkillsReason } from "./SkillsFeedback";
import type { SkillsViewProps } from "./useSkillsManager";

const badgeLabels: Readonly<Record<string, string>> = {
  held: msg("Held"),
  workspace: msg("Workspace"),
  user: msg("Personal"),
  "built-in": msg("Built-in"),
  admin: msg("Admin"),
  managed: msg("Managed"),
  plugin: msg("Plugin"),
  "account-synced": msg("Synced"),
  trash: msg("Trash"),
  neutral: msg("Shared skills"),
  unknown: msg("Unknown source"),
  package: msg("Package"),
  private: msg("Personal"),
  empty: msg("Empty"),
  incomplete: msg("Incomplete"),
  "manifest-invalid": msg("Manifest invalid"),
  "too-large": msg("Manifest too large"),
  "manifest-missing": msg("Manifest missing"),
};

export function useSkillBadgeLabel() {
  const m = useMessages();
  return (tag: string) => (Object.hasOwn(badgeLabels, tag) ? m(badgeLabels[tag]!) : tag);
}

export function useSkillChipLabel() {
  const gt = useGT();
  return (chip: SkillsRemoteChip) =>
    chip.ref.source.scope === "private" ? gt("Personal") : chip.displayName;
}

export function isSkillsConnectSignedOut(snapshot: SkillsViewProps["snapshot"]) {
  return (
    snapshot.teamsStatus === "idle" &&
    snapshot.sources.some((source) => source.id === "private" && source.status === "unavailable") &&
    !snapshot.sourceProgress.private?.reason
  );
}

export function SkillsRows({ adapter, snapshot }: SkillsViewProps) {
  const gt = useGT();
  if (snapshot.rows.length === 0) {
    return (
      <p role="status" className="py-3 text-sm text-muted-foreground">
        {snapshot.tab === "connect" && isSkillsConnectSignedOut(snapshot)
          ? gt("Sign in to browse Connect skills.")
          : snapshot.sources.some((source) => source.status === "loading")
            ? gt("Loading…")
            : gt("No matching skills.")}
      </p>
    );
  }
  return (
    <ul aria-label={gt("Skill results")} className="min-w-0 divide-y divide-border">
      {snapshot.rows.map((row) => (
        <SkillsRow
          key={row.id}
          row={row}
          adapter={adapter}
          canReadRevision={snapshot.permissions.readRevision}
        />
      ))}
    </ul>
  );
}

function SkillsRow({
  row,
  adapter,
  canReadRevision,
}: {
  readonly row: SkillsRowView;
  readonly adapter: SkillsManagerAdapter;
  readonly canReadRevision: boolean;
}) {
  const gt = useGT();
  const label = useSkillBadgeLabel();
  const chipLabel = useSkillChipLabel();
  const reason = useSkillsReason();
  const disabled = row.ref.kind === "local" && !canReadRevision;
  return (
    <li className="min-w-0 space-y-1.5 px-1 py-2.5 [content-visibility:auto] [contain-intrinsic-block-size:auto_4rem]">
      <Button
        size="sm-multiline"
        variant="ghost"
        disabled={disabled}
        data-skills-detail-trigger
        onClick={() => adapter.openDetail(row.ref)}
      >
        <span className="text-start wrap-anywhere">{row.name}</span>
      </Button>
      {disabled ? <p className="text-xs text-muted-foreground">{reason("denied")}</p> : null}
      {row.description ? (
        <p className="text-sm wrap-anywhere text-muted-foreground">{row.description}</p>
      ) : null}
      {row.badges.length > 0 || row.chips.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {row.badges
            .filter((badge) => !row.chips.some((chip) => chip.ref.source.scope === badge))
            .map((badge) => (
              <Badge key={badge} size="sm" variant="secondary">
                <span className="wrap-anywhere">{label(badge)}</span>
              </Badge>
            ))}
          {row.chips.map((chip) => (
            <div
              key={chip.ref.source.scope}
              className="flex min-w-0 flex-wrap items-center gap-1.5"
            >
              <Button
                size="sm-multiline"
                variant="outline"
                aria-label={gt("{name} in {source}", { name: row.name, source: chipLabel(chip) })}
                data-skills-detail-trigger
                onClick={() => adapter.openDetail(row.ref, chip.ref.source)}
              >
                <span className="wrap-anywhere">{chipLabel(chip)}</span>
              </Button>
              {chip.skillsNextCursor ? (
                <Button size="xs" variant="ghost" onClick={() => adapter.continueHead(chip.ref)}>
                  {gt("Continue revision")}
                </Button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </li>
  );
}
