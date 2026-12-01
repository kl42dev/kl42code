import type {
  SkillsLocalPackageFilterEdit,
  SkillsManagerSource,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import type { SkillInventoryInstanceStatus } from "@t3tools/contracts";
import { LibraryPackageId } from "@t3tools/contracts/library";
import * as Schema from "effect/Schema";
import { msg, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { Badge } from "../ui/badge";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { SkillsAction, SkillsDisabledReason, useSkillsReason } from "./SkillsFeedback";
import { useSkillTeamName } from "./SkillsRows";
import type { SkillsViewProps } from "./useSkillsManager";

const sourceStatus = {
  loading: msg("Loading…"),
  ready: msg("Ready", { $context: "Skills source status" }),
  partial: msg("Partial results"),
  truncated: msg("Limited results"),
  error: msg("Request failed"),
  denied: msg("Access denied"),
  unavailable: msg("Unavailable"),
} satisfies Record<SkillsManagerSource["status"], string>;

const instanceStatus = {
  held: msg("Held"),
  stale: msg("Stale"),
  disabled: msg("Disabled"),
  unsupported: msg("Unsupported"),
  unavailable: msg("Unavailable"),
} satisfies Record<SkillInventoryInstanceStatus["status"], string>;

const isPackageId = Schema.is(LibraryPackageId);

export function SkillsSources({ adapter, snapshot }: SkillsViewProps) {
  const gt = useGT();
  const resolve = useMessages();
  const reason = useSkillsReason();
  const teamName = useSkillTeamName();
  const query = snapshot.query.trim();
  const { localPackageFilterEdit, teamDirectoryRetry } = snapshot;
  return (
    <section aria-label={gt("Skill sources")} className="min-w-0 space-y-3">
      <ul className="grid min-w-0 gap-2 @min-[42rem]:grid-cols-3">
        {snapshot.sources.map((source) => {
          const progress = snapshot.sourceProgress[source.id];
          const name =
            source.id === "inventory"
              ? gt("Provider inventory")
              : source.id === "local"
                ? gt("Local Library")
                : teamName(source.id, source.label);
          return (
            <li key={source.id} className="min-w-0 space-y-2 rounded-lg border border-border p-2.5">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-sm">
                <span className="font-medium wrap-anywhere">{name}</span>
                <Badge size="sm" variant={source.status === "denied" ? "warning" : "secondary"}>
                  {resolve(sourceStatus[source.status])}
                </Badge>
                {source.stale ? (
                  <Badge size="sm" variant="warning">
                    {gt("Stale results")}
                  </Badge>
                ) : null}
              </div>
              {progress?.reason && progress.reason !== "ready" && progress.reason !== "denied" ? (
                <p className="text-xs wrap-anywhere text-muted-foreground">
                  {reason(progress.reason)}
                </p>
              ) : null}
              {progress?.inventory?.checkout === "worktree-missing" ? (
                <p className="text-xs text-muted-foreground">{gt("Worktree missing")}</p>
              ) : null}
              {progress?.inventory?.instances
                .filter((instance) => instance.status !== "held")
                .map((instance) => (
                  <p
                    key={instance.instanceId}
                    className="text-xs wrap-anywhere text-muted-foreground"
                  >
                    {instance.instanceId} · {resolve(instanceStatus[instance.status])}
                  </p>
                ))}
              {progress?.inventory?.instancesTruncated ? (
                <p className="text-xs text-muted-foreground">
                  {gt("Additional provider instances omitted.")}
                </p>
              ) : null}
              {progress?.mode === "packages" ? (
                <p className="text-xs text-muted-foreground">{gt("Package summaries only")}</p>
              ) : null}
              <div className="flex flex-wrap items-start gap-2">
                <SkillsAction
                  size="xs"
                  capability={source.retry}
                  label={gt("Retry {source}", { source: name })}
                  onClick={() => adapter.retry(source.id)}
                >
                  {gt("Retry")}
                </SkillsAction>
                {source.active ? (
                  <SkillsAction
                    size="xs"
                    capability={source.continuation}
                    label={
                      progress?.reason === "indexing"
                        ? gt("Continue search")
                        : gt("Load more from {source}", { source: name })
                    }
                    onClick={() => adapter.loadMore(source.id)}
                  >
                    {progress?.reason === "indexing" ? gt("Continue search") : gt("Load more")}
                  </SkillsAction>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      {localPackageFilterEdit ? (
        <LocalFilter adapter={adapter} edit={localPackageFilterEdit} />
      ) : null}
      {snapshot.tab === "connect" || query ? (
        <ConnectTeamFilter adapter={adapter} snapshot={snapshot} />
      ) : null}
      {teamDirectoryRetry && snapshot.connectToolsLaunch?.reason !== "unavailable" ? (
        <SkillsAction size="xs" capability={teamDirectoryRetry} onClick={adapter.retryTeams}>
          {gt("Retry teams")}
        </SkillsAction>
      ) : null}
    </section>
  );
}

function LocalFilter({
  adapter,
  edit,
}: {
  readonly adapter: SkillsViewProps["adapter"];
  readonly edit: SkillsLocalPackageFilterEdit;
}) {
  const gt = useGT();
  const { applied, apply, clear } = edit;
  const reasonId = useId();
  const [draft, setDraft] = useState<{
    readonly text: string;
    readonly submitted?: LibraryPackageId | null;
  } | null>(null);
  if (draft && draft.submitted === applied) setDraft(null);
  return (
    <form
      className="flex flex-wrap items-start gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!apply.enabled) return;
        const input = event.currentTarget.elements.namedItem("packageId");
        if (!(input instanceof HTMLInputElement)) return;
        const text = input.value;
        const id = text.trim();
        if (isPackageId(id)) {
          setDraft({ text, submitted: id });
          adapter.setLocalPackageFilter(id);
        } else {
          input.setCustomValidity(gt("Enter a valid package ID."));
          input.reportValidity();
        }
      }}
    >
      <div className="min-w-0 flex-1 basis-48">
        <Input
          name="packageId"
          size="sm"
          required
          readOnly={!apply.enabled}
          aria-label={gt("Exact package ID")}
          aria-describedby={apply.enabled ? undefined : reasonId}
          placeholder={gt("Exact package ID")}
          value={draft?.text ?? applied ?? ""}
          onChange={(event) => {
            event.currentTarget.setCustomValidity("");
            setDraft({ text: event.currentTarget.value });
          }}
        />
      </div>
      <SkillsAction type="submit" capability={apply} reasonId={reasonId}>
        {gt("Filter")}
      </SkillsAction>
      {clear ? (
        <SkillsAction
          variant="ghost"
          capability={clear}
          onClick={() => {
            if (draft) setDraft({ ...draft, submitted: null });
            adapter.setLocalPackageFilter(null);
          }}
        >
          {gt("Clear filter")}
        </SkillsAction>
      ) : null}
    </form>
  );
}

function ConnectTeamFilter({ adapter, snapshot }: SkillsViewProps) {
  const gt = useGT();
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="text-sm font-medium">{gt("Search teams")}</legend>
      <p className="text-xs text-muted-foreground">
        {gt(
          "Search includes Personal and up to four selected teams. Selecting another replaces the oldest choice.",
        )}
      </p>
      <div className="flex flex-wrap items-start gap-3">
        {snapshot.teams.map((team) =>
          team.ref.scope === "private" ? null : (
            <TeamChoice key={team.ref.scope} team={team} adapter={adapter} />
          ),
        )}
      </div>
    </fieldset>
  );
}

function TeamChoice({
  adapter,
  team,
}: {
  readonly adapter: SkillsViewProps["adapter"];
  readonly team: SkillsManagerSnapshot["teams"][number];
}) {
  const gt = useGT();
  const reasonId = useId();
  const name = useSkillTeamName()(team.ref.scope, team.displayName);
  return (
    <div className="space-y-1">
      <label className="flex min-w-0 items-center gap-2 text-sm wrap-anywhere">
        <Checkbox
          checked={team.selected}
          disabled={!team.select.enabled}
          aria-describedby={team.select.enabled ? undefined : reasonId}
          onCheckedChange={(selected) => adapter.setTeamScope(team.ref.scope, selected)}
        />
        {name}
      </label>
      <SkillsDisabledReason id={reasonId} capability={team.select} />
      <SkillsAction
        size="xs"
        opensDetail
        capability={team.tools}
        label={gt("Package tools for {source}", { source: name })}
        onClick={() => adapter.openPackageTools(undefined, team.ref)}
      >
        {gt("Package tools")}
      </SkillsAction>
    </div>
  );
}
