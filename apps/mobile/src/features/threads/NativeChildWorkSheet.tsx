import * as Dialog from "../../components/ui/Dialog";
import { threadEnvironment } from "../../state/threads";
import { useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { useAtomCommand } from "../../state/use-atom-command";
import type {
  EnvironmentId,
  NodeId,
  OrchestrationV2GetNativeChildWorkResult,
  OrchestrationV2NativeChildWork,
  ThreadId,
} from "@t3tools/contracts";
import { ScrollView, View, TextInput } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";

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
  return (
    <Sheet title="Subagent work" onClose={props.onClose}>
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
          Inspect the provider’s recorded work.
        </Text>
        {query.error !== null ? (
          <Text selectable className="font-sans text-sm text-danger-foreground">
            {query.error}
          </Text>
        ) : children === undefined ? (
          <Text className="font-sans text-sm text-foreground-secondary">Loading…</Text>
        ) : children.length === 0 ? (
          <Text className="font-sans text-sm text-foreground-secondary">
            The provider has no record of which subagents this call started.
          </Text>
        ) : (
          children.map((child) => <NativeChild key={child.conversationId} child={child} />)
        )}
        {props.subagentId !== undefined && children?.some((child) => child.canSteer) ? (
          <NativeChildSteering
            key={`${props.threadId}:${props.subagentId}`}
            environmentId={props.environmentId}
            threadId={props.threadId}
            subagentId={props.subagentId}
            onSent={query.refresh}
          />
        ) : null}
        <View className="flex-row justify-end">
          <Button
            label="Refresh"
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
  const { child } = props;
  return (
    <View className="gap-2">
      <Text className="font-t3-bold text-sm text-foreground">{child.role || "Subagent"}</Text>
      <Text selectable className="font-sans text-sm text-foreground-secondary">
        {child.prompt}
      </Text>
      {child.truncated ? (
        <Text className="font-sans text-xs text-foreground-secondary">
          Earlier steps are not shown.
        </Text>
      ) : null}
      {child.steps === null ? (
        <Text className="font-sans text-xs text-foreground-secondary">No transcript yet.</Text>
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
  environmentId: EnvironmentId;
  threadId: ThreadId;
  subagentId: NodeId;
  onSent: () => void;
}) {
  const allowed = useAtomValue(
    orchestrationEnvironment.steerNativeChild.permissionAtom(props.environmentId),
  );
  const steer = useAtomCommand(orchestrationEnvironment.steerNativeChild);
  const interrupt = useAtomCommand(threadEnvironment.interruptTurn);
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
    }).finally(() => setSending(false));
    if (result._tag === "Success") {
      setMessage("");
      props.onSent();
    } else if (result._tag === "Failure") setError("Could not send the message.");
  };
  const stop = async () => {
    if (!allowed || sending) return;
    setSending(true);
    setError(null);
    const result = await interrupt({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, subagentId: props.subagentId },
    }).finally(() => setSending(false));
    if (result._tag === "Failure") setError("Could not stop the subagent.");
    else props.onSent();
  };
  return (
    <View className="gap-2">
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <TextInput
        accessibilityLabel="Message subagent"
        placeholder="Message this subagent…"
        value={message}
        maxLength={16384}
        multiline
        editable={allowed && !sending}
        onChangeText={setMessage}
        className="rounded-lg border border-border p-3 font-sans text-sm text-foreground"
      />
      <Button
        label={sending ? "Working…" : "Send message"}
        tone="secondary"
        disabled={!allowed || sending || !message.trim()}
        onPress={() => void send()}
      />
      <Button
        label="Stop subagent"
        tone="danger"
        disabled={!allowed || sending}
        onPress={() =>
          Dialog.confirm({
            title: "Stop subagent?",
            message: "Stop this subagent?",
            confirmText: "Stop",
            destructive: true,
            onConfirm: () => void stop(),
          })
        }
      />
    </View>
  );
}
