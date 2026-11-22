import type {
  ChatEnvironmentCandidate,
  PrimaryChatEnvironmentResolution,
} from "@t3tools/client-runtime/state/chat-mode";
import type { EnvironmentId, SidebarMode } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";

export function formatMobileChatEmptyDetail(
  resolution: PrimaryChatEnvironmentResolution,
  gt: ReturnType<typeof useGT>,
): string {
  if (resolution.status === "ready") {
    return gt("Start a new chat on {environment}.", {
      environment: resolution.primary.label,
    });
  }
  if (resolution.status === "primary-chat-disabled") {
    return gt(
      "{environment} no longer offers Chat. Tap New chat to choose another connected environment.",
      { environment: resolution.primary.label },
    );
  }
  if (resolution.status === "primary-offline") {
    return gt("{environment} is offline. Tap New chat to choose another connected environment.", {
      environment: resolution.primary.label,
    });
  }
  return gt("Connect an environment with Offer Chat enabled in Settings to start a chat.");
}

export function HomeChatHeader(props: {
  readonly mode: SidebarMode;
  readonly onModeChange: (mode: SidebarMode) => void;
  readonly primaryChatEnvironmentId: EnvironmentId | null;
  readonly selectableEnvironments: ReadonlyArray<ChatEnvironmentCandidate>;
  readonly resolution: PrimaryChatEnvironmentResolution;
  readonly onSelectPrimaryEnvironment: (environmentId: EnvironmentId | null) => void;
  readonly onOpenChatSettings: () => void;
  readonly onStartNewChat: () => void;
}) {
  const gt = useGT();
  const primaryLabel =
    props.resolution.status === "ready"
      ? props.resolution.primary.label
      : props.resolution.status === "primary-chat-disabled"
        ? gt("{environment} (Offer Chat off)", { environment: props.resolution.primary.label })
        : props.resolution.status === "primary-offline"
          ? gt("{environment} (offline)", { environment: props.resolution.primary.label })
          : gt("No chat host");
  const resolution = props.resolution;
  const unavailableSavedPrimary =
    resolution.status === "primary-chat-disabled"
      ? resolution.primary
      : resolution.status === "primary-offline" &&
          resolution.isExplicit &&
          !props.selectableEnvironments.some(
            (env) => env.environmentId === resolution.primary.environmentId,
          )
        ? resolution.primary
        : null;

  return (
    <View className="gap-2 px-5 pt-1 pb-2">
      <SegmentedControl
        size="compact"
        role="tab"
        selected={props.mode}
        onSelect={props.onModeChange}
        options={[
          { value: "code", label: gt("Code", { $context: "sidebar mode tab" }) },
          { value: "chat", label: gt("Chat", { $context: "sidebar mode tab" }) },
        ]}
      />
      {props.mode === "chat" ? (
        <View className="flex-row items-center justify-between gap-2">
          <View className="min-w-0 flex-1 flex-row items-center">
            <ListFilterMenu
              label={primaryLabel}
              accessibilityLabel={gt("Primary chat environment")}
              active={
                props.resolution.status === "primary-offline" ||
                props.resolution.status === "primary-chat-disabled"
              }
              actions={[
                {
                  id: "auto",
                  title: gt("Automatic"),
                  state: props.primaryChatEnvironmentId === null ? "on" : "off",
                },
                ...(unavailableSavedPrimary
                  ? [
                      {
                        id: JSON.stringify(unavailableSavedPrimary.environmentId),
                        title:
                          props.resolution.status === "primary-chat-disabled"
                            ? gt("{environment} (Offer Chat off)", {
                                environment: unavailableSavedPrimary.label,
                              })
                            : gt("{environment} (offline)", {
                                environment: unavailableSavedPrimary.label,
                              }),
                        state: "on" as const,
                      },
                    ]
                  : []),
                ...props.selectableEnvironments.map((environment) => ({
                  id: JSON.stringify(environment.environmentId),
                  title:
                    environment.connectionPhase === "connected"
                      ? environment.label
                      : gt("{environment} (offline)", { environment: environment.label }),
                  state:
                    environment.environmentId === props.primaryChatEnvironmentId
                      ? ("on" as const)
                      : ("off" as const),
                })),
                {
                  id: "settings",
                  title: gt("Chat settings…"),
                },
              ]}
              onSelect={(id) => {
                if (id === "auto") {
                  props.onSelectPrimaryEnvironment(null);
                  return;
                }
                if (id === "settings") {
                  props.onOpenChatSettings();
                  return;
                }
                const environment = props.selectableEnvironments.find(
                  (candidate) => JSON.stringify(candidate.environmentId) === id,
                );
                if (environment) {
                  props.onSelectPrimaryEnvironment(environment.environmentId);
                }
              }}
            />
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("New chat")}
            onPress={props.onStartNewChat}
            className="h-8 flex-row items-center gap-1.5 rounded-full bg-surface-subtle px-3"
            style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1 })}
          >
            <SymbolView name="square.and.pencil" size={14} tintColorClassName="accent-foreground" />
            <Text className="text-sm font-t3-medium text-foreground">{gt("New chat")}</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
