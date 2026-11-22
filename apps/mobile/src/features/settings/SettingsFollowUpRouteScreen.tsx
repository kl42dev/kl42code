import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  serverConfigOffersChat,
  serverSupportsOfferChatSetting,
} from "@t3tools/client-runtime/state/chat-mode";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope, type EnvironmentId } from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { DEFAULT_FOLLOW_UP_BEHAVIOR, type FollowUpBehavior } from "../../lib/followUpBehavior";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { useMobileChatEnvironments } from "../home/useChatMode";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

const FOLLOW_UP_OPTIONS: ReadonlyArray<{
  readonly behavior: FollowUpBehavior;
  readonly label: string;
  readonly description: string;
}> = [
  {
    behavior: "queue",
    label: msg("Queue", { $context: "verb, follow-up behavior" }),
    description: msg("Your message waits and runs after the current turn finishes."),
  },
  {
    behavior: "steer",
    label: msg("Steer", { $context: "verb, follow-up behavior" }),
    description: msg("Your message reaches the agent right away, changing what it is working on."),
  },
];

export function SettingsFollowUpRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const updateServerSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const chatEnvironments = useMobileChatEnvironments();
  const writableEnvironmentIds = useEnvironmentsWithScope(
    chatEnvironments.candidates,
    AuthSettingsWriteScope,
  );
  const [savingEnvironmentIds, setSavingEnvironmentIds] = useState<ReadonlySet<EnvironmentId>>(
    () => new Set(),
  );
  const preferencesReady = AsyncResult.isSuccess(preferencesResult) && !preferencesResult.waiting;
  const selectedBehavior = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.followUpBehavior ?? DEFAULT_FOLLOW_UP_BEHAVIOR)
    : null;
  const autoPrimaryLabel =
    chatEnvironments.resolution.status !== "none" && !chatEnvironments.resolution.isExplicit
      ? chatEnvironments.resolution.primary.label
      : null;
  const resolution = chatEnvironments.resolution;
  const unavailableSavedPrimary =
    resolution.status === "primary-chat-disabled"
      ? resolution
      : resolution.status === "primary-offline" &&
          resolution.isExplicit &&
          !chatEnvironments.selectable.some(
            (env) => env.environmentId === resolution.primary.environmentId,
          )
        ? resolution
        : null;

  async function toggleOfferChat(environmentId: EnvironmentId, nextValue: boolean) {
    setSavingEnvironmentIds((current) => new Set(current).add(environmentId));
    const result = await updateServerSettings({
      environmentId,
      input: { patch: { offerChat: nextValue } },
    });
    setSavingEnvironmentIds((current) => {
      const next = new Set(current);
      next.delete(environmentId);
      return next;
    });
    if (AsyncResult.isFailure(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        gt("Could not update Chat setting"),
        errorDisplayMessage(error, m) ?? gt("Try again."),
      );
    }
  }

  const content = (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      showsVerticalScrollIndicator={false}
      className="flex-1"
      contentContainerClassName="gap-5 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
    >
      <SettingsSection title={gt("Primary chat environment")}>
        <SettingsChoiceRow
          label={gt("Automatic")}
          description={
            autoPrimaryLabel
              ? gt("Uses {environment} when available.", { environment: autoPrimaryLabel })
              : gt("Uses the first environment that offers Chat.")
          }
          selected={chatEnvironments.primaryChatEnvironmentId === null}
          disabled={!preferencesReady}
          onPress={() => chatEnvironments.setPrimaryChatEnvironmentId(null)}
        />
        {unavailableSavedPrimary ? (
          <SettingsChoiceRow
            key={unavailableSavedPrimary.primary.environmentId}
            label={
              unavailableSavedPrimary.status === "primary-chat-disabled"
                ? gt("{environment} (Offer Chat off)", {
                    environment: unavailableSavedPrimary.primary.label,
                  })
                : gt("{environment} (offline)", {
                    environment: unavailableSavedPrimary.primary.label,
                  })
            }
            description={
              unavailableSavedPrimary.status === "primary-chat-disabled"
                ? gt(
                    "Offer Chat is turned off on this environment. New chat asks where to start instead of switching silently.",
                  )
                : gt("Offline. New chat asks where to start instead of switching silently.")
            }
            selected
            separated
            disabled
            onPress={() => undefined}
          />
        ) : null}
        {chatEnvironments.selectable.map((environment) => (
          <SettingsChoiceRow
            key={environment.environmentId}
            label={
              environment.connectionPhase === "connected"
                ? environment.label
                : gt("{environment} (offline)", { environment: environment.label })
            }
            description={
              environment.connectionPhase === "connected"
                ? gt("New chats start on this environment.")
                : gt("Offline. New chat asks where to start instead of switching silently.")
            }
            selected={chatEnvironments.primaryChatEnvironmentId === environment.environmentId}
            separated
            disabled={!preferencesReady}
            onPress={() => chatEnvironments.setPrimaryChatEnvironmentId(environment.environmentId)}
          />
        ))}
      </SettingsSection>

      {chatEnvironments.candidates.length > 0 ? (
        <SettingsSection title={gt("Offer Chat on this environment")}>
          {chatEnvironments.candidates.map((environment) => {
            const connected =
              environment.connectionPhase === "connected" && environment.serverConfig !== null;
            const supportsOfferChat = serverSupportsOfferChatSetting(environment.serverConfig);
            const canWrite =
              connected &&
              supportsOfferChat &&
              writableEnvironmentIds.has(environment.environmentId);
            const offerChat = serverConfigOffersChat(environment.serverConfig);
            return (
              <SettingsSwitchRow
                key={environment.environmentId}
                label={environment.label}
                subtitle={
                  !connected
                    ? gt("Connect this environment to change its Chat setting.")
                    : !supportsOfferChat
                      ? gt("Update this environment to change its Chat setting.")
                      : !canWrite
                        ? gt("This connection does not have permission to change server settings.")
                        : offerChat
                          ? gt(
                              "Threads without a project appear in Chat and new chats can start here.",
                            )
                          : gt(
                              "Threads without a project stay in Code and no new chats start here.",
                            )
                }
                value={offerChat}
                disabled={!canWrite || savingEnvironmentIds.has(environment.environmentId)}
                onValueChange={(next) => {
                  void toggleOfferChat(environment.environmentId, next);
                }}
              />
            );
          })}
        </SettingsSection>
      ) : null}

      <SettingsSection title={gt("While the agent is running")}>
        {FOLLOW_UP_OPTIONS.map((option, index) => (
          <SettingsChoiceRow
            key={option.behavior}
            label={m(option.label)}
            description={m(option.description)}
            selected={selectedBehavior === option.behavior}
            separated={index > 0}
            disabled={!preferencesReady}
            onPress={() => {
              void savePreferences({ followUpBehavior: option.behavior });
            }}
          />
        ))}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          Long-press the send button to use the other option for a single message. With a hardware
          keyboard, hold <Var>{Platform.OS === "android" ? "Ctrl" : "Command"}</Var> while sending.
        </T>
      </Text>
    </ScrollView>
  );

  return <SettingsScreen title={gt("Chat")}>{content}</SettingsScreen>;
}
