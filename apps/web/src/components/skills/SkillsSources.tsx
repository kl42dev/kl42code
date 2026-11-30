import type { SkillsSourceView } from "@t3tools/client-runtime/state/skillsManager";
import { LibraryPackageId } from "@t3tools/contracts/library";
import * as Schema from "effect/Schema";
import { msg, useGT, useMessages } from "gt-react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { useSkillsReason } from "./SkillsFeedback";
import type { SkillsViewProps } from "./useSkillsManager";

const sourceStatus = {
  loading: msg("Loading…"),
  ready: msg("Ready", { $context: "Skills source status" }),
  partial: msg("Partial results"),
  truncated: msg("Limited results"),
  error: msg("Request failed"),
  denied: msg("Access denied"),
  unavailable: msg("Unavailable"),
} satisfies Record<SkillsSourceView["status"], string>;

const instanceStatus = {
  held: msg("Held"),
  stale: msg("Stale"),
  disabled: msg("Disabled"),
  unsupported: msg("Unsupported"),
  unavailable: msg("Unavailable"),
};

const isPackageId = Schema.is(LibraryPackageId);

export function SkillsSources({ adapter, snapshot }: SkillsViewProps) {
  const gt = useGT();
  const m = useMessages();
  const reason = useSkillsReason();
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
          const hasRelatedResults =
            snapshot.query.trim() !== "" ||
            (snapshot.tab === "library"
              ? source.id === "local"
              : snapshot.tab === "connect"
                ? source.id !== "inventory" && source.id !== "local"
                : source.id === "inventory");
          const pageAvailable = source.hasMore || progress?.reason === "indexing";
          return (
            <li key={source.id} className="min-w-0 space-y-1 rounded-lg border border-border p-2.5">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-sm">
                <span className="font-medium wrap-anywhere">{name}</span>
                <Badge size="sm" variant={source.status === "denied" ? "warning" : "secondary"}>
                  {m(sourceStatus[source.status])}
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
                    {instance.instanceId} · {m(instanceStatus[instance.status])}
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
              <div className="flex flex-wrap gap-1">
                {source.status === "error" ||
                source.status === "denied" ||
                source.stale ||
                progress?.reason === "admission-refused" ? (
                  <Button
                    size="xs"
                    variant="outline"
                    aria-label={gt("Retry {source}", { source: name })}
                    onClick={() => adapter.retry(source.id)}
                  >
                    {gt("Retry")}
                  </Button>
                ) : null}
                {hasRelatedResults && pageAvailable ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={
                      source.status === "loading" ||
                      source.status === "error" ||
                      source.status === "denied" ||
                      source.status === "unavailable"
                    }
                    aria-label={
                      progress?.reason === "indexing"
                        ? gt("Continue search")
                        : gt("Load more from {source}", { source: name })
                    }
                    onClick={() => adapter.loadMore(source.id)}
                  >
                    {progress?.reason === "indexing" ? gt("Continue search") : gt("Load more")}
                  </Button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      {snapshot.sourceProgress.local?.reason === "index-too-large" ||
      snapshot.localPackageFilter ? (
        <form
          key={snapshot.localPackageFilter}
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const id = new FormData(event.currentTarget).get("packageId")?.toString().trim();
            if (isPackageId(id)) {
              adapter.setLocalPackageFilter(id);
            } else {
              const input = event.currentTarget.querySelector("input");
              input?.setCustomValidity(gt("Enter a valid package ID."));
              input?.reportValidity();
            }
          }}
        >
          <div className="min-w-0 flex-1 basis-48">
            <Input
              name="packageId"
              size="sm"
              required
              aria-label={gt("Exact package ID")}
              placeholder={gt("Exact package ID")}
              defaultValue={snapshot.localPackageFilter ?? ""}
              onChange={(event) => event.currentTarget.setCustomValidity("")}
            />
          </div>
          <Button type="submit" size="sm" variant="outline">
            {gt("Filter")}
          </Button>
          {snapshot.localPackageFilter ? (
            <Button size="sm" variant="ghost" onClick={() => adapter.setLocalPackageFilter(null)}>
              {gt("Clear filter")}
            </Button>
          ) : null}
        </form>
      ) : null}
      {snapshot.tab === "connect" || snapshot.query ? (
        <ConnectTeamFilter adapter={adapter} snapshot={snapshot} />
      ) : null}
    </section>
  );
}

function ConnectTeamFilter({ adapter, snapshot }: SkillsViewProps) {
  const gt = useGT();
  const teams = snapshot.teams.filter((team) => team.ref.scope !== "private");
  if (teams.length === 0 && snapshot.teamsStatus !== "error") return null;
  return (
    <fieldset className="min-w-0 space-y-1">
      <legend className="text-sm font-medium">{gt("Search teams")}</legend>
      <p className="text-xs text-muted-foreground">
        {gt(
          "Search includes Personal and up to four selected teams. Selecting another replaces the oldest choice.",
        )}
      </p>
      <div className="flex flex-wrap items-center gap-3">
        {teams.map((team) => {
          const scope = team.ref.scope;
          const checked = snapshot.teamScopes.includes(scope);
          return (
            <label key={scope} className="flex min-w-0 items-center gap-2 text-sm wrap-anywhere">
              <Checkbox
                checked={checked}
                onCheckedChange={(next) =>
                  adapter.setTeamScopes(
                    next
                      ? [...snapshot.teamScopes, scope]
                      : snapshot.teamScopes.filter((entry) => entry !== scope),
                  )
                }
              />
              {team.displayName}
            </label>
          );
        })}
        {snapshot.teamsStatus === "error" ? (
          <Button size="xs" variant="outline" onClick={adapter.retryTeams}>
            {gt("Retry teams")}
          </Button>
        ) : null}
      </div>
    </fieldset>
  );
}
