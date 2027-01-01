import type { ThreadRosterLink } from "@t3tools/client-runtime/state/thread-roster";
import { T, useGT, useMessages, Var } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import type { ThreadRosterEdit } from "../../state/threadRoster";
import { SUBAGENT_TONE_TEXT_CLASS, SubagentStatusDot } from "./SubagentStatusDot";
import { resolveLinkedThreadStatus, type SubagentThreadTarget } from "./threadAgentsPresentation";

function openHint(gt: ReturnType<typeof useGT>, target: SubagentThreadTarget | null) {
  return target?.linked === undefined
    ? gt("Opens this thread")
    : gt("Opens a read-only view of this thread on {label}", { label: target.linked.label });
}

/** One tappable line of the sheet: the note, the origin, or an action on the list. */
export function RosterLineRow(props: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly detail?: string | undefined;
  readonly accessibilityLabel?: string;
  readonly accessibilityHint?: string;
  readonly expanded?: boolean;
  readonly trailingIcon?: AppSymbolName;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityHint={props.accessibilityHint}
      accessibilityState={props.expanded === undefined ? undefined : { expanded: props.expanded }}
      onPress={props.onPress}
      className="min-h-[44px] flex-row items-center gap-3 border-b border-border py-2.5 active:opacity-70 android:min-h-[48px]"
    >
      <SymbolView name={props.icon} size={16} tintColorClassName="accent-icon-subtle" />
      <View className="min-w-0 flex-1 gap-0.5">
        <Text numberOfLines={2} className="text-sm text-foreground">
          {props.label}
        </Text>
        {props.detail === undefined ? null : (
          <Text numberOfLines={1} className="text-xs text-foreground-muted">
            {props.detail}
          </Text>
        )}
      </View>
      {props.trailingIcon === undefined ? null : (
        <SymbolView name={props.trailingIcon} size={12} tintColorClassName="accent-icon-subtle" />
      )}
    </Pressable>
  );
}

/** The thread whose agent launched this one. */
export function LaunchedFromRow(props: {
  readonly title: string;
  readonly environmentLabel: string | null;
  readonly target: SubagentThreadTarget;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  return (
    <RosterLineRow
      icon="arrow.turn.left.up"
      label={gt("Started by {title}", { title: props.title })}
      detail={
        props.environmentLabel === null
          ? undefined
          : gt("on {label}", { label: props.environmentLabel })
      }
      accessibilityHint={openHint(gt, props.target)}
      trailingIcon="chevron.right"
      onPress={props.onOpen}
    />
  );
}

/** A thread this one launched or was linked to, with its way out of the list and back in. */
export function LinkedThreadRow(props: {
  readonly link: ThreadRosterLink;
  readonly title: string;
  readonly environmentLabel: string | null;
  readonly target: SubagentThreadTarget;
  readonly hidden: boolean;
  readonly editable: boolean;
  readonly disabled: boolean;
  readonly onOpen: () => void;
  readonly onEdit: (change: ThreadRosterEdit, failureTitle: string) => void;
}) {
  const { link } = props;
  const gt = useGT();
  const status = resolveLinkedThreadStatus(link.status, useMessages());
  return (
    <View className="flex-row items-center border-b border-border">
      <Pressable
        accessibilityRole="link"
        accessibilityHint={openHint(gt, props.target)}
        onPress={props.onOpen}
        className="min-w-0 flex-1 flex-row gap-3 py-3.5 active:opacity-70"
      >
        <View className="h-5 justify-center">
          <SubagentStatusDot tone={status?.tone ?? "stopped"} placement="sheet" />
        </View>
        <View className="min-w-0 flex-1 gap-1">
          <View className="min-h-5 flex-row items-center gap-1.5">
            <Text
              numberOfLines={1}
              className="min-w-0 shrink font-t3-medium text-sm text-foreground"
            >
              {props.title}
            </Text>
            {status === null ? null : (
              <Text
                className={cn(
                  "shrink-0 text-xs font-t3-medium",
                  SUBAGENT_TONE_TEXT_CLASS[status.tone],
                )}
              >
                {status.label}
              </Text>
            )}
            {props.environmentLabel === null ? null : (
              <Text numberOfLines={1} className="shrink text-xs text-foreground-muted">
                <T>
                  on <Var>{props.environmentLabel}</Var>
                </T>
              </Text>
            )}
          </View>
          <Text numberOfLines={3} className="text-xs text-foreground-muted">
            {link.note ??
              (link.kind === "launched"
                ? gt("Started from this thread")
                : gt("Linked to this thread"))}
          </Text>
        </View>
      </Pressable>
      {props.editable ? (
        <LinkActions {...props}>
          <View className="size-11 items-center justify-center">
            <SymbolView
              name="ellipsis"
              size={18}
              tintColorClassName={props.disabled ? "accent-icon-subtle" : "accent-icon"}
            />
          </View>
        </LinkActions>
      ) : null}
    </View>
  );
}

function LinkActions(props: {
  readonly link: ThreadRosterLink;
  readonly title: string;
  readonly hidden: boolean;
  readonly disabled: boolean;
  readonly onEdit: (change: ThreadRosterEdit, failureTitle: string) => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const linkId = props.link.id;
  const attributes = { disabled: props.disabled };
  return (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={gt("Link actions for {title}", { title: props.title })}
      actions={[
        props.hidden
          ? { id: "unhide", title: gt("Unhide"), image: "eye", attributes }
          : { id: "hide", title: gt("Hide"), image: "eye.slash", attributes },
        { id: "unlink", title: gt("Unlink"), image: "xmark", attributes },
      ]}
      onPressAction={({ nativeEvent }) => {
        switch (nativeEvent.event) {
          case "hide":
            return props.onEdit(
              { type: "thread.link.hide", linkId },
              gt("Could not hide the linked thread"),
            );
          case "unhide":
            return props.onEdit(
              { type: "thread.link.unhide", linkId },
              gt("Could not show the linked thread"),
            );
          case "unlink":
            return props.onEdit(
              { type: "thread.link.remove", linkId },
              gt("Could not unlink the thread"),
            );
        }
      }}
    >
      {props.children}
    </Menu>
  );
}
