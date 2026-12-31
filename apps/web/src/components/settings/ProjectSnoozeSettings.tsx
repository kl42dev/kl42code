import { isIndefiniteSnooze } from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useNowAfterEach } from "../../hooks/useDeadline";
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
  const { readProjectGroupSnooze, snoozeProjects, wakeProjects } = useProjectSnooze();
  const [isSaving, setIsSaving] = useState(false);
  const [presets, setPresets] = useState<ReturnType<typeof resolveSnoozePresets>>([]);
  const minute = `${useNowMinute()}:00.000Z`;
  // Checkouts can wake at different times, and one can reconnect after its snooze ran out.
  const nowMs = useNowAfterEach(Date.parse(minute), (afterMs) => {
    const { snoozedUntil } = readProjectGroupSnooze(members, new Date(afterMs).toISOString());
    return snoozedUntil === null ? null : Date.parse(snoozedUntil);
  });
  const now = new Date(nowMs).toISOString();
  const { snoozable, wakeable, canSnooze, snoozed, partialTotal, snoozedUntil } =
    readProjectGroupSnooze(members, now);
  const offersSnooze = canSnooze && partialTotal !== null;
  if (!offersSnooze && wakeable.length === 0) return null;

  const save = async (write: () => Promise<unknown>) => {
    setIsSaving(true);
    await write();
    setIsSaving(false);
  };
  const snooze = (until: string) => save(() => snoozeProjects(snoozable, until));
  return (
    <SettingsRow
      title={gt("Snooze", { $context: "noun, a project setting" })}
      description={
        snoozedUntil === null
          ? gt("Hides the project's threads until it wakes. One that needs you still shows.")
          : partialTotal !== null
            ? gt("Snoozed on {count} of {total} checkouts.", {
                count: snoozed.length,
                total: partialTotal,
              })
            : isIndefiniteSnooze(snoozedUntil)
              ? gt("Snoozed until you wake it.")
              : gt("Snoozed, {remaining} left", {
                  remaining: snoozeWakeLabel(snoozedUntil, { now: minute }, messages),
                })
      }
      control={
        <div className="flex flex-wrap items-center justify-end gap-2">
          {wakeable.length === 0 ? null : (
            <Button
              size="sm"
              variant="outline"
              disabled={isSaving}
              onClick={() => void save(() => wakeProjects(wakeable))}
            >
              {gt("Wake project")}
            </Button>
          )}
          {offersSnooze ? (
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
                      if (picked) void snooze(picked.snoozedUntil);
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
                    if (choice) await snooze(choice.snoozedUntil);
                  }}
                >
                  <T>Custom…</T>
                </MenuItem>
              </MenuPopup>
            </Menu>
          ) : null}
        </div>
      }
    />
  );
}
