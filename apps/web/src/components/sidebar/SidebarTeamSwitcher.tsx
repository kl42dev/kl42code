import type { ScopeTeam } from "@t3tools/client-runtime/state/team-scope";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, UserIcon, UsersIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";

const PERSONAL_VALUE = "";

/** Chooses whose environments the whole sidebar covers: the user's own, or those of one team. */
export function SidebarTeamSwitcher(props: {
  readonly teams: ReadonlyArray<ScopeTeam>;
  readonly team: ScopeTeam | null;
  readonly onSelect: (teamId: string | null) => void;
  readonly onBackdrop: boolean;
}) {
  const { teams, team, onSelect, onBackdrop } = props;
  const gt = useGT();
  const label = team?.label ?? gt("Personal", { $context: "the user's own scope, not a team" });
  const Icon = team ? UsersIcon : UserIcon;
  return (
    <div className="ml-0.5 flex min-w-0 [-webkit-app-region:no-drag]">
      <Menu>
        <MenuTrigger
          aria-label={gt("Team: {team}", { team: label })}
          render={
            <Button
              size="xs"
              variant={onBackdrop ? "media-navigation" : "ghost"}
              className={cn("min-w-0 max-w-full", onBackdrop && "relative top-auto translate-y-0")}
            />
          }
        >
          <Icon aria-hidden className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">{label}</span>
          <ChevronDownIcon aria-hidden className="size-3 shrink-0 opacity-70" />
        </MenuTrigger>
        <MenuPopup align="start">
          <MenuRadioGroup
            value={team?.id ?? PERSONAL_VALUE}
            onValueChange={(value: string) => onSelect(value === PERSONAL_VALUE ? null : value)}
          >
            <MenuRadioItem value={PERSONAL_VALUE} closeOnClick>
              <span className="flex min-w-0 items-center gap-2">
                <UserIcon aria-hidden className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">
                  {gt("Personal", { $context: "the user's own scope, not a team" })}
                </span>
                <MenuRadioItemIndicator />
              </span>
            </MenuRadioItem>
            <MenuSeparator />
            {teams.map(({ id, label: name }) => (
              <MenuRadioItem key={id} value={id} closeOnClick>
                <span className="flex min-w-0 items-center gap-2">
                  <UsersIcon aria-hidden className="size-4 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">{name}</span>
                  <MenuRadioItemIndicator />
                </span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    </div>
  );
}

/** Says why a team's list is empty before this device has any of its environments. */
export function SidebarTeamEmptyState({ team }: { readonly team: ScopeTeam }) {
  const gt = useGT();
  return (
    <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-muted-foreground/60">
      <span>
        {gt("The environments of {team} are not on this device yet.", { team: team.label })}
      </span>
      <Button size="xs" variant="outline" render={<Link to="/settings/connections" />}>
        <T>Add environments</T>
      </Button>
    </div>
  );
}
