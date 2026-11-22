import {
  serverConfigOffersChat,
  serverSupportsOfferChatSetting,
} from "@t3tools/client-runtime/state/chat-mode";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  AuthSettingsWriteScope,
  resolveEnvironmentMachineKind,
  sessionGrantsScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { msg, T, useGT } from "gt-react";
import { CheckIcon } from "lucide-react";

import { useChatEnvironments } from "~/hooks/useChatMode";
import { m } from "~/i18n/messages";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { useEnvironments } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { environmentSessionStatesAtom } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const AUTO_PRIMARY_CHAT_ENV = "__auto__";

export function ChatModeSettingsSection() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const { environments } = useEnvironments();
  const {
    primaryResolution,
    selectableEnvironments,
    configuredPrimaryChatEnvironmentId,
    setPrimaryChatEnvironmentId,
  } = useChatEnvironments();
  const sessionStates = useAtomValue(
    environmentSessionStatesAtom(
      environmentIdsKey(environments.map(({ environmentId }) => environmentId)),
    ),
  );
  const updateServerSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "offer chat setting update",
    reportFailure: false,
  });

  const primaryChatDisabled = primaryResolution.status === "primary-chat-disabled";
  const selectedValue =
    configuredPrimaryChatEnvironmentId !== null &&
    (selectableEnvironments.some(
      (env) => env.environmentId === configuredPrimaryChatEnvironmentId,
    ) ||
      (primaryChatDisabled &&
        primaryResolution.primary.environmentId === configuredPrimaryChatEnvironmentId))
      ? configuredPrimaryChatEnvironmentId
      : AUTO_PRIMARY_CHAT_ENV;

  const selectedEnvironment =
    selectableEnvironments.find(
      (env) => env.environmentId === configuredPrimaryChatEnvironmentId,
    ) ??
    (primaryChatDisabled &&
    primaryResolution.primary.environmentId === configuredPrimaryChatEnvironmentId
      ? primaryResolution.primary
      : undefined);
  const automaticLabel =
    primaryResolution.primary !== null && !primaryResolution.isExplicit
      ? gt("Automatic ({environment})", { environment: primaryResolution.primary.label })
      : gt("Automatic");

  const handleOfferChatChange = (
    environmentId: EnvironmentId,
    label: string,
    offerChat: boolean,
  ) => {
    void updateServerSettings({ environmentId, input: { patch: { offerChat } } }).then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Setting not saved"),
            description: gt("Could not save on {label}: {error}", {
              label,
              error:
                (error instanceof Error ? thrownErrorMessage(error, m) : null) ??
                m(msg("The save failed. Try reconnecting and saving again.")),
            }),
          }),
        );
      }
    });
  };

  return (
    <SettingsSection id="chat-mode" title={gt("Chat mode")}>
      <SettingsRow
        {...setting("primary-chat-environment")}
        description={
          primaryResolution.status === "primary-chat-disabled"
            ? gt(
                "Where new chats start. {environment} no longer offers Chat; New chat will ask before using another environment.",
                { environment: primaryResolution.primary.label },
              )
            : primaryResolution.status === "primary-offline"
              ? gt(
                  "Where new chats start. {environment} is currently offline; New chat will ask before using another environment.",
                  { environment: primaryResolution.primary.label },
                )
              : gt(
                  "Where new chats start. Only environments that offer Chat can be chosen. When offline, New chat asks before using another environment.",
                )
        }
        resetAction={
          configuredPrimaryChatEnvironmentId !== null ? (
            <SettingResetButton
              ariaLabel={gt("Reset primary chat environment to default")}
              onClick={() => setPrimaryChatEnvironmentId(null)}
            />
          ) : null
        }
        control={
          <Select
            value={selectedValue}
            disabled={selectableEnvironments.length === 0 && !primaryChatDisabled}
            onValueChange={(value) => {
              if (value === AUTO_PRIMARY_CHAT_ENV) {
                setPrimaryChatEnvironmentId(null);
                return;
              }
              const match = selectableEnvironments.find((env) => env.environmentId === value);
              if (match) setPrimaryChatEnvironmentId(match.environmentId);
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full sm:w-56"
              aria-label={gt("Primary chat environment")}
            >
              <SelectValue>
                {selectedEnvironment ? (
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <EnvironmentMachineIcon
                      aria-hidden
                      kind={resolveEnvironmentMachineKind(
                        selectedEnvironment.presentation.serverConfig,
                      )}
                      className="size-3.5 shrink-0"
                    />
                    <span className="truncate">{selectedEnvironment.label}</span>
                    {primaryChatDisabled &&
                    selectedEnvironment.environmentId ===
                      primaryResolution.primary.environmentId ? (
                      <span className="shrink-0 text-xs text-warning-foreground">
                        {gt("Offer Chat off")}
                      </span>
                    ) : selectedEnvironment.connectionPhase !== "connected" ? (
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {gt("Offline")}
                      </span>
                    ) : null}
                  </span>
                ) : selectableEnvironments.length === 0 ? (
                  gt("No chat environment")
                ) : (
                  automaticLabel
                )}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value={AUTO_PRIMARY_CHAT_ENV}>
                <span className="flex items-center justify-between gap-4">
                  <span>{automaticLabel}</span>
                  {selectedValue === AUTO_PRIMARY_CHAT_ENV && <CheckIcon aria-hidden="true" />}
                </span>
              </SelectItem>
              {primaryChatDisabled ? (
                <SelectItem value={primaryResolution.primary.environmentId} disabled>
                  <span className="flex items-center justify-between gap-4">
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <EnvironmentMachineIcon
                        aria-hidden
                        kind={resolveEnvironmentMachineKind(
                          primaryResolution.primary.presentation.serverConfig,
                        )}
                        className="size-3.5 shrink-0"
                      />
                      <span className="truncate">{primaryResolution.primary.label}</span>
                      <span className="text-xs text-warning-foreground">
                        {gt("Offer Chat off")}
                      </span>
                    </span>
                    {selectedValue === primaryResolution.primary.environmentId && (
                      <CheckIcon aria-hidden="true" />
                    )}
                  </span>
                </SelectItem>
              ) : null}
              {selectableEnvironments.map((env) => (
                <SelectItem key={env.environmentId} value={env.environmentId}>
                  <span className="flex items-center justify-between gap-4">
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <EnvironmentMachineIcon
                        aria-hidden
                        kind={resolveEnvironmentMachineKind(env.presentation.serverConfig)}
                        className="size-3.5 shrink-0"
                      />
                      <span className="truncate">{env.label}</span>
                      {env.connectionPhase !== "connected" ? (
                        <span className="text-xs text-muted-foreground">{gt("Offline")}</span>
                      ) : null}
                    </span>
                    {selectedValue === env.environmentId && <CheckIcon aria-hidden="true" />}
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />

      {environments.length <= 1 ? (
        (() => {
          const env = environments[0];
          const sessionResult = sessionStates[0];
          const session =
            sessionResult && sessionResult._tag !== "Failure"
              ? AsyncResult.getOrElse(sessionResult, () => null)
              : null;
          const connected = env !== undefined && env.connection.phase === "connected";
          const supportsOfferChat = serverSupportsOfferChatSetting(env?.serverConfig);
          const canWrite =
            connected &&
            supportsOfferChat &&
            (session === null || sessionGrantsScope(session, AuthSettingsWriteScope));
          const checked = serverConfigOffersChat(env?.serverConfig);
          return (
            <SettingsRow
              {...setting("offer-chat")}
              description={
                !connected
                  ? gt("Connect this environment to change whether it offers Chat.")
                  : !supportsOfferChat
                    ? gt("Update this environment to change whether it offers Chat.")
                    : gt(
                        "Show project-less threads from this environment in Chat and allow starting new chats here. Turn off on development-only machines.",
                      )
              }
              control={
                <Switch
                  checked={checked}
                  disabled={!canWrite}
                  onCheckedChange={(next) => {
                    if (env) handleOfferChatChange(env.environmentId, env.label, Boolean(next));
                  }}
                  aria-label={gt("Offer Chat on this environment")}
                />
              }
            />
          );
        })()
      ) : (
        <SettingsRow
          {...setting("offer-chat")}
          description={
            <T>
              Choose which environments appear in Chat and accept new chats. Turning an environment
              off keeps its existing project-less threads reachable in Code.
            </T>
          }
          control={
            <div className="flex w-full flex-col gap-2 sm:w-64">
              {environments.map((env, index) => {
                const sessionResult = sessionStates[index];
                const session =
                  sessionResult && sessionResult._tag !== "Failure"
                    ? AsyncResult.getOrElse(sessionResult, () => null)
                    : null;
                const connected = env.connection.phase === "connected";
                const supportsOfferChat = serverSupportsOfferChatSetting(env.serverConfig);
                const canWrite =
                  connected &&
                  supportsOfferChat &&
                  (session === null || sessionGrantsScope(session, AuthSettingsWriteScope));
                const checked = serverConfigOffersChat(env.serverConfig);
                return (
                  <div
                    key={env.environmentId}
                    className="flex items-center justify-between gap-3 rounded-md border border-border/60 px-2.5 py-1.5"
                  >
                    <div className="flex min-w-0 flex-col">
                      <div className="flex min-w-0 items-center gap-2">
                        <EnvironmentMachineIcon
                          aria-hidden
                          kind={resolveEnvironmentMachineKind(env.serverConfig)}
                          className="size-3.5 shrink-0 text-muted-foreground"
                        />
                        <span className="truncate text-sm text-foreground">{env.label}</span>
                        {!connected ? (
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {gt("Offline")}
                          </span>
                        ) : null}
                      </div>
                      {connected && !supportsOfferChat ? (
                        <span className="text-xs text-muted-foreground">
                          {gt("Update this environment to change its Chat setting.")}
                        </span>
                      ) : null}
                    </div>
                    <Switch
                      checked={checked}
                      disabled={!canWrite}
                      onCheckedChange={(next) =>
                        handleOfferChatChange(env.environmentId, env.label, Boolean(next))
                      }
                      aria-label={gt("Offer Chat on {environment}", { environment: env.label })}
                    />
                  </div>
                );
              })}
            </div>
          }
        />
      )}
    </SettingsSection>
  );
}
