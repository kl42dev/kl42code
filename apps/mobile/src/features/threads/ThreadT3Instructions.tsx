import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId, ThreadInstructionSection } from "@t3tools/contracts";
import {
  createThreadInstructionsAtomFamily,
  describeThreadInstruction,
  describeThreadInstructionsError,
  describeThreadInstructionsSource,
  formatThreadInstructionSize,
  keyedThreadInstructions,
  summarizeThreadInstructions,
  type ThreadInstructionsState,
} from "@t3tools/client-runtime/thread-instructions";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { serverEnvironment } from "../../state/server";

const threadInstructions = createThreadInstructionsAtomFamily(
  serverEnvironment.readThreadInstructions,
);

export function useThreadInstructions(target: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | undefined;
  readonly active: boolean;
  readonly capability: boolean;
}) {
  const atom = threadInstructions(target);
  return {
    state: useAtomValue(atom),
    refresh: useAtomRefresh(atom),
  };
}

export function ThreadT3Instructions(props: {
  readonly state: ThreadInstructionsState;
  readonly onSelect: (section: ThreadInstructionSection) => void;
  readonly onRefresh: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const { state } = props;
  if (state.kind === "hidden") return null;
  const total = state.kind === "ready" ? summarizeThreadInstructions(state.sections) : null;
  const busy = state.kind === "loading" || (state.kind === "ready" && state.refreshing);
  const statusText =
    state.kind === "loading"
      ? gt("Reading T3 instructions…")
      : state.kind === "error"
        ? describeThreadInstructionsError(state.reason, resolve)
        : describeThreadInstructionsSource(state.source, resolve);

  return (
    <View className="rounded-xl border border-border bg-card-alt">
      <View className="gap-1 px-3.5 py-2.5">
        <View className="flex-row flex-wrap items-center justify-between gap-x-2">
          <Text accessibilityRole="header" className="text-sm font-semibold text-foreground">
            {gt("T3")}
          </Text>
          <View className="flex-row items-center gap-1">
            {total ? (
              <Text className="text-xs text-foreground-muted">
                {gt("{count, plural, one {{count} section} other {{count} sections}} · {size}", {
                  count: total.count,
                  size: formatThreadInstructionSize(total.utf8Bytes, locale, resolve),
                })}
              </Text>
            ) : null}
            <Button
              size="compact"
              tone="text"
              disabled={busy}
              label={state.kind === "error" ? gt("Retry") : gt("Refresh")}
              onPress={props.onRefresh}
            />
          </View>
        </View>
        {statusText ? (
          <Text accessibilityLiveRegion="polite" className="text-xs text-foreground-muted">
            {statusText}
          </Text>
        ) : null}
        {total?.count === 0 ? (
          <Text className="text-xs text-foreground-muted">
            {gt("No T3 instructions for this thread.")}
          </Text>
        ) : null}
      </View>
      {state.kind === "ready"
        ? keyedThreadInstructions(state.sections).map(({ key, section }) => {
            const { name, primaryReason, size } = describeThreadInstruction(
              section,
              resolve,
              locale,
            );
            return (
              <Pressable
                key={key}
                accessibilityRole="button"
                className="min-h-11 flex-row items-center gap-2 border-t border-border px-3.5 py-2.5 active:opacity-70"
                onPress={() => props.onSelect(section)}
              >
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text className="text-sm font-medium text-foreground">{name}</Text>
                  {primaryReason ? (
                    <Text className="text-xs text-foreground-muted">{primaryReason}</Text>
                  ) : null}
                </View>
                <Text className="shrink-0 text-xs text-foreground-muted">{size}</Text>
              </Pressable>
            );
          })
        : null}
    </View>
  );
}

export function ThreadT3InstructionDetail(props: {
  readonly section: ThreadInstructionSection;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const { name, size, channel, reasons } = describeThreadInstruction(
    props.section,
    resolve,
    locale,
  );

  return (
    <View className="gap-3.5">
      <View className="self-start">
        <Button size="compact" tone="text" label={gt("Back to list")} onPress={props.onBack} />
      </View>
      <View className="gap-0.5">
        <Text accessibilityRole="header" className="text-sm font-semibold text-foreground">
          {name}
        </Text>
        <Text className="text-xs text-foreground-muted">{gt("Read-only · {size}", { size })}</Text>
      </View>
      <View className="gap-1">
        <Text className="text-xs font-medium text-foreground">{gt("Delivery")}</Text>
        <Text className="text-xs text-foreground-muted">{channel}</Text>
      </View>
      {reasons.length > 0 ? (
        <View className="gap-1">
          <Text className="text-xs font-medium text-foreground">{gt("Why it’s included")}</Text>
          <Text className="text-xs text-foreground-muted">{reasons.join(" · ")}</Text>
        </View>
      ) : null}
      <View className="rounded-xl border border-border bg-card p-3.5">
        <Text selectable className="font-mono text-xs text-foreground">
          {props.section.text}
        </Text>
      </View>
    </View>
  );
}
