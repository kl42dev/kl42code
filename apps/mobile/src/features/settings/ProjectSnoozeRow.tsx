import { effectiveProjectSnoozed } from "@t3tools/client-runtime/state/project-grouping";
import {
  isIndefiniteSnooze,
  pickSnoozePreset,
  resolveSnoozePresets,
  snoozeWakeLabel,
} from "@t3tools/client-runtime/state/thread-settled";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Menu } from "../../components/ui/Menu";
import { useNowAfter, useNowMinuteMs } from "../../lib/clock";
import { CustomSnoozeSheet } from "../threads/CustomSnoozeSheet";
import { buildThreadRowSnoozePresetActions } from "../threads/thread-row-menu";

export function ProjectSnoozeRow(props: {
  readonly snoozedUntil: string | null;
  readonly presets: ReadonlyArray<SnoozePresetSetting>;
  readonly disabled: boolean;
  /** Null wakes the project. */
  readonly onChange: (snoozedUntil: string | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [customOpen, setCustomOpen] = useState(false);
  const { snoozedUntil } = props;
  const now = new Date(useNowAfter(Date.parse(snoozedUntil ?? "") || null)).toISOString();
  const minute = new Date(useNowMinuteMs());
  if (snoozedUntil !== null && effectiveProjectSnoozed({ snoozedUntil }, { now })) {
    return (
      <ListActionRow
        icon="alarm"
        label={gt("Wake project")}
        description={
          isIndefiniteSnooze(snoozedUntil)
            ? gt("Snoozed until you wake it.")
            : gt("Snoozed, {time} left", {
                time: snoozeWakeLabel(snoozedUntil, { now: minute.toISOString() }, m),
              })
        }
        disabled={props.disabled}
        onPress={() => props.onChange(null)}
      />
    );
  }
  const presets = resolveSnoozePresets(minute, { presets: props.presets }, m);
  const label = gt("Snooze project");
  return (
    <>
      <Menu
        accessible
        accessibilityRole="button"
        accessibilityLabel={label}
        title={label}
        actions={buildThreadRowSnoozePresetActions(presets, m)}
        onPressAction={({ nativeEvent }) => {
          if (props.disabled) return;
          if (nativeEvent.event === "snooze:custom") {
            setCustomOpen(true);
            return;
          }
          const picked = pickSnoozePreset({
            shown: presets,
            id: nativeEvent.event.slice("snooze:".length),
            now: new Date(),
            presets: props.presets,
          });
          if (picked) {
            props.onChange(picked.snoozedUntil);
            return;
          }
          Dialog.alert(
            gt("Could not snooze project"),
            gt("That snooze time has passed. Choose another time."),
          );
        }}
      >
        <Pressable className="active:opacity-70" disabled={props.disabled}>
          <ListRowLayout
            icon="alarm"
            label={label}
            description={gt(
              "Hides the project's threads until it wakes. One that needs you still shows.",
            )}
            disabled={props.disabled}
            accessory={
              <SymbolView name="chevron.down" size={14} tintColorClassName="accent-chevron" />
            }
          />
        </Pressable>
      </Menu>
      {customOpen ? (
        <CustomSnoozeSheet
          subject="project"
          onClose={() => setCustomOpen(false)}
          onSnooze={props.onChange}
        />
      ) : null}
    </>
  );
}
