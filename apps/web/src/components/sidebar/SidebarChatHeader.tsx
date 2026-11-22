import { chatDestinationUnavailableTitle } from "@t3tools/client-runtime/state/chat-mode";
import {
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type EnvironmentMachineKind,
} from "@t3tools/contracts";
import type { PrimaryChatEnvironmentResolution } from "@t3tools/client-runtime/state/chat-mode";
import { useGT, useMessages } from "gt-react";
import {
  AlertCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  SearchIcon,
  SettingsIcon,
  SquarePenIcon,
  XIcon,
} from "lucide-react";
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from "react";

import type {
  UnavailableWebChatDestination,
  WebChatEnvironmentCandidate,
} from "~/hooks/useChatMode";
import { cn } from "~/lib/utils";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { SidebarInput } from "../ui/sidebar";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";

const AUTO_PRIMARY_VALUE = "__auto__";

export interface SidebarChatHeaderProps {
  primaryResolution: PrimaryChatEnvironmentResolution<WebChatEnvironmentCandidate>;
  selectableEnvironments: ReadonlyArray<WebChatEnvironmentCandidate>;
  configuredPrimaryChatEnvironmentId: EnvironmentId | null;
  onSelectPrimaryEnvironment: (environmentId: EnvironmentId | null) => void;
  onOpenChatSettings: () => void;
  onNewChat: () => void;
  onStartChatOnEnvironment: (environment: WebChatEnvironmentCandidate) => void;
  unavailableDestination: UnavailableWebChatDestination | null;
  onDismissOfflinePrompt: () => void;
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  onSearchKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  isSearching: boolean;
  searchResultCount: number;
  activeSearchResultIndex: number;
  onClearSearch: () => void;
}

function environmentMachineKindOf(candidate: WebChatEnvironmentCandidate): EnvironmentMachineKind {
  return resolveEnvironmentMachineKind(candidate.presentation.serverConfig);
}

