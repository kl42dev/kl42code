import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type NodeId,
  type OrchestrationV2GetNativeChildWorkResult,
  type OrchestrationV2NativeChildWork,
  type ThreadId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { ScrollView, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { useAccessibilityAnnouncement } from "../../components/ui/useAccessibilityAnnouncement";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

const stepLabel = (type: string) => {
  const words = type.toLowerCase().replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Mount only while open so hidden child transcripts do not load. */
export function NativeChildWorkSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly subagentId?: NodeId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const query = useEnvironmentQuery<OrchestrationV2GetNativeChildWorkResult, unknown>(
    orchestrationEnvironment.nativeChildWork({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        ...(props.subagentId === undefined ? {} : { subagentId: props.subagentId }),
      },
    }),
  );

  const children = query.data?.children;
  const canSteerAny = children?.some((child) => child.canSteer) === true;
  // getNativeChildWork carries no generation stamp, so exact Tasks Stop is never offered beside it.
  return (
    <Sheet title={gt("Subagent work")} onClose={props.onClose}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          gap: 16,
          paddingHorizontal: 20,
          paddingTop: 12,
          paddingBottom: Math.max(20, insets.bottom),
        }}
      >
        <Text className="font-sans text-xs text-foreground-secondary">
          <T>Inspect the provider’s recorded work.</T>
        </Text>
        {query.error !== null ? (
          <Text selectable className="font-sans text-sm text-danger-foreground">
            {query.error}
          </Text>
        ) : children === undefined ? (
          <Text className="font-sans text-sm text-foreground-secondary">
            <T>Loading…</T>
          </Text>
        ) : children.length === 0 ? (
          <Text className="font-sans text-sm text-foreground-secondary">
            <T>The provider has no record of which subagents this call started.</T>
          </Text>
        ) : (
          children.map((child) => <NativeChild key={child.conversationId} child={child} />)
        )}
        {props.subagentId !== undefined && canSteerAny ? (
          <NativeChildSteering
            key={`steer:${props.threadId}:${props.subagentId}`}
            environmentId={props.environmentId}
            threadId={props.threadId}
            subagentId={props.subagentId}
            onSent={query.refresh}
          />
        ) : null}
        {props.subagentId !== undefined && canSteerAny ? (
          <NativeChildStopControl
            key={`stop:${props.threadId}:${props.subagentId}`}
            environmentId={props.environmentId}
            threadId={props.threadId}
            subagentId={props.subagentId}
            onRefreshTranscript={query.refresh}
          />
        ) : null}
        <View className="flex-row justify-end">
          <Button
            label={gt("Refresh")}
            tone="secondary"
            disabled={query.isPending}
            onPress={query.refresh}
          />
        </View>
      </ScrollView>
    </Sheet>
  );
}

function NativeChild(props: { readonly child: OrchestrationV2NativeChildWork }) {
  const gt = useGT();
  const { child } = props;
  return (
    <View className="gap-2">
      <Text className="font-t3-bold text-sm text-foreground">{child.role || gt("Subagent")}</Text>
      <Text selectable className="font-sans text-sm text-foreground-secondary">
        {child.prompt}
      </Text>
      {child.truncated ? (
        <Text className="font-sans text-xs text-foreground-secondary">
          <T>Earlier steps are not shown.</T>
        </Text>
      ) : null}
      {child.steps === null ? (
        <Text className="font-sans text-xs text-foreground-secondary">
          <T>No transcript yet.</T>
        </Text>
      ) : (
        <View className="gap-2 border-l border-border ps-3">
          {child.steps.map((step) => (
            <View key={step.index} className="gap-1">
              <Text className="font-t3-bold text-xs text-foreground-secondary">
                {stepLabel(step.type)}
                {step.status !== null && step.status !== "DONE"
                  ? ` · ${stepLabel(step.status)}`
                  : ""}
              </Text>
              {step.toolCalls.length === 0 ? null : (
                <Text selectable className="font-mono text-xs text-foreground">
                  {step.toolCalls.map((call) => `${call.name} ${call.input}`).join("\n")}
                </Text>
              )}
              {step.text === null ? null : (
                <Text selectable className="font-mono text-xs text-foreground">
                  {step.text}
                </Text>
              )}
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

function NativeChildSteering(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly subagentId: NodeId;
  readonly onSent: () => void;
}) {
  const gt = useGT();
  const allowed = useAtomValue(
    orchestrationEnvironment.steerNativeChild.permissionAtom(props.environmentId),
  );
  const steer = useAtomCommand(orchestrationEnvironment.steerNativeChild);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);

  const send = async () => {
    if (!allowed || sending || !message.trim()) return;
    setSending(true);
    setError(null);
    const result = await steer({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, subagentId: props.subagentId, message: message.trim() },
    });
    setSending(false);
    if (result._tag === "Success") {
      setMessage("");
      props.onSent();
    } else if (result._tag === "Failure") {
      setError(gt("Could not send the message."));
    }
  };

  return (
    <View className="gap-2">
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <TextInput
        accessibilityLabel={gt("Message subagent")}
        placeholder={gt("Message this subagent…")}
        value={message}
        maxLength={16384}
        multiline
        editable={allowed && !sending}
        onChangeText={setMessage}
        className="rounded-lg border border-border p-3 font-sans text-sm text-foreground"
      />
      <Button
        label={sending ? gt("Working…") : gt("Send message")}
        tone="secondary"
        disabled={!allowed || sending || !message.trim()}
        onPress={() => void send()}
      />
    </View>
  );
}

function NativeChildStopControl(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly subagentId: NodeId;
  readonly onRefreshTranscript: () => void;
}) {
  const gt = useGT();
  // Checks orchestration operate scope independently of steerNativeChild.
  const canInterruptLegacy = useEnvironmentScope(
    props.environmentId,
    AuthOrchestrationOperateScope,
  );
  const interrupt = useAtomCommand(threadEnvironment.interruptTurn);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useAccessibilityAnnouncement(error);

  if (!canInterruptLegacy && error === null) {
    return null;
  }

  const stop = async () => {
    if (!canInterruptLegacy || stopping) return;
    setStopping(true);
    setError(null);
    const result = await interrupt({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, subagentId: props.subagentId },
    });
    setStopping(false);
    if (result._tag === "Failure") {
      setError(gt("Could not stop the subagent."));
    } else {
      props.onRefreshTranscript();
    }
  };

  return (
    <View className="gap-2">
      {error !== null ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="text-sm text-danger-foreground"
        >
          {error}
        </Text>
      ) : null}
      {canInterruptLegacy ? (
        <Button
          label={stopping ? gt("Stopping…") : gt("Stop subagent")}
          tone="danger"
          disabled={stopping}
          onPress={() => void stop()}
        />
      ) : null}
    </View>
  );
}
