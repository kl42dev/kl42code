import type {
  SkillsManagerSource,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import type { SkillInventoryInstanceStatus } from "@t3tools/contracts";
import { LibraryPackageId } from "@t3tools/contracts/library";
import * as Schema from "effect/Schema";
import { msg, useGT, useMessages } from "gt-react";
import { useId } from "react";

import { Badge } from "../ui/badge";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { SkillsAction, SkillsDisabledReason, useSkillsReason } from "./SkillsFeedback";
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
  const query = snapshot.query.trim();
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
                : source.id === "private"
                  ? gt("Personal")
                  : source.label;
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
      {snapshot.tab === "library" || snapshot.localPackageFilter || query ? (
        <LocalFilter key={snapshot.localPackageFilter} adapter={adapter} snapshot={snapshot} />
      ) : null}
      {snapshot.tab === "connect" || query ? (
        <ConnectTeamFilter adapter={adapter} snapshot={snapshot} />
      ) : null}
    </section>
  );
}

function LocalFilter({ adapter, snapshot }: SkillsViewProps) {
  const gt = useGT();
  const capability = snapshot.controls.setLocalPackageFilter;
  const reasonId = useId();
  return (
    <form
      className="flex flex-wrap items-start gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!capability.enabled) return;
        const input = event.currentTarget.elements.namedItem("packageId");
        if (!(input instanceof HTMLInputElement)) return;
        const id = input.value.trim();
        if (isPackageId(id)) adapter.setLocalPackageFilter(id);
        else {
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
          readOnly={!capability.enabled}
          aria-label={gt("Exact package ID")}
          aria-describedby={capability.enabled ? undefined : reasonId}
          placeholder={gt("Exact package ID")}
          defaultValue={snapshot.localPackageFilter ?? ""}
          onChange={(event) => event.currentTarget.setCustomValidity("")}
        />
      </div>
      <SkillsAction type="submit" capability={capability} reasonId={reasonId}>
        {gt("Filter")}
      </SkillsAction>
      {snapshot.localPackageFilter ? (
        <SkillsAction
          variant="ghost"
          capability={capability}
          onClick={() => adapter.setLocalPackageFilter(null)}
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
        <SkillsAction
          size="xs"
          capability={snapshot.controls.retryTeams}
          onClick={adapter.retryTeams}
        >
          {gt("Retry teams")}
        </SkillsAction>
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
  return (
    <div className="space-y-1">
      <label className="flex min-w-0 items-center gap-2 text-sm wrap-anywhere">
        <Checkbox
          checked={team.selected}
          disabled={!team.select.enabled}
          aria-describedby={team.select.enabled ? undefined : reasonId}
          onCheckedChange={(selected) => adapter.setTeamScope(team.ref.scope, selected)}
        />
        {team.displayName}
      </label>
      <SkillsDisabledReason id={reasonId} capability={team.select} />
      <SkillsAction
        size="xs"
        opensDetail
        capability={team.tools}
        label={gt("Package tools for {source}", { source: team.displayName })}
        onClick={() => adapter.openConnectTools(team.ref.scope)}
      >
        {gt("Package tools")}
      </SkillsAction>
    </div>
  );
}
