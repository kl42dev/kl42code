import {
  chatDestinationNoAlternativeDescription,
  chatDestinationUnavailableTitle,
  unavailableSavedPrimaryChatEnvironment,
  type ChatEnvironmentCandidate,
  type PrimaryChatEnvironmentResolution,
} from "@t3tools/client-runtime/state/chat-mode";
import type { EnvironmentId, SidebarMode } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { Platform, Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";
import { TeamScopeSwitcher } from "./TeamScopeSwitcher";

export function formatMobileChatEmptyDetail(
  resolution: PrimaryChatEnvironmentResolution,
  gt: ReturnType<typeof useGT>,
  messages: ReturnType<typeof useMessages>,
): string {
  if (resolution.status === "ready") {
    return gt("Start a new chat on {environment}.", {
      environment: resolution.primary.label,
    });
  }
  if (resolution.status === "none") {
    return chatDestinationNoAlternativeDescription(resolution, messages);
  }
  return chatDestinationUnavailableTitle(resolution, messages);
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
  const messages = useMessages();
  const primaryLabel =
    props.resolution.status === "ready"
      ? props.resolution.primary.label
      : props.resolution.status === "primary-chat-disabled"
        ? gt("{environment} (Offer Chat off)", { environment: props.resolution.primary.label })
        : props.resolution.status === "primary-offline"
          ? gt("{environment} (offline)", { environment: props.resolution.primary.label })
          : props.resolution.status === "none"
            ? gt("No chat host")
            : chatDestinationUnavailableTitle(props.resolution, messages);
  const unavailableSavedPrimary = unavailableSavedPrimaryChatEnvironment(
    props.resolution,
    props.selectableEnvironments,
  );

  return (
    <View className="gap-2 px-5 pt-1 pb-2">
      <TeamScopeSwitcher />
      <SegmentedControl
        size="touch"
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
              active={props.resolution.status !== "ready" && props.resolution.status !== "none"}
              actions={[
                {
                  id: "auto",
                  title: gt("Automatic"),
                  state: props.primaryChatEnvironmentId === null ? "on" : "off",
                },
                ...(unavailableSavedPrimary
                  ? [
                      {
                        id: JSON.stringify(unavailableSavedPrimary.primary.environmentId),
                        title:
                          unavailableSavedPrimary.status === "primary-chat-disabled"
                            ? gt("{environment} (Offer Chat off)", {
                                environment: unavailableSavedPrimary.primary.label,
                              })
                            : gt("{environment} (offline)", {
                                environment: unavailableSavedPrimary.primary.label,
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
            className="shrink flex-row items-center gap-1.5 rounded-full bg-surface-subtle px-3 py-1.5"
            style={({ pressed }) => ({
              minHeight: Platform.OS === "android" ? 48 : 44,
              opacity: pressed ? 0.7 : 1,
            })}
          >
            <SymbolView name="square.and.pencil" size={14} tintColorClassName="accent-foreground" />
            <Text className="shrink text-sm font-t3-medium text-foreground">{gt("New chat")}</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
