import { useAtomMount } from "@effect/atom-react";
import {
  type ActivePromptReadSkillResult,
  type ActivePromptSkillScope,
  activePromptSkillCreationRoots,
  activePromptSkillSlug,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
  MAX_ACTIVE_PROMPT_SKILLS,
  type ProjectId,
  type ProviderInstanceId,
  type ServerSettingsPatch,
  type ThreadId,
} from "@t3tools/contracts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  activePromptChoices,
  resolveActivePromptsManagerProviders,
  resolveEffectiveActivePrompts,
  resolveProviderSkillsForCwd,
  toggleActivePrompt,
  type ActivePromptChoice,
} from "@t3tools/client-runtime/providerSkills";
import { clearProjectSettingsOverrides } from "@t3tools/shared/projectSettings";
import type { MenuAction } from "@react-native-menu/menu";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Menu } from "../../components/ui/Menu";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { useServerConfigs } from "../../state/entities";
import { providerWorkspaceSnapshotRefresh } from "../../state/provider-workspace-snapshot-refresh";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

export type MobileActivePromptsScope = "thread" | "project" | "environment";

const IDLE_SCAN = Atom.make(null);

export interface ThreadActivePromptsSheetProps {
  readonly environmentId: EnvironmentId;
  readonly threadId?: ThreadId | undefined;
  readonly threadPins?: ReadonlyArray<string> | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly projectName?: string | undefined;
  /** Names the one environment a Settings manager changes. */
  readonly environmentLabel?: string | undefined;
  readonly cwd: string | null;
  /** A thread's provider. Without one, the sheet opens on the project's default provider. */
  readonly instanceId?: ProviderInstanceId | undefined;
  /** The provider new threads in this scope start with, as Settings resolves it. */
  readonly defaultInstanceId?: ProviderInstanceId | undefined;
  readonly initialScope?: MobileActivePromptsScope | undefined;
  readonly onClose: () => void;
}