export function SidebarChatHeader({
  primaryResolution,
  selectableEnvironments,
  configuredPrimaryChatEnvironmentId,
  onSelectPrimaryEnvironment,
  onOpenChatSettings,
  onNewChat,
  onStartChatOnEnvironment,
  unavailableDestination,
  onDismissOfflinePrompt,
  searchInputRef,
  searchQuery,
  onSearchQueryChange,
  onSearchKeyDown,
  isSearching,
  searchResultCount,
  activeSearchResultIndex,
  onClearSearch,
}: SidebarChatHeaderProps) {
  const gt = useGT();
  const messages = useMessages();
  const resultsVisible = isSearching && searchResultCount > 0;
  const activeResultExists = resultsVisible && activeSearchResultIndex < searchResultCount;
  const primary = primaryResolution.primary;
  const primaryOffline = primaryResolution.status === "primary-offline";
  const primaryChatDisabled = primaryResolution.status === "primary-chat-disabled";
  const primaryUnavailable =
    primaryResolution.status !== "ready" && primaryResolution.status !== "none";
  const unavailableTitle = primaryUnavailable
    ? chatDestinationUnavailableTitle(primaryResolution, messages)
    : null;
  const noChatEnvironments = primaryResolution.status === "none";
  const unavailableSavedPrimary =
    primary !== null &&
    primary.environmentId === configuredPrimaryChatEnvironmentId &&
    !selectableEnvironments.some((env) => env.environmentId === primary.environmentId);
  const selectedMenuValue =
    configuredPrimaryChatEnvironmentId !== null &&
    (selectableEnvironments.some(
      (env) => env.environmentId === configuredPrimaryChatEnvironmentId,
    ) ||
      unavailableSavedPrimary)
      ? configuredPrimaryChatEnvironmentId
      : AUTO_PRIMARY_VALUE;

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-1">
        <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-within:bg-sidebar-row-hover focus-within:text-sidebar-foreground focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/70">
          <SearchIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
          <SidebarInput
            ref={searchInputRef}
            nativeInput
            type="search"
            value={searchQuery}
            onChange={(event) => onSearchQueryChange(event.currentTarget.value)}
            onKeyDown={onSearchKeyDown}
            placeholder={gt("Search chats")}
            aria-label={gt("Search chats")}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={resultsVisible}
            aria-controls={resultsVisible ? "sidebar-thread-search-results" : undefined}
            aria-activedescendant={
              activeResultExists
                ? `sidebar-thread-search-result-${activeSearchResultIndex}`
                : undefined
            }
            className="min-w-0 flex-1"
          />
          {isSearching ? (
            <Button
              type="button"
              size="icon-micro"
              variant="ghost-muted"
              className="shrink-0"
              aria-label={gt("Clear chat search")}
              onClick={() => {
                onClearSearch();
                searchInputRef.current?.focus();
              }}
            >
              <XIcon className="size-3" />
            </Button>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center">
          <SidebarHeaderIconButton
            label={gt("New chat")}
            tooltip={
              noChatEnvironments
                ? gt("No connected environment offers Chat")
                : (unavailableTitle ??
                  (primary
                    ? gt("New chat on {environment}", { environment: primary.label })
                    : gt("New chat")))
            }
            disabled={noChatEnvironments}
            onClick={onNewChat}
          >
            <SquarePenIcon />
          </SidebarHeaderIconButton>
        </div>
      </div>

      {selectableEnvironments.length > 0 || primary !== null ? (
        <div className="flex items-center justify-between gap-1 px-1">
          <Menu>
            <MenuTrigger
              render={
                <button
                  type="button"
                  aria-label={
                    primary
                      ? gt("Primary chat environment: {environment}", {
                          environment: primary.label,
                        })
                      : gt("Primary chat environment")
                  }
                  className={cn(
                    "inline-flex h-6 min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-xs text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
                    primaryUnavailable && "text-warning-foreground",
                  )}
                />
              }
            >
              {primary ? (
                <EnvironmentMachineIcon
                  aria-hidden
                  kind={environmentMachineKindOf(primary)}
                  className="size-3 shrink-0"
                />
              ) : null}
              <span className="truncate">
                {primary ? primary.label : gt("No chat environment")}
              </span>
              {primaryChatDisabled ? (
                <span className="shrink-0 text-2xs text-warning-foreground">
                  {gt("Offer Chat off")}
                </span>
              ) : primaryOffline ? (
                <span className="shrink-0 text-2xs text-warning-foreground">{gt("Offline")}</span>
              ) : null}
              <ChevronDownIcon aria-hidden className="size-3 shrink-0 opacity-70" />
            </MenuTrigger>
            <MenuPopup align="start" className="w-60">
              <MenuGroup>
                <MenuGroupLabel>{gt("Primary chat environment")}</MenuGroupLabel>
                <MenuRadioGroup
                  value={selectedMenuValue}
                  onValueChange={(value) => {
                    if (value === AUTO_PRIMARY_VALUE) {
                      onSelectPrimaryEnvironment(null);
                      return;
                    }
                    const match = selectableEnvironments.find(
                      (candidate) => candidate.environmentId === value,
                    );
                    if (match) onSelectPrimaryEnvironment(match.environmentId);
                  }}
                >
                  <MenuRadioItem value={AUTO_PRIMARY_VALUE} closeOnClick>
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="truncate">{gt("Automatic")}</span>
                    </span>
                    <MenuRadioItemIndicator>
                      <CheckIcon className="size-3.5" />
                    </MenuRadioItemIndicator>
                  </MenuRadioItem>
                  {unavailableSavedPrimary && primary ? (
                    <MenuRadioItem value={primary.environmentId} disabled>
                      <span className="flex min-w-0 flex-1 items-center gap-2">
                        <EnvironmentMachineIcon
                          aria-hidden
                          kind={environmentMachineKindOf(primary)}
                          className="size-3.5 shrink-0"
                        />
                        <span className="truncate">{primary.label}</span>
                        <span className="ms-auto shrink-0 text-2xs text-warning-foreground">
                          {primaryChatDisabled ? gt("Offer Chat off") : gt("Offline")}
                        </span>
                      </span>
                      <MenuRadioItemIndicator>
                        <CheckIcon className="size-3.5" />
                      </MenuRadioItemIndicator>
                    </MenuRadioItem>
                  ) : null}
                  {selectableEnvironments.map((env) => (
                    <MenuRadioItem key={env.environmentId} value={env.environmentId} closeOnClick>
                      <span className="flex min-w-0 flex-1 items-center gap-2">
                        <EnvironmentMachineIcon
                          aria-hidden
                          kind={environmentMachineKindOf(env)}
                          className="size-3.5 shrink-0"
                        />
                        <span className="truncate">{env.label}</span>
                        {env.connectionPhase !== "connected" ? (
                          <span className="ms-auto shrink-0 text-2xs text-muted-foreground">
                            {gt("Offline")}
                          </span>
                        ) : null}
                      </span>
                      <MenuRadioItemIndicator>
                        <CheckIcon className="size-3.5" />
                      </MenuRadioItemIndicator>
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
              </MenuGroup>
              <MenuSeparator />
              <MenuItem onClick={onOpenChatSettings}>
                <SettingsIcon className="size-3.5" />
                <span>{gt("Chat settings")}</span>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      ) : null}

      {unavailableDestination ? (
        <div
          role="alert"
          className="mx-1 flex flex-col gap-2 rounded-md border border-border bg-card p-2.5 text-xs"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-start gap-1.5 min-w-0">
              <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0 text-warning-foreground" />
              <p className="text-foreground">
                {unavailableDestination.status === "none"
                  ? chatDestinationUnavailableTitle(unavailableDestination, messages)
                  : unavailableDestination.status === "primary-chat-disabled"
                    ? unavailableDestination.alternatives.length > 0
                      ? gt(
                          "{environment} no longer offers Chat. Start a new chat on another environment:",
                          { environment: unavailableDestination.primary.label },
                        )
                      : gt(
                          "{environment} no longer offers Chat and no other environment offering Chat is connected.",
                          { environment: unavailableDestination.primary.label },
                        )
                    : unavailableDestination.status === "primary-unavailable"
                      ? chatDestinationUnavailableTitle(unavailableDestination, messages)
                      : unavailableDestination.alternatives.length > 0
                        ? gt("{environment} is offline. Start a new chat on another environment:", {
                            environment: unavailableDestination.primary.label,
                          })
                        : gt(
                            "{environment} is offline and no other environment offering Chat is connected.",
                            { environment: unavailableDestination.primary.label },
                          )}
              </p>
            </div>
            <Button
              type="button"
              size="icon-micro"
              variant="ghost-muted"
              aria-label={gt("Dismiss offline notice")}
              onClick={onDismissOfflinePrompt}
            >
              <XIcon className="size-3" />
            </Button>
          </div>
          {unavailableDestination.alternatives.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {unavailableDestination.alternatives.map((alternative) => (
                <Button
                  key={alternative.environmentId}
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    onDismissOfflinePrompt();
                    onStartChatOnEnvironment(alternative);
                  }}
                >
                  <EnvironmentMachineIcon
                    aria-hidden
                    kind={environmentMachineKindOf(alternative)}
                    className="size-3 shrink-0"
                  />
                  <span className="truncate">{alternative.label}</span>
                </Button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
