import type {
  SkillsDetail,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import {
  describeThreadInstruction,
  describeThreadInstructionsSource,
  formatThreadInstructionSize,
  keyedThreadInstructions,
  summarizeThreadInstructions,
} from "@t3tools/client-runtime/thread-instructions";
import type { ThreadInstructionSection } from "@t3tools/contracts";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ThreadT3InstructionDetail } from "../threads/ThreadT3Instructions";
import type { SkillsDetailLeaveGuard } from "./skillsDetailTypes";
import { formatSkillsError } from "./skillsLabels";

export function SkillsInstructionsDetail(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail: Extract<SkillsDetail, { readonly kind: "instructions" }>;
  readonly onLeaveGuardChange: (guard: SkillsDetailLeaveGuard | null) => void;
}) {
  const { adapter, snapshot, detail, onLeaveGuardChange } = props;
  const { value } = detail;
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const [selected, setSelected] = useState<ThreadInstructionSection | null>(null);
  const [error, setError] = useState<string | null>(null);

  const openSection = (section: ThreadInstructionSection) => {
    setSelected(section);
    onLeaveGuardChange({
      kind: "step-back",
      onStepBack: () => {
        setSelected(null);
        onLeaveGuardChange(null);
      },
    });
  };

  const backToSections = () => {
    setSelected(null);
    onLeaveGuardChange(null);
  };

  const handleRefresh = async () => {
    setError(null);
    const res = await adapter.openInstructions();
    if (!res.ok) setError(formatSkillsError(res.error, gt));
  };

  if (selected) {
    return <ThreadT3InstructionDetail section={selected} onBack={backToSections} />;
  }

  const total = summarizeThreadInstructions(value.sections);
  const sourceText = describeThreadInstructionsSource(value.source, resolve);
  return (
    <View className="gap-3">
      <View className="flex-row flex-wrap items-start justify-between gap-2">
        <View className="min-w-0 flex-1 gap-1">
          <Text className="text-xs font-t3-medium text-foreground">
            {value.driver} ·{" "}
            {gt("{count, plural, one {{count} section} other {{count} sections}} · {size}", {
              count: total.count,
              size: formatThreadInstructionSize(total.utf8Bytes, locale, resolve),
            })}
          </Text>
          {sourceText ? <Text className="text-xs text-foreground-muted">{sourceText}</Text> : null}
        </View>
        <Button
          size="compact"
          tone="secondary"
          disabled={snapshot.busy}
          label={gt("Refresh")}
          onPress={() => void handleRefresh()}
        />
      </View>
      {error ? (
        <View className="gap-2 rounded-xl border border-border bg-card p-3">
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {error}
          </Text>
          <Button
            size="compact"
            tone="secondary"
            disabled={snapshot.busy}
            label={gt("Retry")}
            onPress={() => void handleRefresh()}
          />
        </View>
      ) : null}
      {value.sections.length === 0 ? (
        <Text className="text-sm text-foreground-muted">
          {gt("No T3 instructions for this thread.")}
        </Text>
      ) : (
        keyedThreadInstructions(value.sections).map(({ key, section }) => {
          const { name, primaryReason, size } = describeThreadInstruction(section, resolve, locale);
          return (
            <Pressable
              key={key}
              accessibilityRole="button"
              onPress={() => openSection(section)}
              className="min-h-11 flex-row items-center justify-between gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5 active:opacity-70"
            >
              <View className="min-w-0 flex-1 gap-0.5">
                <Text className="text-sm font-t3-medium text-foreground">{name}</Text>
                {primaryReason ? (
                  <Text className="text-xs text-foreground-muted">{primaryReason}</Text>
                ) : null}
              </View>
              <Text className="shrink-0 text-xs text-foreground-muted">{size}</Text>
            </Pressable>
          );
        })
      )}
    </View>
  );
}