export function ThreadActivePromptsSheet(props: ThreadActivePromptsSheetProps) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const config = useServerConfigs().get(props.environmentId);
  const serverSettings = config?.settings;
  const canManageCapability = config?.environment.capabilities.activePromptsManage === true;
  const providers = config?.providers ?? [];
  const [chosenInstanceId, setChosenInstanceId] = useState<ProviderInstanceId | undefined>(
    props.defaultInstanceId,
  );
  const { available: availableProviders, provider } = resolveActivePromptsManagerProviders({
    threadInstanceId: props.instanceId,
    chosenInstanceId,
    providers,
    serverSettings,
    projectId: props.projectId ?? null,
  });
  const resolvedInstanceId = provider?.instanceId;
  const providerLabel = (candidate: (typeof providers)[number]) =>
    candidate.displayName ?? candidate.instanceId;
  const creationRoots = activePromptSkillCreationRoots(provider?.driver);

  useAtomMount(
    props.cwd !== null && resolvedInstanceId !== undefined
      ? providerWorkspaceSnapshotRefresh({
          environmentId: props.environmentId,
          instanceId: resolvedInstanceId,
          cwd: props.cwd,
        })
      : IDLE_SCAN,
  );

  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const canWriteSettings = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const canReadFiles = useEnvironmentScope(props.environmentId, AuthFilesystemReadScope);
  const canWriteFiles = useEnvironmentScope(props.environmentId, AuthFilesystemWriteScope);

  const setActivePrompts = useAtomCommand(threadEnvironment.setActivePrompts, {
    label: "active prompts",
    reportFailure: true,
  });
  const updateServerSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "active prompts defaults",
    reportFailure: true,
  });
  const readSkill = useAtomCommand(serverEnvironment.readActivePromptSkill, {
    label: "read active prompt",
    reportFailure: false,
  });
  const writeSkill = useAtomCommand(serverEnvironment.writeActivePromptSkill, {
    label: "save active prompt",
    reportFailure: false,
  });
  const createSkill = useAtomCommand(serverEnvironment.createActivePromptSkill, {
    label: "create active prompt",
    reportFailure: false,
  });
  const deleteSkill = useAtomCommand(serverEnvironment.deleteActivePromptSkill, {
    label: "delete active prompt",
    reportFailure: false,
  });

  const availableScopes: ReadonlyArray<MobileActivePromptsScope> = [
    ...(props.threadId ? (["thread"] as const) : []),
    ...(canManageCapability && props.projectId ? (["project"] as const) : []),
    ...(canManageCapability ? (["environment"] as const) : []),
  ];

  const initialScope: MobileActivePromptsScope =
    props.initialScope && availableScopes.includes(props.initialScope)
      ? props.initialScope
      : (availableScopes[0] ?? "thread");

  const [activeScope, setActiveScope] = useState<MobileActivePromptsScope>(initialScope);
  const [view, setView] = useState<"list" | "detail" | "create">("list");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [detail, setDetail] = useState<ActivePromptReadSkillResult | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const [editDraft, setEditDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const [newName, setNewName] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [newBody, setNewBody] = useState("");
  const [newScope, setNewScope] = useState<ActivePromptSkillScope>(props.cwd ? "project" : "user");
  const [activateOnCreate, setActivateOnCreate] = useState(true);

  const readRequestRef = useRef(0);

  const effectiveState = resolveEffectiveActivePrompts({
    threadPins: props.threadPins,
    serverSettings,
    projectId: props.projectId ?? null,
  });

  const providerSkills = provider ? resolveProviderSkillsForCwd(provider, props.cwd) : [];

  const currentScopePins =
    activeScope === "thread"
      ? effectiveState.effective
      : activeScope === "project"
        ? effectiveState.inheritedDefaults
        : effectiveState.environmentDefaults;

  const choices = activePromptChoices(currentScopePins, providerSkills);

  const normalizedSearchQuery = searchQuery.trim().toLowerCase();
  const filteredChoices = normalizedSearchQuery
    ? choices.filter(
        (choice) =>
          choice.name.toLowerCase().includes(normalizedSearchQuery) ||
          (choice.description?.toLowerCase().includes(normalizedSearchQuery) ?? false),
      )
    : choices;

  const activeChoices = filteredChoices.filter((c) => c.pinned);
  const inactiveChoices = filteredChoices.filter((c) => !c.pinned);

  const selectedChoice: ActivePromptChoice | null =
    choices.find((c) => c.name === selectedName) ?? null;

  const openDetail = (skillName: string) => {
    setSelectedName(skillName);
    setView("detail");
    setActionError(null);
    setConfirmDelete(false);
    setEditing(false);
    setDetailError(null);
    if (!canManageCapability || !canReadFiles || !resolvedInstanceId) {
      setDetail(null);
      setDetailLoading(false);
      return;
    }
    const requestId = ++readRequestRef.current;
    setDetail(null);
    setDetailLoading(true);
    void readSkill({
      environmentId: props.environmentId,
      input: {
        instanceId: resolvedInstanceId,
        cwd: props.cwd,
        skillName,
      },
    }).then((result) => {
      if (readRequestRef.current !== requestId) return;
      if (result._tag === "Success") {
        setDetail(result.value);
        setEditDraft(result.value.rawContent ?? "");
      } else {
        setDetail(null);
        setDetailError(thrownErrorMessage(result.cause));
      }
      setDetailLoading(false);
    });
  };

  const canEditCurrentScope =
    activeScope === "thread" ? canOperate && props.threadId !== undefined : canWriteSettings;

  const saveScopePins = (nextSkillNames: ReadonlyArray<string>) => {
    if (nextSkillNames.length > MAX_ACTIVE_PROMPT_SKILLS) {
      setActionError(
        gt("You can enable up to {max} active prompts at once.", {
          max: MAX_ACTIVE_PROMPT_SKILLS,
        }),
      );
      return;
    }
    setActionError(null);
    if (activeScope === "thread") {
      if (!props.threadId) return;
      void setActivePrompts({
        environmentId: props.environmentId,
        input: { threadId: props.threadId, skillNames: nextSkillNames },
      });
      return;
    }
    if (!serverSettings) return;
    if (activeScope === "project" && props.projectId) {
      const existing = serverSettings.projectSettingsOverrides[props.projectId] ?? {};
      const patch: ServerSettingsPatch = {
        projectSettingsOverrides: {
          [props.projectId]: { ...existing, defaultActivePromptSkills: [...nextSkillNames] },
        },
      };
      void updateServerSettings({ environmentId: props.environmentId, input: { patch } });
      return;
    }
    if (activeScope === "environment") {
      const patch: ServerSettingsPatch = { defaultActivePromptSkills: [...nextSkillNames] };
      void updateServerSettings({ environmentId: props.environmentId, input: { patch } });
    }
  };

  const resetCurrentScope = () => {
    if (activeScope === "thread" && props.threadId) {
      void setActivePrompts({
        environmentId: props.environmentId,
        input: { threadId: props.threadId, skillNames: null },
      });
      return;
    }
    if (activeScope === "project" && props.projectId && serverSettings) {
      const cleared = clearProjectSettingsOverrides(serverSettings, props.projectId, [
        "defaultActivePromptSkills",
      ]);
      const patch: ServerSettingsPatch = {
        projectSettingsOverrides: { [props.projectId]: cleared },
      };
      void updateServerSettings({ environmentId: props.environmentId, input: { patch } });
    }
  };

  const handleSaveEdit = async () => {
    if (!selectedChoice || !resolvedInstanceId || !detail?.editable) return;
    setBusy(true);
    setActionError(null);
    const result = await writeSkill({
      environmentId: props.environmentId,
      input: {
        instanceId: resolvedInstanceId,
        cwd: props.cwd,
        skillName: selectedChoice.name,
        expectedRevision: detail.revision ?? "",
        content: editDraft,
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              filePath: result.value.filePath,
              rawContent: editDraft,
              body: result.value.body,
              revision: result.value.revision,
            }
          : prev,
      );
      setEditing(false);
    } else {
      setActionError(thrownErrorMessage(result.cause));
    }
  };

  const handleCreate = async () => {
    const trimmedName = newName.trim();
    if (!trimmedName || !resolvedInstanceId) return;
    setBusy(true);
    setActionError(null);
    const result = await createSkill({
      environmentId: props.environmentId,
      input: {
        instanceId: resolvedInstanceId,
        cwd: props.cwd,
        scope: newScope,
        name: trimmedName,
        ...(newDescription.trim() ? { description: newDescription.trim() } : {}),
        body: newBody,
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      // A pin applies only to a name the provider lists, so enable only what it found.
      if (activateOnCreate && canEditCurrentScope && result.value.discovered) {
        const next = currentScopePins.includes(result.value.name)
          ? currentScopePins
          : [...currentScopePins, result.value.name];
        saveScopePins(next);
      }
      setNotice(
        result.value.discovered
          ? null
          : gt(
              "The provider does not list {name} yet, so it was not enabled. Refresh, then turn it on.",
              { name: result.value.name },
            ),
      );
      setNewName("");
      setNewDescription("");
      setNewBody("");
      openDetail(result.value.name);
    } else {
      setActionError(thrownErrorMessage(result.cause));
    }
  };

  const handleDelete = async () => {
    if (!selectedChoice || !resolvedInstanceId) return;
    setBusy(true);
    setActionError(null);
    const result = await deleteSkill({
      environmentId: props.environmentId,
      input: {
        instanceId: resolvedInstanceId,
        cwd: props.cwd,
        skillName: selectedChoice.name,
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      if (selectedChoice.pinned && canEditCurrentScope) {
        saveScopePins(toggleActivePrompt(currentScopePins, selectedChoice.name));
      }
      setConfirmDelete(false);
      setSelectedName(null);
      setDetail(null);
      setView("list");
    } else {
      setActionError(thrownErrorMessage(result.cause));
    }
  };

  const hasScopeOverride =
    (activeScope === "thread" && effectiveState.hasThreadOverride && canManageCapability) ||
    (activeScope === "project" && effectiveState.projectOverride !== undefined);

  const activeCount = currentScopePins.length;

  const sheetTitle =
    view === "create"
      ? gt("New prompt skill")
      : view === "detail" && selectedChoice
        ? selectedChoice.name
        : gt("Active prompts");

  const renderRow = (choice: ActivePromptChoice) => (
    <View
      key={choice.name}
      className="flex-row items-center gap-3 rounded-xl border border-border bg-card px-3.5 py-2.5"
    >
      <Pressable
        accessibilityRole="button"
        className="min-w-0 flex-1 gap-0.5"
        onPress={() => openDetail(choice.name)}
      >
        <View className="flex-row items-center gap-2">
          <Text className="text-sm font-medium text-foreground" numberOfLines={1}>
            {choice.name}
          </Text>
          {!choice.available ? (
            <Text className="text-xs font-medium text-warning-foreground">{gt("Missing")}</Text>
          ) : null}
        </View>
        {choice.description ? (
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {choice.description}
          </Text>
        ) : (
          <Text className="text-xs text-foreground-muted">{gt("Tap to view content")}</Text>
        )}
      </Pressable>
      <ThemedSwitch
        value={choice.pinned}
        disabled={!canEditCurrentScope}
        onValueChange={() => saveScopePins(toggleActivePrompt(currentScopePins, choice.name))}
      />
    </View>
  );

  return (
    <Sheet title={sheetTitle} onClose={props.onClose} dismissDisabled={busy}>
      <ScrollView
        className="flex-1 bg-sheet-solid"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 p-4"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        {actionError ? (
          <View className="rounded-xl border border-destructive/40 bg-destructive/10 p-3">
            <Text className="text-xs text-destructive-foreground">{actionError}</Text>
          </View>
        ) : null}
        {notice ? (
          <View className="rounded-xl border border-border bg-card p-3">
            <Text className="text-xs text-foreground-muted">{notice}</Text>
          </View>
        ) : null}

        {view === "list" ? (
          <>
            {availableScopes.length > 1 ? (
              <SegmentedControl
                size="compact"
                selected={activeScope}
                onSelect={setActiveScope}
                options={availableScopes.map((scope) => ({
                  value: scope,
                  label:
                    scope === "thread"
                      ? gt("Thread ({count})", { count: effectiveState.effective.length })
                      : scope === "project"
                        ? gt("Project ({count})", {
                            count: effectiveState.inheritedDefaults.length,
                          })
                        : gt("Env ({count})", { count: effectiveState.environmentDefaults.length }),
                }))}
              />
            ) : null}

            <View className="gap-1 px-1">
              {props.instanceId === undefined && availableProviders.length > 1 && provider ? (
                <Menu
                  accessible
                  accessibilityRole="button"
                  accessibilityLabel={gt("Provider: {provider}", {
                    provider: providerLabel(provider),
                  })}
                  title={gt("Provider")}
                  actions={availableProviders.map((candidate): MenuAction => ({
                    id: candidate.instanceId,
                    title: providerLabel(candidate),
                    state: candidate.instanceId === provider.instanceId ? "on" : undefined,
                  }))}
                  onPressAction={({ nativeEvent }) => {
                    const next = availableProviders.find(
                      (candidate) => candidate.instanceId === nativeEvent.event,
                    );
                    if (next !== undefined) setChosenInstanceId(next.instanceId);
                  }}
                >
                  <Pressable className="active:opacity-70">
                    <Text className="text-sm font-medium text-foreground">
                      {gt("Provider: {provider}", { provider: providerLabel(provider) })}
                    </Text>
                  </Pressable>
                </Menu>
              ) : provider ? (
                <Text className="text-sm font-medium text-foreground">
                  {gt("Provider: {provider}", { provider: providerLabel(provider) })}
                </Text>
              ) : null}
              {[props.environmentLabel, props.projectName, props.cwd].some(Boolean) ? (
                <Text className="text-xs text-foreground-muted" numberOfLines={2}>
                  {[props.environmentLabel, props.projectName, props.cwd]
                    .filter((part) => part !== undefined && part !== null && part !== "")
                    .join(" · ")}
                </Text>
              ) : null}
              {canManageCapability && canWriteFiles && provider && creationRoots === null ? (
                <Text className="text-xs text-foreground-muted">
                  {gt(
                    "T3 Code can list and enable this provider's skills, but cannot create new ones for it.",
                  )}
                </Text>
              ) : null}
            </View>

            <View className="gap-2 rounded-xl border border-border bg-card p-3.5">
              <View className="flex-row items-center justify-between gap-2">
                <Text className="text-sm font-semibold text-foreground">
                  {activeCount > 0 ? gt("{count} ON", { count: activeCount }) : gt("OFF")}
                </Text>
                <View className="flex-row items-center gap-2">
                  {hasScopeOverride && canEditCurrentScope ? (
                    <Button
                      size="compact"
                      tone="text"
                      label={gt("Reset")}
                      onPress={resetCurrentScope}
                    />
                  ) : null}
                  {canManageCapability && canWriteFiles && creationRoots !== null ? (
                    <Button
                      size="compact"
                      tone="secondary"
                      label={gt("New")}
                      onPress={() => {
                        setNewScope(props.cwd ? "project" : "user");
                        setActionError(null);
                        setNotice(null);
                        setView("create");
                      }}
                    />
                  ) : null}
                </View>
              </View>
              <Text className="text-xs text-foreground-muted">
                {activeScope === "thread"
                  ? effectiveState.source === "thread"
                    ? gt(
                        "Custom for this thread. Tap a prompt to inspect or edit its instructions.",
                      )
                    : effectiveState.source === "project"
                      ? gt("Inherited from project defaults.")
                      : effectiveState.source === "environment"
                        ? gt("Inherited from environment defaults.")
                        : gt(
                            "No prompts enabled. Flip a switch to apply instructions to every turn.",
                          )
                  : activeScope === "project"
                    ? effectiveState.projectOverride !== undefined
                      ? gt("Overridden for {project}.", {
                          project: props.projectName ?? gt("this project"),
                        })
                      : gt("Inheriting from environment defaults.")
                    : gt("Inherited by all threads on this environment unless overridden.")}
              </Text>
            </View>

            <TextInput
              value={searchQuery}
              onChangeText={setSearchQuery}
              placeholder={gt("Filter prompts…")}
              className="rounded-xl border border-border bg-card px-3.5 py-2.5 text-sm text-foreground"
            />

            <View className="gap-2">
              <View className="flex-row items-center justify-between px-1">
                <Text className="text-xs font-semibold uppercase text-foreground-muted">
                  {gt("Active ({count})", { count: activeChoices.length })}
                </Text>
                {activeCount > 0 && canEditCurrentScope ? (
                  <Pressable onPress={() => saveScopePins([])}>
                    <Text className="text-xs font-medium text-foreground-muted">
                      {gt("Turn all off")}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              {activeChoices.length === 0 ? (
                <Text className="px-1 text-xs text-foreground-muted">{gt("None enabled.")}</Text>
              ) : (
                activeChoices.map(renderRow)
              )}
            </View>

            <View className="gap-2">
              <Text className="px-1 text-xs font-semibold uppercase text-foreground-muted">
                {gt("Available ({count})", { count: inactiveChoices.length })}
              </Text>
              {inactiveChoices.length === 0 ? (
                <Text className="px-1 text-xs text-foreground-muted">
                  {choices.length === 0
                    ? gt("This provider lists no skills here yet.")
                    : gt("All available skills are enabled.")}
                </Text>
              ) : (
                inactiveChoices.map(renderRow)
              )}
            </View>
          </>
        ) : view === "create" ? (
          <View className="gap-3.5">
            <Button
              size="compact"
              tone="text"
              label={gt("Back to list")}
              onPress={() => setView("list")}
            />

            <View className="gap-1.5">
              <Text className="text-xs font-medium text-foreground-muted">{gt("Name")}</Text>
              <TextInput
                value={newName}
                onChangeText={setNewName}
                placeholder={gt("e.g. code-review")}
                className="rounded-xl border border-border bg-card px-3.5 py-2.5 text-sm text-foreground"
              />
              {creationRoots !== null && activePromptSkillSlug(newName) !== null ? (
                <Text className="font-mono text-xs text-foreground-muted">
                  {newScope === "project"
                    ? `${creationRoots.project}/${activePromptSkillSlug(newName)}/SKILL.md`
                    : `~/${creationRoots.user}/${activePromptSkillSlug(newName)}/SKILL.md`}
                </Text>
              ) : null}
            </View>

            <View className="gap-1.5">
              <Text className="text-xs font-medium text-foreground-muted">
                {gt("Save location")}
              </Text>
              <SegmentedControl
                size="compact"
                selected={newScope}
                onSelect={(val) => {
                  if (val === "project" && !props.cwd) return;
                  setNewScope(val);
                }}
                options={[
                  ...(props.cwd ? [{ value: "project" as const, label: gt("Project") }] : []),
                  { value: "user" as const, label: gt("Personal") },
                ]}
              />
            </View>

            <View className="gap-1.5">
              <Text className="text-xs font-medium text-foreground-muted">
                {gt("Short description (optional)")}
              </Text>
              <TextInput
                value={newDescription}
                onChangeText={setNewDescription}
                placeholder={gt("Shown in the prompt list")}
                className="rounded-xl border border-border bg-card px-3.5 py-2.5 text-sm text-foreground"
              />
            </View>

            <View className="gap-1.5">
              <Text className="text-xs font-medium text-foreground-muted">
                {gt("Instructions (Markdown)")}
              </Text>
              <TextInput
                value={newBody}
                onChangeText={setNewBody}
                multiline
                textAlignVertical="top"
                placeholder={gt("Write the standing instructions the agent should follow…")}
                className="min-h-40 rounded-xl border border-border bg-card p-3.5 font-mono text-xs text-foreground"
              />
            </View>

            {canEditCurrentScope ? (
              <View className="flex-row items-center justify-between rounded-xl border border-border bg-card px-3.5 py-2.5">
                <Text className="text-sm text-foreground">{gt("Enable right away")}</Text>
                <ThemedSwitch value={activateOnCreate} onValueChange={setActivateOnCreate} />
              </View>
            ) : null}

            <Button
              tone="primary"
              fullWidth
              loading={busy}
              disabled={busy || !newName.trim()}
              label={busy ? gt("Creating…") : gt("Create prompt")}
              onPress={() => void handleCreate()}
            />
          </View>
        ) : selectedChoice ? (
          <View className="gap-3.5">
            <View className="flex-row items-center justify-between gap-2">
              <Button
                size="compact"
                tone="text"
                label={gt("Back to list")}
                onPress={() => setView("list")}
              />
              <View className="flex-row items-center gap-2">
                <Text className="text-xs font-semibold text-foreground-muted">
                  {selectedChoice.pinned ? gt("ON") : gt("OFF")}
                </Text>
                <ThemedSwitch
                  value={selectedChoice.pinned}
                  disabled={!canEditCurrentScope}
                  onValueChange={() =>
                    saveScopePins(toggleActivePrompt(currentScopePins, selectedChoice.name))
                  }
                />
              </View>
            </View>

            {detail?.filePath || selectedChoice.path ? (
              <Text className="font-mono text-xs text-foreground-muted" selectable>
                {detail?.filePath ?? selectedChoice.path}
              </Text>
            ) : null}

            {detail?.editable && canWriteFiles ? (
              <View className="flex-row flex-wrap items-center gap-2">
                {editing ? (
                  <>
                    <Button
                      size="compact"
                      tone="primary"
                      loading={busy}
                      disabled={busy}
                      label={busy ? gt("Saving…") : gt("Save")}
                      onPress={() => void handleSaveEdit()}
                    />
                    <Button
                      size="compact"
                      tone="secondary"
                      disabled={busy}
                      label={gt("Discard")}
                      onPress={() => {
                        setEditDraft(detail.rawContent ?? "");
                        setEditing(false);
                      }}
                    />
                  </>
                ) : (
                  <>
                    <Button
                      size="compact"
                      tone="secondary"
                      label={gt("Edit")}
                      onPress={() => {
                        setEditDraft(detail.rawContent ?? "");
                        setEditing(true);
                      }}
                    />
                    {detail.deletable ? (
                      <Button
                        size="compact"
                        tone="danger"
                        label={gt("Delete")}
                        onPress={() => setConfirmDelete((prev) => !prev)}
                      />
                    ) : null}
                  </>
                )}
              </View>
            ) : null}

            {confirmDelete && detail?.filePath ? (
              <View className="gap-2 rounded-xl border border-destructive/40 bg-destructive/10 p-3">
                <Text className="text-xs text-destructive-foreground">
                  {gt("Delete {path}?", { path: detail.filePath })}
                </Text>
                <View className="flex-row gap-2">
                  <Button
                    size="compact"
                    tone="danger"
                    loading={busy}
                    disabled={busy}
                    label={gt("Confirm delete")}
                    onPress={() => void handleDelete()}
                  />
                  <Button
                    size="compact"
                    tone="secondary"
                    disabled={busy}
                    label={gt("Cancel")}
                    onPress={() => setConfirmDelete(false)}
                  />
                </View>
              </View>
            ) : null}

            {detailLoading ? (
              <View className="items-center py-8">
                <ActivityIndicator />
              </View>
            ) : detailError ? (
              <Text className="text-xs text-destructive-foreground">{detailError}</Text>
            ) : editing && detail?.editable ? (
              <TextInput
                value={editDraft}
                onChangeText={setEditDraft}
                multiline
                textAlignVertical="top"
                className="min-h-64 rounded-xl border border-border bg-card p-3.5 font-mono text-xs text-foreground"
              />
            ) : detail?.unavailableReason === "missing" ? (
              <Text className="text-sm text-warning-foreground">
                {gt(
                  "This skill is missing or disabled for this provider and will be skipped until it returns.",
                )}
              </Text>
            ) : detail?.unavailableReason === "virtual" ? (
              <Text className="text-sm text-foreground-muted">
                {gt(
                  "This skill has no local file T3 Code can read. The provider loads its instructions itself.",
                )}
              </Text>
            ) : detail?.unavailableReason === "unreadable" ? (
              <Text className="text-sm text-destructive-foreground">
                {gt("Could not read this skill's file on disk.")}
              </Text>
            ) : detail ? (
              <View className="gap-2">
                {detail.truncated ? (
                  <Text className="text-xs text-warning-foreground">
                    {gt("File exceeds the preview limit and is shown truncated (read-only).")}
                  </Text>
                ) : !detail.editable && canWriteFiles ? (
                  <Text className="text-xs text-foreground-muted">
                    {gt(
                      "Read-only here. T3 Code edits SKILL.md files in this project or your personal folders.",
                    )}
                  </Text>
                ) : null}
                {detail.rawContent !== null && detail.rawContent !== detail.body ? (
                  <Button
                    size="compact"
                    tone="text"
                    label={showRaw ? gt("Show instructions") : gt("Show raw SKILL.md")}
                    onPress={() => setShowRaw((prev) => !prev)}
                  />
                ) : null}
                <View className="rounded-xl border border-border bg-card p-3.5">
                  <Text className="font-mono text-xs text-foreground" selectable>
                    {(showRaw ? detail.rawContent : detail.body) ||
                      gt("This prompt file has no instructions body yet.")}
                  </Text>
                </View>
              </View>
            ) : selectedChoice.description ? (
              <Text className="text-sm text-foreground-muted">{selectedChoice.description}</Text>
            ) : null}
          </View>
        ) : null}
      </ScrollView>
    </Sheet>
  );
}
