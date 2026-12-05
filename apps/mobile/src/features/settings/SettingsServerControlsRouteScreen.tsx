import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { useNavigation } from "@react-navigation/native";
import { SettingsRow } from "./components/SettingsRow";
import { AuthSettingsWriteScope } from "@t3tools/contracts";
import { useEnvironments } from "../../state/environments";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { AppText as Text } from "../../components/ui/AppText";
import {
  DEFAULT_SERVER_SETTINGS,
  type ContextPolicy,
  type ResponseStreamingMode,
  type ServerSettings,
  type ServerSettingsPatch,
  type ThreadEnvMode,
  type WorktreeSubmodules,
  type WsurfPreviewHostAccess,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ProjectScopedServerSettingKey,
} from "@t3tools/contracts";
import { useRef, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import {
  RUNTIME_MODE_CHOICES,
  withManagedRuntimeModeLimits,
} from "../threads/thread-settings-options";
import { SettingsScreen } from "./components/SettingsScreen";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { BranchNamingSettings } from "./components/BranchNamingSettings";
import { DatabaseStorageNotice } from "./components/DatabaseStorageNotice";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { IssueTrackerSection } from "./components/IssueTrackerSection";
import { ProjectContextPolicySection } from "./components/ProjectContextPolicySection";
import { SourceControlProvidersSection } from "./components/SourceControlProvidersSection";
import { SettingsProjectOverridesSection } from "./components/SettingsProjectOverridesSection";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { useSettingsWriter } from "./useSettingsWriter";
import {
  managedSettingReason,
  mobileSettingsTargetEnvironments,
  mobileTargetEnvironmentIdsKey,
  planMobileProjectContextPolicyPatch,
  planMobileProjectContextPolicyWarningCheckouts,
  planMobileScopedSettingsClear,
  planMobileScopedSettingsPatch,
  readMobileProjectContextPolicyState,
  resolveMobileSettingsTargets,
  summarizeMobileWsurfPreviewHost,
  uniformMobileSetting,
  type MobileProjectContextPolicyScope,
  type ScopedMobileSettingsTarget,
} from "./settings-scoped-server";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { AutoSettleSettingsRows } from "./ThreadSettingsSections";
import { summarizeSkillsDefaults } from "@t3tools/client-runtime/skillsManager";
import { supportsSharedSettingsSync } from "@t3tools/client-runtime/state/shared-settings";

import { SessionImportSection } from "./SessionImportSection";
import { WsurfPairingTokenField } from "./components/WsurfPairingTokenField";

type SettingsPage = "threads" | "source-control" | "worktrees" | "maintenance";

const PAGE_TITLES: Record<SettingsPage, string> = {
  threads: msg("Threads", { $context: "settings page title" }),
  "source-control": msg("Source control & issues"),
  worktrees: msg("Worktrees"),
  maintenance: msg("Maintenance"),
};

const PAGE_PROJECT_KEYS: Record<SettingsPage, readonly ProjectScopedServerSettingKey[]> = {
  threads: [
    "defaultThreadEnvMode",
    "defaultRuntimeMode",
    "defaultActivePromptSkills",
    "responseStreamingMode",
    "enableAgentBrowserAccess",
    "sidebarAutoSettleOnMerge",
    "sidebarAutoSettleAfterDays",
  ],
  "source-control": ["defaultAutoPull", "removeAgentCreditsOnMerge"],
  worktrees: [
    "newWorktreesStartFromOrigin",
    "worktreeSubmodules",
    "branchNamingMode",
    "branchNamePrefix",
    "branchNameInstructions",
  ],
  maintenance: ["continueThreadsAfterServerUpdate"],
};

const SUBMODULE_CHOICES: ReadonlyArray<{
  readonly mode: WorktreeSubmodules | null;
  readonly label: string;
  readonly description: string;
}> = [
  {
    mode: null,
    label: msg("Inherit", { $context: "use the inherited value" }),
    description: msg("Use the repository's t3.json, or initialize recursively."),
  },
  {
    mode: "recursive",
    label: msg("Recursive", { $context: "initialize submodules recursively" }),
    description: msg("Initialize nested submodules too."),
  },
  {
    mode: "top-level",
    label: msg("Top level only"),
    description: msg("Skip submodules declared inside other submodules."),
  },
  {
    mode: "none",
    label: msg("Skip", { $context: "do not initialize submodules" }),
    description: msg("Leave submodules empty for a setup script."),
  },
];

const WORKSPACE_CHOICES: ReadonlyArray<{
  readonly mode: ThreadEnvMode | null;
  readonly label: string;
  readonly description: string;
}> = [
  {
    mode: null,
    label: msg("Inherit", { $context: "use the inherited value" }),
    description: msg("Use the repository's t3.json, or the current checkout."),
  },
  {
    mode: "local",
    label: msg("Current checkout"),
    description: msg("Start new threads in the existing workspace."),
  },
  {
    mode: "worktree",
    label: msg("New worktree"),
    description: msg("Give each new thread a separate checkout."),
  },
];

const STREAMING_CHOICES: ReadonlyArray<{
  readonly mode: ResponseStreamingMode;
  readonly label: string;
  readonly description: string;
}> = [
  {
    mode: "turn",
    label: msg("After the turn"),
    description: msg("Show the answer when the agent finishes."),
  },
  {
    mode: "paragraph",
    label: msg("Finished paragraphs"),
    description: msg("Show each paragraph or code block as it completes."),
  },
];

const WSURF_ACCESS_CHOICES: ReadonlyArray<{
  readonly mode: WsurfPreviewHostAccess;
  readonly label: string;
  readonly description: string;
}> = [
  {
    mode: "control",
    label: msg("Control", { $context: "WSurf access tier" }),
    description: msg("Pointer and keyboard."),
  },
  {
    mode: "development",
    label: msg("Development", { $context: "WSurf access tier" }),
    description: msg("Also appearance and viewport tools."),
  },
  {
    mode: "developer",
    label: msg("Developer", { $context: "WSurf access tier" }),
    description: msg("Also run JavaScript (preview_evaluate)."),
  },
];

// Only servers with thread auto-settlement store these, so other targets get the rest of a patch.
const AUTO_SETTLE_SETTING_KEYS: ReadonlySet<string> = new Set([
  "sidebarAutoSettleOnMerge",
  "sidebarAutoSettleAfterDays",
  "autoResumeLimitedThreads",
  "snoozeLimitedThreads",
]);

function planServerSettingsWrites(
  targets: readonly ScopedMobileSettingsTarget[],
  projectSelected: boolean,
  patch: ServerSettingsPatch,
) {
  const capable = targets.filter((target) => supportsSharedSettingsSync(target.environment));
  const others = targets.filter((target) => !supportsSharedSettingsSync(target.environment));
  const othersPatch = Object.fromEntries(
    Object.entries(patch).filter(([key]) => !AUTO_SETTLE_SETTING_KEYS.has(key)),
  ) as ServerSettingsPatch;
  return [
    ...planMobileScopedSettingsPatch(capable, projectSelected, patch),
    ...(Object.keys(othersPatch).length > 0
      ? planMobileScopedSettingsPatch(others, projectSelected, othersPatch)
      : []),
  ];
}

export function SettingsThreadsRouteScreen() {
  return <ServerSettingsDetail page="threads" />;
}

export function SettingsEnvironmentSourceControlRouteScreen() {
  return <ServerSettingsDetail page="source-control" />;
}

export function SettingsWorktreesRouteScreen() {
  return <ServerSettingsDetail page="worktrees" />;
}

export function SettingsEnvironmentMaintenanceRouteScreen() {
  return <ServerSettingsDetail page="maintenance" />;
}

function ServerSettingsDetail(props: { readonly page: SettingsPage }) {
  const gt = useGT();
  const m = useMessages();
  const environmentMenu = useSettingsEnvironmentMenu();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const {
    availableTargets,
    selectedTargets,
    selectedProjectKey,
    selectedProjectGroup,
    selectedProjectMembers,
    selectProjectCheckout,
  } = useSettingsEnvironmentFilter();
  const writableEnvironments = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const projectSelected = selectedProjectKey !== null;
  const targets = resolveMobileSettingsTargets(
    selectedTargets,
    projectSelected ? selectedProjectMembers : null,
  );
  const [pendingWrites, setPendingWrites] = useState(0);
  const writeInFlight = useRef(false);
  // Closing views can save after controls disable; queue those patches behind the pending write.
  const queuedPatch = useRef<{ key: string; patch: ServerSettingsPatch } | null>(null);
  const targetsKey = targets
    .map((target) => `${target.environment.environmentId}:${target.projectId}`)
    .join(",");
  const [pendingTargets, setPendingTargets] = useState<
    readonly ScopedMobileSettingsTarget[] | null
  >(null);
  const canWriteSettings =
    targets.length > 0 &&
    targets.every((target) => writableEnvironments.has(target.environment.environmentId));
  const displayTargets = pendingWrites > 0 && pendingTargets !== null ? pendingTargets : targets;
  const hasConnectedSelection = targets.length > 0;
  const reference = displayTargets[0] ?? null;
  const uniform = <K extends keyof ServerSettings>(key: K) =>
    uniformMobileSetting(displayTargets, key);
  // `uniform` folds a real null into "mixed"; nullable keys need the distinction.
  const isMixed = (key: keyof ServerSettings) =>
    reference === null ||
    displayTargets.some((entry) => entry.settings[key] !== reference.settings[key]);
  const writeSettings = useSettingsWriter();
  const write = (patch: ServerSettingsPatch) => {
    if (writeInFlight.current) {
      const queued = queuedPatch.current;
      queuedPatch.current = {
        key: targetsKey,
        patch: queued?.key === targetsKey ? { ...queued.patch, ...patch } : patch,
      };
      return;
    }
    if (
      !hasConnectedSelection ||
      !targets.every((target) =>
        readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
      )
    )
      return;
    const writes = planServerSettingsWrites(targets, projectSelected, patch);
    if (writes.length === 0) return;
    writeInFlight.current = true;
    setPendingTargets(targets);
    setPendingWrites((count) => count + 1);
    void writeSettings(targets, writes).finally(() => {
      writeInFlight.current = false;
      setPendingTargets(null);
      setPendingWrites((count) => count - 1);
      const queued = queuedPatch.current;
      queuedPatch.current = null;
      // These targets may not show this write yet, so send it again with the
      // queued patch; project overrides are replaced whole.
      if (queued?.key === targetsKey) write({ ...patch, ...queued.patch });
    });
  };
  const clearProjectOverrides = () => {
    if (
      writeInFlight.current ||
      !targets.every((target) =>
        readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
      )
    )
      return;
    const writes = planMobileScopedSettingsClear(targets, PAGE_PROJECT_KEYS[props.page]);
    if (writes.length === 0) return;
    writeInFlight.current = true;
    setPendingTargets(targets);
    setPendingWrites((count) => count + 1);
    void writeSettings(targets, writes).finally(() => {
      writeInFlight.current = false;
      // Resending a draft over these pre-clear targets would undo the clear.
      queuedPatch.current = null;
      setPendingTargets(null);
      setPendingWrites((count) => count - 1);
    });
  };
  const { environments: knownEnvironments } = useEnvironments();
  const knownEnvironmentById = new Map(
    knownEnvironments.map((environment) => [environment.environmentId, environment]),
  );
  const projectContextPolicyScope: MobileProjectContextPolicyScope | null =
    selectedProjectKey !== null
      ? {
          projectKey: selectedProjectKey,
          members: selectedProjectMembers.map((member) => {
            const environment = knownEnvironmentById.get(member.environmentId);
            return {
              environmentId: member.environmentId,
              id: member.id,
              workspaceRoot: member.workspaceRoot,
              environmentLabel: environment?.label ?? null,
              displayUrl: environment?.displayUrl ?? null,
            };
          }),
        }
      : null;
  const projectContextPolicyScopeMembersKey =
    projectContextPolicyScope === null
      ? ""
      : projectContextPolicyScope.members
          .map((member) => `${member.environmentId}:${member.id}`)
          .join(",");
  const projectContextPolicyState =
    projectContextPolicyScope !== null
      ? readMobileProjectContextPolicyState(displayTargets, projectContextPolicyScope)
      : null;
  const availableEnvironmentIds = new Set(
    (availableTargets ?? selectedTargets).map((target) => target.environmentId),
  );
  const projectContextPolicyWarningCheckouts =
    projectContextPolicyScope !== null
      ? planMobileProjectContextPolicyWarningCheckouts(
          displayTargets,
          projectContextPolicyScope,
          availableEnvironmentIds,
          knownEnvironments,
        )
      : [];
  const writeProjectContextPolicy = (contextPolicy: ContextPolicy | null) => {
    if (
      projectContextPolicyScope === null ||
      writeInFlight.current ||
      !hasConnectedSelection ||
      !targets.every((target) =>
        readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
      )
    ) {
      return;
    }
    const writes = planMobileProjectContextPolicyPatch(
      targets,
      projectContextPolicyScope,
      contextPolicy,
    );
    if (writes.length === 0) return;
    writeInFlight.current = true;
    setPendingTargets(targets);
    setPendingWrites((count) => count + 1);
    void writeSettings(targets, writes).finally(() => {
      writeInFlight.current = false;
      setPendingTargets(null);
      setPendingWrites((count) => count - 1);
    });
  };
  const disabled = !canWriteSettings || pendingWrites > 0 || !hasConnectedSelection;
  const managed = (...keys: string[]) => managedSettingReason(targets, keys, m);
  // A locked row keeps its explanation and says who manages it.
  const managedSubtitle = (key: string, subtitle: string) => {
    const reason = managed(key);
    return reason === undefined ? subtitle : gt("{subtitle} {reason}", { subtitle, reason });
  };
  const runtimeModeChoices = withManagedRuntimeModeLimits(
    RUNTIME_MODE_CHOICES,
    targets.map((target) => target.environment.serverConfig.managedPolicy),
    m,
  );
  const disabledFor = (key: string) =>
    disabled ||
    managed(key) !== undefined ||
    (projectSelected &&
      !PROJECT_SCOPED_SERVER_SETTING_KEYS.includes(
        key as (typeof PROJECT_SCOPED_SERVER_SETTING_KEYS)[number],
      ));
  const wsurf = summarizeMobileWsurfPreviewHost(displayTargets);
  const wsurfTargetKey = mobileTargetEnvironmentIdsKey(targets);
  const showWsurfDetails =
    !projectSelected &&
    (wsurf.enabled !== false ||
      wsurf.hasAnyToken ||
      wsurf.access !== DEFAULT_SERVER_SETTINGS.wsurfPreviewHost.access);
  const wsurfAccessFooter = managedSubtitle(
    "wsurfPreviewHost.access",
    gt(
      "WSurf grants only what the pairing allows. An already open Agent Micro Window keeps the tier it was opened with until it is closed.",
    ),
  );

  return (
    <SettingsScreen title={m(PAGE_TITLES[props.page])} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!hasConnectedSelection || reference === null ? (
          <Text className="px-2 text-base text-foreground-muted">
            {projectSelected
              ? gt("Select a project with a checkout on a connected environment.")
              : gt("Use the filter above to select a connected environment.")}
          </Text>
        ) : (
          <>
            <ManagedPolicyNotice targets={targets} />
            {projectSelected ? (
              <SettingsProjectOverridesSection
                projectLabel={selectedProjectGroup?.label ?? gt("Unavailable project")}
                hasOverrides={targets.some((target) =>
                  PAGE_PROJECT_KEYS[props.page].some((key) => target.sources[key] === "project"),
                )}
                pending={pendingWrites > 0}
                disabled={!canWriteSettings}
                onClear={clearProjectOverrides}
              />
            ) : null}
            {props.page === "threads" ? (
              <>
                <SessionImportSection />
                <SettingsSection
                  title={gt("Default workspace")}
                  footer={managed("defaultThreadEnvMode")}
                  trailing={
                    pendingWrites === 0 && isMixed("defaultThreadEnvMode") ? (
                      <MixedValuesLabel projectSelected={projectSelected} />
                    ) : null
                  }
                >
                  {WORKSPACE_CHOICES.filter(
                    (choice) => choice.mode !== null || !projectSelected,
                  ).map((choice, index) => (
                    <SettingsChoiceRow
                      key={choice.mode ?? "inherit"}
                      label={m(choice.label)}
                      description={m(choice.description)}
                      selected={
                        !isMixed("defaultThreadEnvMode") &&
                        uniform("defaultThreadEnvMode") === choice.mode
                      }
                      separated={index > 0}
                      disabled={disabledFor("defaultThreadEnvMode")}
                      onPress={() => write({ defaultThreadEnvMode: choice.mode })}
                    />
                  ))}
                </SettingsSection>
                <SettingsSection
                  title={gt("Default permissions")}
                  footer={managed("defaultRuntimeMode")}
                  trailing={
                    pendingWrites === 0 && uniform("defaultRuntimeMode") === null ? (
                      <MixedValuesLabel projectSelected={projectSelected} />
                    ) : null
                  }
                >
                  {runtimeModeChoices.map((choice, index) => (
                    <SettingsChoiceRow
                      key={choice.mode}
                      label={m(choice.label)}
                      description={choice.disabledReason ?? m(choice.description)}
                      selected={uniform("defaultRuntimeMode") === choice.mode}
                      separated={index > 0}
                      disabled={
                        disabledFor("defaultRuntimeMode") || choice.disabledReason !== undefined
                      }
                      onPress={() => write({ defaultRuntimeMode: choice.mode })}
                    />
                  ))}
                </SettingsSection>
                <SettingsSection
                  title={gt("Response streaming")}
                  footer={managed("responseStreamingMode")}
                  trailing={
                    pendingWrites === 0 && uniform("responseStreamingMode") === null ? (
                      <MixedValuesLabel projectSelected={projectSelected} />
                    ) : null
                  }
                >
                  {STREAMING_CHOICES.map((choice, index) => (
                    <SettingsChoiceRow
                      key={choice.mode}
                      label={m(choice.label)}
                      description={m(choice.description)}
                      selected={uniform("responseStreamingMode") === choice.mode}
                      separated={index > 0}
                      disabled={disabledFor("responseStreamingMode")}
                      onPress={() => write({ responseStreamingMode: choice.mode })}
                    />
                  ))}
                </SettingsSection>
                <SettingsSection title={gt("Preview browser")}>
                  <SettingsSwitchRow
                    icon="globe"
                    label={gt("Agent browser access")}
                    subtitle={managedSubtitle(
                      "enableAgentBrowserAccess",
                      gt("Allow agents to use the in-app preview browser."),
                    )}
                    value={uniform("enableAgentBrowserAccess")}
                    disabled={disabledFor("enableAgentBrowserAccess")}
                    onValueChange={(value) => write({ enableAgentBrowserAccess: value })}
                  />
                  <View className="border-t border-border-subtle">
                    <SettingsSwitchRow
                      icon="desktopcomputer"
                      label={gt("WSurf Micro Window")}
                      subtitle={managedSubtitle(
                        "wsurfPreviewHost.enabled",
                        projectSelected
                          ? gt("Environment-wide setting. Select All projects to change it.")
                          : gt(
                              "Route agent browser tools to a WSurf Agent Micro Window on the server’s Mac instead of T3 Code’s browser. Requires WSurf on the same machine, a pairing token, and Agent browser access enabled.",
                            ),
                      )}
                      value={wsurf.enabled}
                      disabled={disabledFor("wsurfPreviewHost.enabled")}
                      onValueChange={(value) => write({ wsurfPreviewHost: { enabled: value } })}
                    />
                  </View>
                  {showWsurfDetails ? (
                    <WsurfPairingTokenField
                      key={wsurfTargetKey}
                      configured={wsurf.tokenConfigured}
                      provider={wsurf.tokenProvider}
                      hasAnyToken={wsurf.hasAnyToken}
                      mixed={wsurf.tokenMixed}
                      managedReason={managed("wsurfPreviewHost.pairingToken")}
                      disabled={disabledFor("wsurfPreviewHost.pairingToken")}
                      onSave={(pairingToken) => write({ wsurfPreviewHost: { pairingToken } })}
                      onClear={() => write({ wsurfPreviewHost: { pairingToken: "" } })}
                    />
                  ) : null}
                </SettingsSection>
                {showWsurfDetails ? (
                  <SettingsSection
                    title={gt("WSurf access")}
                    footer={wsurfAccessFooter}
                    trailing={
                      pendingWrites === 0 && wsurf.access === null ? (
                        <MixedValuesLabel projectSelected={false} />
                      ) : null
                    }
                  >
                    {WSURF_ACCESS_CHOICES.map((choice, index) => (
                      <SettingsChoiceRow
                        key={choice.mode}
                        label={m(choice.label)}
                        description={m(choice.description)}
                        selected={wsurf.access === choice.mode}
                        separated={index > 0}
                        disabled={disabledFor("wsurfPreviewHost.access")}
                        onPress={() => write({ wsurfPreviewHost: { access: choice.mode } })}
                      />
                    ))}
                  </SettingsSection>
                ) : null}
                <AutoSettleSettingsRows write={write} pending={pendingWrites > 0} />
                {projectContextPolicyState !== null ? (
                  <ProjectContextPolicySection
                    scopeKey={`${selectedProjectKey ?? "none"}|${projectContextPolicyScopeMembersKey}|${targetsKey}`}
                    state={projectContextPolicyState}
                    warningCheckouts={projectContextPolicyWarningCheckouts}
                    disabled={disabled}
                    readOnly={!canWriteSettings}
                    onSave={writeProjectContextPolicy}
                    onSelectCheckout={selectProjectCheckout}
                  />
                ) : null}
                {reference !== null &&
                displayTargets.some(
                  (target) =>
                    target.environment.serverConfig.environment.capabilities.activePrompts ===
                      true ||
                    target.environment.serverConfig.environment.capabilities.skillInventory ===
                      true,
                ) ? (
                  <ThreadsSkillsSummaryRow
                    targets={displayTargets}
                    projectSelected={projectSelected}
                    onManage={(params) => navigation.navigate("Skills", params)}
                  />
                ) : null}
              </>
            ) : null}

            {props.page === "source-control" ? (
              <>
                <SourceControlProvidersSection
                  environments={mobileSettingsTargetEnvironments(selectedTargets, targets)}
                  canWrite={(environmentId) => writableEnvironments.has(environmentId)}
                  showProviders={!projectSelected}
                />
                {projectSelected ? null : <IssueTrackerSection environments={selectedTargets} />}
                <SettingsSection title={gt("Pull requests")}>
                  <SettingsSwitchRow
                    icon={PullRequestGlyph.merged}
                    label={gt("Remove agent credits when merging")}
                    subtitle={managedSubtitle(
                      "removeAgentCreditsOnMerge",
                      gt(
                        "Remove recognized agent credits from merge and squash messages on hosts that support it, keeping human co-authors. Includes auto-merge. Excludes merge queues, stack merges, and existing commits.",
                      ),
                    )}
                    value={uniform("removeAgentCreditsOnMerge")}
                    disabled={disabledFor("removeAgentCreditsOnMerge")}
                    onValueChange={(value) => write({ removeAgentCreditsOnMerge: value })}
                  />
                </SettingsSection>
                <SettingsSection title={gt("Default branch")}>
                  <SettingsSwitchRow
                    icon="arrow.down.circle"
                    label={gt("Automatically pull")}
                    subtitle={managedSubtitle(
                      "defaultAutoPull",
                      gt("Keep the default branch current when there are no local changes."),
                    )}
                    value={uniform("defaultAutoPull")}
                    disabled={disabledFor("defaultAutoPull")}
                    onValueChange={(value) => write({ defaultAutoPull: value })}
                  />
                </SettingsSection>
                <SettingsSection title={gt("Clones")}>
                  <SettingsSwitchRow
                    icon="folder"
                    label={gt("Clone into host folders")}
                    subtitle={gt("Clones go to {path} under the Add project folder, like {tool}.", {
                      path: "github.com/owner/repo",
                      tool: "ghq",
                    })}
                    value={uniform("ghqCloneLayout")}
                    disabled={disabledFor("ghqCloneLayout")}
                    onValueChange={(value) => write({ ghqCloneLayout: value })}
                  />
                </SettingsSection>
              </>
            ) : null}

            {props.page === "worktrees" ? (
              <>
                <SettingsSection title={gt("New worktrees")}>
                  <SettingsSwitchRow
                    icon="arrow.triangle.branch"
                    label={gt("Start from remote")}
                    subtitle={managedSubtitle(
                      "newWorktreesStartFromOrigin",
                      gt(
                        "Uses the latest commit of the base branch’s tracked remote branch, even if its name differs. Otherwise uses the same-named branch on origin. Uses your local branch if that remote branch is missing.",
                      ),
                    )}
                    value={uniform("newWorktreesStartFromOrigin")}
                    disabled={disabledFor("newWorktreesStartFromOrigin")}
                    onValueChange={(value) => write({ newWorktreesStartFromOrigin: value })}
                  />
                </SettingsSection>
                <SettingsSection
                  title={gt("Worktree submodules")}
                  footer={managed("worktreeSubmodules")}
                  trailing={
                    pendingWrites === 0 && isMixed("worktreeSubmodules") ? (
                      <MixedValuesLabel projectSelected={projectSelected} />
                    ) : null
                  }
                >
                  {SUBMODULE_CHOICES.filter(
                    (choice) => choice.mode !== null || !projectSelected,
                  ).map((choice, index) => (
                    <SettingsChoiceRow
                      key={choice.mode ?? "inherit"}
                      label={m(choice.label)}
                      description={m(choice.description)}
                      selected={
                        !isMixed("worktreeSubmodules") &&
                        uniform("worktreeSubmodules") === choice.mode
                      }
                      separated={index > 0}
                      disabled={disabledFor("worktreeSubmodules")}
                      onPress={() => write({ worktreeSubmodules: choice.mode })}
                    />
                  ))}
                </SettingsSection>
                <BranchNamingSettings
                  key={targetsKey}
                  mode={uniform("branchNamingMode")}
                  prefix={uniform("branchNamePrefix")}
                  instructions={uniform("branchNameInstructions")}
                  disabled={{
                    mode: disabledFor("branchNamingMode"),
                    prefix: disabledFor("branchNamePrefix"),
                    instructions: disabledFor("branchNameInstructions"),
                  }}
                  onChange={write}
                />
              </>
            ) : null}

            {props.page === "maintenance" ? (
              <>
                {!projectSelected ? (
                  <DatabaseStorageNotice
                    targets={selectedTargets.filter(
                      (target) =>
                        target.serverConfig.environment.capabilities.databaseStorage === true,
                    )}
                  />
                ) : null}
                {!projectSelected ? (
                  <SettingsSection title={gt("Manage environments")}>
                    {selectedTargets.map((target) => (
                      <SettingsRow
                        key={target.environmentId}
                        icon="server.rack"
                        label={target.label}
                        value={gt("Server and provider updates")}
                        onPress={() =>
                          navigation.navigate("SettingsEnvironmentDetail", {
                            environmentId: target.environmentId,
                          })
                        }
                      />
                    ))}
                  </SettingsSection>
                ) : null}
                <SettingsSection title={gt("Updates")}>
                  <SettingsSwitchRow
                    icon="arrow.clockwise"
                    label={gt("Check provider updates")}
                    subtitle={managedSubtitle(
                      "enableProviderUpdateChecks",
                      projectSelected
                        ? gt("Environment-wide setting. Select All projects to change it.")
                        : gt(
                            "Check installed provider CLIs for newer versions and fetch model catalog updates. When off, new models may not appear.",
                          ),
                    )}
                    value={uniform("enableProviderUpdateChecks")}
                    disabled={disabledFor("enableProviderUpdateChecks")}
                    onValueChange={(value) => write({ enableProviderUpdateChecks: value })}
                  />
                  <View className="border-t border-border-subtle">
                    <SettingsSwitchRow
                      icon="arrow.uturn.forward"
                      label={gt("Continue after restart")}
                      subtitle={managedSubtitle(
                        "continueThreadsAfterServerUpdate",
                        gt("Resume interrupted threads after an update or restart."),
                      )}
                      value={uniform("continueThreadsAfterServerUpdate")}
                      disabled={disabledFor("continueThreadsAfterServerUpdate")}
                      onValueChange={(value) => write({ continueThreadsAfterServerUpdate: value })}
                    />
                  </View>
                  <View className="border-t border-border-subtle">
                    <SettingsSwitchRow
                      icon="bolt.circle"
                      label={gt("Keep awake while agents work")}
                      subtitle={managedSubtitle(
                        "keepAwakeWhileAgentsWork",
                        projectSelected
                          ? gt("Environment-wide setting. Select All projects to change it.")
                          : gt(
                              "Stop the computer from sleeping while agents work. Closing a laptop lid still sleeps it.",
                            ),
                      )}
                      value={uniform("keepAwakeWhileAgentsWork")}
                      disabled={disabledFor("keepAwakeWhileAgentsWork")}
                      onValueChange={(value) => write({ keepAwakeWhileAgentsWork: value })}
                    />
                  </View>
                </SettingsSection>
              </>
            ) : null}
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function summarizeScopedSkillsDefaults(
  targets: readonly ScopedMobileSettingsTarget[],
  projectSelected: boolean,
) {
  const paused = targets.some(
    (target) => !target.environment.serverConfig.settings.activePromptsEnabled,
  );
  const first = targets[0];
  if (!first) return { kind: "off", paused } as const;
  const uniqueEnvironments = new Set(targets.map((target) => target.environment.environmentId));
  if (uniqueEnvironments.size === 1) {
    const projectIds = projectSelected
      ? targets.flatMap((target) => (target.projectId === null ? [] : [target.projectId]))
      : undefined;
    return summarizeSkillsDefaults(first.environment.serverConfig.settings, projectIds);
  }
  const baseline = first.settings.defaultActivePromptSkills;
  const mixed = targets.some((target) => {
    const list = target.settings.defaultActivePromptSkills;
    return list.length !== baseline.length || list.some((name, index) => name !== baseline[index]);
  });
  if (mixed) return { kind: "mixed", paused } as const;
  return baseline.length === 0
    ? ({ kind: "off", paused } as const)
    : ({ kind: "count", count: baseline.length, paused } as const);
}

function ThreadsSkillsSummaryRow(props: {
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly projectSelected: boolean;
  readonly onManage: (params: {
    readonly environmentId: ScopedMobileSettingsTarget["environment"]["environmentId"];
    readonly savedThreadId: null;
    readonly draftProjectId: ScopedMobileSettingsTarget["projectId"];
    readonly isScratch: false;
    readonly requestedTab: "project" | "environment";
    readonly groupProjectIds?: readonly NonNullable<ScopedMobileSettingsTarget["projectId"]>[];
  }) => void;
}) {
  const gt = useGT();
  const reference = props.targets[0];
  if (!reference) return null;
  const summary = summarizeScopedSkillsDefaults(props.targets, props.projectSelected);
  const uniqueEnvs = new Set(props.targets.map((target) => target.environment.environmentId));
  const summaryText =
    summary.kind === "mixed"
      ? summary.paused
        ? gt("Mixed · Paused")
        : gt("Mixed")
      : summary.kind === "count"
        ? summary.paused
          ? gt("{count, plural, one {{count} skill} other {{count} skills}} · Paused", {
              count: summary.count,
            })
          : gt("{count, plural, one {{count} skill} other {{count} skills}}", {
              count: summary.count,
            })
        : summary.paused
          ? gt("Off · Paused")
          : gt("Off");
  const canOpen = uniqueEnvs.size === 1;
  const groupProjectIds =
    props.projectSelected && props.targets.length > 1
      ? props.targets.flatMap((target) => (target.projectId === null ? [] : [target.projectId]))
      : undefined;

  return (
    <SettingsSection title={gt("Active prompts")}>
      <SettingsRow
        icon="pin"
        label={gt("Default active prompts")}
        disabled={!canOpen}
        value={
          canOpen
            ? summaryText
            : gt("{summary} · Select one environment to manage.", { summary: summaryText })
        }
        onPress={() =>
          props.onManage({
            environmentId: reference.environment.environmentId,
            savedThreadId: null,
            draftProjectId: groupProjectIds ? null : reference.projectId,
            isScratch: false,
            requestedTab: props.projectSelected ? "project" : "environment",
            ...(groupProjectIds ? { groupProjectIds } : {}),
          })
        }
      />
    </SettingsSection>
  );
}

function MixedValuesLabel(props: { readonly projectSelected: boolean }) {
  const gt = useGT();
  return (
    <Text
      accessibilityLabel={
        props.projectSelected
          ? gt("Selected project checkouts use different values")
          : gt("Selected environments use different values")
      }
      className="px-2 text-sm text-foreground-muted android:px-4"
    >
      <T>Mixed</T>
    </Text>
  );
}

/** Locked settings are refused when saved; say so before the user tries. */
function ManagedPolicyNotice(props: { readonly targets: readonly ScopedMobileSettingsTarget[] }) {
  const organizations = [
    ...new Set(
      props.targets.flatMap((target) => {
        const policy = target.environment.serverConfig.managedPolicy;
        return policy !== undefined && policy.lockedSettings.length > 0
          ? [policy.organization]
          : [];
      }),
    ),
  ];
  if (organizations.length === 0) return null;
  return (
    <Text className="px-2 text-sm text-foreground-muted android:px-4">
      <T>
        Some settings are managed by <Var>{organizations.join(", ")}</Var> and cannot be changed
        here.
      </T>
    </Text>
  );
}
