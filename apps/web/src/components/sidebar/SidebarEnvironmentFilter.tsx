import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, LayersIcon, XIcon } from "lucide-react";
import type { RefObject } from "react";

import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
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
import type { SidebarEnvironmentChoice } from "./environmentScope";

const ALL_ENVIRONMENTS_VALUE = "all";

/** The machine choice above the projects in the sidebar's filter popup, which stays open. */
export function SidebarEnvironmentFilter(props: {
  readonly choices: ReadonlyArray<SidebarEnvironmentChoice>;
  readonly selected: SidebarEnvironmentChoice | null;
  readonly machineByEnvironmentId: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly onSelect: (environmentId: EnvironmentId | null) => void;
  /** Takes focus back after a choice, so the arrow keys reach the projects. */
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
}) {
  const { choices, selected, machineByEnvironmentId, onSelect, searchInputRef } = props;
  const gt = useGT();
  const machineIcon = (environmentId: EnvironmentId) => (
    <EnvironmentMachineIcon
      aria-hidden
      kind={machineByEnvironmentId.get(environmentId) ?? "server"}
      className="size-4 shrink-0"
    />
  );
  const label = selected?.label ?? gt("All environments");
  return (
    <div className="flex shrink-0 items-center px-1.5 pt-1.5">
      <Menu>
        <MenuTrigger
          aria-label={gt("Environment: {environment}", { environment: label })}
          render={<Button size="sm" variant="ghost-muted" className="min-w-0 max-w-full" />}
        >
          {selected ? (
            machineIcon(selected.environmentId)
          ) : (
            <LayersIcon aria-hidden className="size-4 shrink-0" />
          )}
          <span className="min-w-0 truncate">{label}</span>
          <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 opacity-70" />
        </MenuTrigger>
        <MenuPopup align="start" finalFocus={searchInputRef}>
          <MenuRadioGroup
            value={selected?.environmentId ?? ALL_ENVIRONMENTS_VALUE}
            onValueChange={(value: string) =>
              onSelect(
                choices.find((choice) => choice.environmentId === value)?.environmentId ?? null,
              )
            }
          >
            <MenuRadioItem value={ALL_ENVIRONMENTS_VALUE} closeOnClick>
              <span className="flex min-w-0 items-center gap-2">
                <LayersIcon aria-hidden className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">
                  <T>All environments</T>
                </span>
                <MenuRadioItemIndicator />
              </span>
            </MenuRadioItem>
            <MenuSeparator />
            {choices.map((choice) => (
              <MenuRadioItem key={choice.environmentId} value={choice.environmentId} closeOnClick>
                <span className="flex min-w-0 items-center gap-2">
                  {machineIcon(choice.environmentId)}
                  <span className="min-w-0 flex-1 truncate">{choice.label}</span>
                  <MenuRadioItemIndicator />
                </span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
      {selected ? (
        <span className="ml-auto flex shrink-0">
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt("Show all environments")}
            onClick={() => {
              onSelect(null);
              searchInputRef.current?.focus();
            }}
          >
            <XIcon aria-hidden className="size-3.5" />
          </Button>
        </span>
      ) : null}
    </div>
  );
}

/** Marks the filter button while an environment is chosen, over a project's icon as well. */
export function SidebarEnvironmentFilterMark() {
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute right-0.5 bottom-0.5 size-2 rounded-full bg-primary ring-2 ring-sidebar"
    />
  );
}

/** Names the filters that emptied the list, so hidden threads do not read as lost. */
export function SidebarEnvironmentEmptyState(props: {
  readonly environmentLabel: string;
  readonly projectNames: ReadonlyArray<string>;
  readonly hasSettledThreads: boolean;
  readonly onShowAllEnvironments: () => void;
  readonly onShowAllProjects: () => void;
}) {
  const gt = useGT();
  const environment = props.environmentLabel;
  const projects = props.projectNames.join(", ");
  const showAllClassName =
    "inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground";
  return (
    <>
      <span>
        {projects.length > 0
          ? props.hasSettledThreads
            ? gt("No active threads in {projects} on {environment}", { projects, environment })
            : gt("No threads in {projects} on {environment}", { projects, environment })
          : props.hasSettledThreads
            ? gt("No active threads on {environment}", { environment })
            : gt("No threads on {environment}", { environment })}
      </span>
      <button type="button" onClick={props.onShowAllEnvironments} className={showAllClassName}>
        <T>Show all environments</T>
      </button>
      {projects.length > 0 ? (
        <button type="button" onClick={props.onShowAllProjects} className={showAllClassName}>
          <T>Show all projects</T>
        </button>
      ) : null}
    </>
  );
}
