import { useAtomValue } from "@effect/atom-react";
import {
  effectiveProjectSnoozed,
  projectGroupSnooze,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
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
import { useNowAfterEach, useNowMinuteMs } from "../../lib/clock";
import { projectSnoozeEnvironmentsAtom } from "../../state/use-wake-project";
import { CustomSnoozeSheet } from "../threads/CustomSnoozeSheet";
import { buildThreadRowSnoozePresetActions } from "../threads/thread-row-menu";

/**
 * What Settings offers for a project's connected checkouts. An offline machine must not keep the
 * rest awake, but a connected one that cannot snooze would, so then no snooze is offered. A wake
 * is, for each checkout this connection can wake. Null when neither is.
 */
export function useProjectGroupSnooze(connectedMembers: ReadonlyArray<EnvironmentProject>) {
  const environments = useAtomValue(projectSnoozeEnvironmentsAtom);
  const canChange = (member: EnvironmentProject) => environments.has(member.environmentId);
  const minuteMs = useNowMinuteMs();
  const minute = new Date(minuteMs);
  // Checkouts can wake at different times, and one can reconnect after its snooze ran out.
  const nowMs = useNowAfterEach(minuteMs, (afterMs) => {
    const { snoozedUntil } = projectGroupSnooze(connectedMembers, {
      now: new Date(afterMs).toISOString(),
    });
    return snoozedUntil === null ? null : Date.parse(snoozedUntil);
  });
  const now = new Date(nowMs).toISOString();
  const snooze = projectGroupSnooze(connectedMembers, { now });
  const wakeable = snooze.snoozed.filter(canChange);
  const offersSnooze =
    snooze.partialTotal !== null &&
    snooze.snoozable.length > 0 &&
    snooze.snoozable.every(canChange);
  return offersSnooze || wakeable.length > 0 ? { ...snooze, wakeable, offersSnooze, minute } : null;
}

export function ProjectSnoozeRow(props: {
  readonly snooze: NonNullable<ReturnType<typeof useProjectGroupSnooze>>;
  readonly presets: ReadonlyArray<SnoozePresetSetting>;
  readonly disabled: boolean;
  /** Null wakes the given checkouts. */
  readonly onChange: (
    members: ReadonlyArray<EnvironmentProject>,
    snoozedUntil: string | null,
  ) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { snoozable, snoozed, wakeable, offersSnooze, partialTotal, snoozedUntil, minute } =
    props.snooze;
  return (
    <>
      {wakeable.length > 0 && snoozedUntil !== null ? (
        <ListActionRow
          icon="alarm"
          label={gt("Wake project")}
          description={
            partialTotal !== null
              ? gt("Snoozed on {count} of {total} checkouts.", {
                  count: snoozed.length,
                  total: partialTotal,
                })
              : isIndefiniteSnooze(snoozedUntil)
                ? gt("Snoozed until you wake it.")
                : gt("Snoozed, {time} left", {
                    time: snoozeWakeLabel(snoozedUntil, { now: minute.toISOString() }, m),
                  })
          }
          disabled={props.disabled}
          onPress={() => {
            // The clock behind `wakeable` can lag; clearing a passed snooze would move its wake.
            const now = new Date().toISOString();
            props.onChange(
              wakeable.filter((member) => effectiveProjectSnoozed(member, { now })),
              null,
            );
          }}
        />
      ) : null}
      {offersSnooze ? (
        <SnoozeMenuRow
          presets={props.presets}
          minute={minute}
          disabled={props.disabled}
          onSnooze={(until) => props.onChange(snoozable, until)}
        />
      ) : null}
    </>
  );
}

function SnoozeMenuRow(props: {
  readonly presets: ReadonlyArray<SnoozePresetSetting>;
  readonly minute: Date;
  readonly disabled: boolean;
  readonly onSnooze: (snoozedUntil: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [customOpen, setCustomOpen] = useState(false);
  const presets = resolveSnoozePresets(props.minute, { presets: props.presets }, m);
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
            props.onSnooze(picked.snoozedUntil);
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
          onSnooze={props.onSnooze}
        />
      ) : null}
    </>
  );
}
