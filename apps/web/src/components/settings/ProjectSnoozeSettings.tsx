import { effectiveProjectSnoozed } from "@t3tools/client-runtime/state/project-grouping";
import { isIndefiniteSnooze } from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useNowAfter } from "../../hooks/useDeadline";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useProjectSnooze } from "../../hooks/useProjectGroupUpdate";
import { useClientSettings } from "../../hooks/useSettings";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { requestCustomSnooze } from "../CustomSnoozeDialog";
import { pickSnoozePreset, resolveSnoozePresets, snoozeWakeLabel } from "../Sidebar.snooze";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuItemDetail, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SettingsRow } from "./settingsLayout";

/** Snoozing hides the whole project, so it covers every machine even when one is picked. */
export function ProjectSnoozeSettings({
  environmentId,
  members,
}: {
  /** The machine whose snooze presets the menu offers. */
  readonly environmentId: EnvironmentId;
  readonly members: ReadonlyArray<SidebarProjectGroupMember>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { canSnoozeProjectGroup, readProjectGroupSnoozedUntil, setProjectGroupSnoozedUntil } =
    useProjectSnooze();
  const [isSaving, setIsSaving] = useState(false);
  const [presets, setPresets] = useState<ReturnType<typeof resolveSnoozePresets>>([]);
  const snoozedUntil = readProjectGroupSnoozedUntil(members);
  const now = new Date(useNowAfter(Date.parse(snoozedUntil ?? "") || null)).toISOString();
  const nowMinute = useNowMinute();
  if (!canSnoozeProjectGroup(members)) return null;

  const snoozed = effectiveProjectSnoozed({ snoozedUntil }, { now });
  const save = async (next: string | null) => {
    setIsSaving(true);
    await setProjectGroupSnoozedUntil(members, next);
    setIsSaving(false);
  };
  return (
    <SettingsRow
      title={gt("Snooze", { $context: "noun, a project setting" })}
      description={
        snoozedUntil === null || !snoozed
          ? gt("Hides the project's threads until it wakes. One that needs you still shows.")
          : isIndefiniteSnooze(snoozedUntil)
            ? gt("Snoozed until you wake it.")
            : gt("Snoozed, {remaining} left", {
                remaining: snoozeWakeLabel(snoozedUntil, { now: `${nowMinute}:00.000Z` }, messages),
              })
      }
      control={
        snoozed ? (
          <Button size="sm" variant="outline" disabled={isSaving} onClick={() => void save(null)}>
            {gt("Wake project")}
          </Button>
        ) : (
          <Menu
            onOpenChange={(open) => {
              if (open) {
                setPresets(
                  resolveSnoozePresets(new Date(), timestampFormat, environmentId, messages),
                );
              }
            }}
          >
            <MenuTrigger
              render={
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={gt("Snooze project")}
                  disabled={isSaving}
                />
              }
            >
              <T context="verb">Snooze</T>
            </MenuTrigger>
            <MenuPopup align="end">
              {presets.map((preset) => (
                <MenuItem
                  key={preset.id}
                  onClick={() => {
                    const picked = pickSnoozePreset(
                      presets,
                      preset.id,
                      timestampFormat,
                      environmentId,
                      messages,
                      gt("Could not snooze project"),
                    );
                    if (picked) void save(picked.snoozedUntil);
                  }}
                >
                  {preset.label}
                  <MenuItemDetail>{preset.whenLabel}</MenuItemDetail>
                </MenuItem>
              ))}
              <MenuSeparator />
              <MenuItem
                onClick={async () => {
                  const choice = await requestCustomSnooze("project");
                  if (choice) await save(choice.snoozedUntil);
                }}
              >
                <T>Custom…</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        )
      }
    />
  );
}
