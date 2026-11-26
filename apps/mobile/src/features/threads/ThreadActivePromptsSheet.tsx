import {
  RegistryContext,
  useAtomMount,
  useAtomRefresh,
  useAtomSet,
  useAtomValue,
} from "@effect/atom-react";
import {
  type ActivePromptReadSkillResult,
  type ActivePromptSkillScope,
  activePromptSkillCreationRoots,
  activePromptSkillKey,
  activePromptSkillSlug,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
  MAX_ACTIVE_PROMPT_SKILLS,
  type ProjectId,
  type ProviderInstanceId,
  type ServerSettingsPatch,
  type ThreadId,
  type ThreadInstructionSection,
} from "@t3tools/contracts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  ACTIVE_PROMPT_CATALOG_REFRESH,
  activePromptCatalogProblems,
  activePromptCopyInstance,
  activePromptCopyMatchesFilePath,
  activePromptManagerChoices,
  activePromptSelectedCopy,
  activePromptSkillFileActions,
  idleActivePromptCatalog,
  isActivePromptConflict,
  localActivePromptCatalog,
  resolveActivePromptsManagerProviders,
  resolveEffectiveActivePrompts,
  summarizeActivePromptProviders,
  toggleActivePrompt,
  unpinsAfterActivePromptDelete,
  type ActivePromptCatalogChoice,
} from "@t3tools/client-runtime/providerSkills";
import { clearProjectSettingsOverrides } from "@t3tools/shared/projectSettings";
import type { MenuAction } from "@react-native-menu/menu";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useContext, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  type ScrollViewInstance,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Menu } from "../../components/ui/Menu";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { activePromptCatalog } from "../../state/active-prompt-catalog";
import { useServerConfigs } from "../../state/entities";
import { providerWorkspaceSnapshotRefresh } from "../../state/provider-workspace-snapshot-refresh";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  ThreadT3InstructionDetail,
  ThreadT3Instructions,
  useThreadInstructions,
} from "./ThreadT3Instructions";

export type MobileActivePromptsScope = "thread" | "project" | "environment";

const IDLE_SCAN = Atom.make(null);

function formatScopeLabel(scope: string | undefined, gt: ReturnType<typeof useGT>): string | null {
  switch (scope) {
    case "plugin":
      return gt("Plugin", { $context: "active prompt skill managed by its provider" });
    case "builtIn":
      return gt("Built-in", { $context: "active prompt skill managed by its provider" });
    case "project":
    case "repo":
      return gt("Project");
    case "user":
    case "personal":
      return gt("Personal");
    case "system":
      return gt("System");
    case "app":
      return gt("App");
    case "other":
      return null;
    default:
      return scope ?? null;
  }
}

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
  // Older servers list and resolve one provider's skills; the sheet then shows that provider.
  const catalogCapability = config?.environment.capabilities.activePromptsCatalog === true;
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
  const labelOf = (instanceId: ProviderInstanceId) => {
    const candidate = providers.find((entry) => entry.instanceId === instanceId);
    return candidate ? providerLabel(candidate) : instanceId;
  };
  const providersText = (instanceIds: ReadonlyArray<ProviderInstanceId>) => {
    const { shown, more } = summarizeActivePromptProviders(instanceIds, labelOf);
    return more > 0
      ? gt("{providers} +{count}", { providers: shown.join(", "), count: more })
      : shown.join(", ");
  };
  const creatableProviders = availableProviders.filter(
    (candidate) => activePromptSkillCreationRoots(candidate.driver) !== null,
  );
  const [chosenCreateInstanceId, setChosenCreateInstanceId] = useState<
    ProviderInstanceId | undefined
  >(undefined);
  // New still asks where: with the catalog, any provider T3 can create skills for.
  const createProvider = catalogCapability
    ? (creatableProviders.find((candidate) => candidate.instanceId === chosenCreateInstanceId) ??
      creatableProviders.find((candidate) => candidate.instanceId === resolvedInstanceId) ??
      creatableProviders[0])
    : provider;
  const createInstanceId = createProvider?.instanceId;
  const creationRoots = activePromptSkillCreationRoots(createProvider?.driver);

  const canListSkills = useEnvironmentScope(props.environmentId, AuthOrchestrationReadScope);
  const catalogAtom =
    catalogCapability && canListSkills
      ? activePromptCatalog({ environmentId: props.environmentId, cwd: props.cwd })
      : idleActivePromptCatalog;
  const catalogState = useAtomValue(catalogAtom);
  const atomRegistry = useContext(RegistryContext);
  const reloadCatalog = useAtomRefresh(catalogAtom);
  const writeCatalog = useAtomSet(catalogAtom);
  // The server rereads every provider's list once.
  const refreshCatalog = () => writeCatalog(ACTIVE_PROMPT_CATALOG_REFRESH);

  useAtomMount(
    !catalogCapability && props.cwd !== null && resolvedInstanceId !== undefined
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
  const { state: instructions, refresh: refreshInstructions } = useThreadInstructions({
    environmentId: props.environmentId,
    threadId: props.threadId,
    active: activeScope === "thread",
    capability: config?.environment.capabilities.threadInstructionsRead === true,
  });
  const [instructionSelection, setInstructionSelection] = useState<ThreadInstructionSection | null>(
    null,
  );
  const selectedInstruction =
    instructions.kind === "ready" &&
    instructionSelection !== null &&
    instructions.sections.includes(instructionSelection)
      ? instructionSelection
      : null;
  const [view, setView] = useState<"list" | "detail" | "create">("list");
  const [searchQuery, setSearchQuery] = useState("");
  // The detail is bound to the name, copy and instance it was opened for, not to the latest catalog.
  const [opened, setOpened] = useState<{
    readonly requestId: number;
    readonly key: string;
    readonly name: string;
    readonly copyId: string | null;
    readonly instanceId: ProviderInstanceId | undefined;
    readonly detail: ActivePromptReadSkillResult | null;
  } | null>(null);
  const detail = opened?.detail ?? null;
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
  const [pendingReopen, setPendingReopen] = useState<{
    readonly atom: typeof catalogAtom;
    readonly beforeReload: typeof catalogState;
  } | null>(null);
  const scrollRef = useRef<ScrollViewInstance>(null);
  const listScrollYRef = useRef(0);
  const pendingScrollYRef = useRef<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidates file responses when the sheet unmounts
  useEffect(
    () => () => {
      readRequestRef.current++;
    },
    [],
  );

  const openInstruction = (section: ThreadInstructionSection) => {
    pendingScrollYRef.current = 0;
    setInstructionSelection(section);
    scrollRef.current?.scrollTo({ y: 0, animated: false });
  };

  const closeInstruction = () => {
    pendingScrollYRef.current = listScrollYRef.current;
    setInstructionSelection(null);
  };

  const effectiveState = resolveEffectiveActivePrompts({
    threadPins: props.threadPins,
    serverSettings,
    projectId: props.projectId ?? null,
  });

  // Until the server answers, the lists this client holds stand in.
  const catalog =
    catalogState.catalog ??
    localActivePromptCatalog(catalogCapability ? providers : availableProviders, props.cwd);
  const problems = activePromptCatalogProblems(catalogCapability ? catalog : null);
  const pendingCount = problems.pending.length;
  const staleCount = problems.stale.length;
  const failedCount = problems.failed.length;
  const recheckingProviders = new Set(
    catalog.instances
      .filter(({ retryAfterMs }) => retryAfterMs !== undefined)
      .map(({ instanceId }) => instanceId),
  );
  const catalogReading = catalogState.loading || recheckingProviders.size > 0;
  const catalogUnsettled =
    catalogCapability &&
    !catalogReading &&
    (catalogState.failed ||
      (catalogState.catalog !== null && pendingCount + staleCount + failedCount > 0));

  const currentScopePins =
    activeScope === "thread"
      ? effectiveState.effective
      : activeScope === "project"
        ? effectiveState.inheritedDefaults
        : effectiveState.environmentDefaults;

  const choices = activePromptManagerChoices({
    catalogCapability,
    pinned: currentScopePins,
    catalog,
    providers: catalogCapability ? providers : availableProviders,
    provider,
    cwd: props.cwd,
    instanceId: activeScope === "thread" ? (props.instanceId ?? null) : null,
  });
  // Marked on a thread only: defaults apply to threads of every provider.
  const deliveredByT3 = (choice: ActivePromptCatalogChoice) =>
    catalogCapability && activeScope === "thread" && choice.delivery === "elsewhere";
  const offForThread = (choice: ActivePromptCatalogChoice) =>
    catalogCapability && activeScope === "thread" && choice.delivery === "disabled";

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

  const selectedChoice: ActivePromptCatalogChoice | null =
    opened === null
      ? null
      : (choices.find((choice) => activePromptSkillKey(choice.name) === opened.key) ?? null);
  // The copy that was read, while the catalog still lists it.
  const selectedCopy =
    opened?.copyId == null
      ? undefined
      : selectedChoice?.copies.find((copy) => copy.id === opened.copyId);
  const detailInstanceId = opened?.instanceId;
  const fileActions = activePromptSkillFileActions(selectedCopy, detail, canWriteFiles);
  const management = detail?.managed ?? selectedCopy?.managed;
  const managementLabel = formatScopeLabel(management, gt);

  const backToList = () => {
    readRequestRef.current++;
    setOpened(null);
    setPendingReopen(null);
    setView("list");
  };

  /** `copyId` picks one copy; without it, the one a turn would use. */
  const openDetail = (
    skillName: string,
    copyId?: string,
    options?: { readonly preserveActionError?: boolean },
  ) => {
    const requestId = ++readRequestRef.current;
    setPendingReopen(null);
    const key = activePromptSkillKey(skillName);
    const choice = choices.find((candidate) => activePromptSkillKey(candidate.name) === key);
    const copy = activePromptSelectedCopy(choice, copyId ?? null);
    // A file is read, edited and deleted through an instance that lists that copy.
    const instanceId = catalogCapability
      ? activePromptCopyInstance(copy, props.instanceId)
      : resolvedInstanceId;
    setOpened({
      requestId,
      key,
      name: choice?.name ?? skillName,
      copyId: copy?.id ?? null,
      instanceId,
      detail: null,
    });
    setView("detail");
    if (!options?.preserveActionError) setActionError(null);
    setConfirmDelete(false);
    setEditing(false);
    setDetailError(null);
    if (!canManageCapability || !canReadFiles || !instanceId) {
      setDetailLoading(false);
      return;
    }
    setDetailLoading(true);
    void readSkill({
      environmentId: props.environmentId,
      input: {
        instanceId,
        cwd: props.cwd,
        skillName,
      },
    }).then((result) => {
      if (readRequestRef.current !== requestId) return;
      if (result._tag === "Success") {
        setEditDraft(result.value.rawContent ?? "");
        const filePath = result.value.filePath;
        const readCopy =
          filePath === null || copy === undefined || activePromptCopyMatchesFilePath(copy, filePath)
            ? copy
            : choice?.copies.find((candidate) =>
                activePromptCopyMatchesFilePath(candidate, filePath),
              );
        setOpened((current) =>
          current?.requestId === requestId
            ? { ...current, copyId: readCopy?.id ?? null, detail: result.value }
            : current,
        );
      } else {
        setDetailError(thrownErrorMessage(result.cause));
      }
      setDetailLoading(false);
    });
  };

  // After a conflict: reload the catalog first, then reopen against the reloaded copies.
  const reopenDetail = () => {
    if (opened === null) return;
    if (catalogCapability && canListSkills) {
      readRequestRef.current++;
      setOpened({ ...opened, detail: null });
      setDetailError(null);
      setDetailLoading(false);
      setPendingReopen({ atom: catalogAtom, beforeReload: atomRegistry.get(catalogAtom) });
      refreshCatalog();
      return;
    }
    openDetail(opened.name, undefined, { preserveActionError: true });
  };

  const reopening = pendingReopen?.atom === catalogAtom;
  const reloadFinished =
    reopening && catalogState !== pendingReopen.beforeReload && !catalogState.loading;
  const readyToReopen = (() => {
    if (!reloadFinished || catalogState.failed || opened === null) return false;
    const ready = (instanceId: ProviderInstanceId | undefined) =>
      catalogState.catalog?.instances.some(
        (instance) => instance.instanceId === instanceId && instance.status === "ready",
      ) ?? false;
    if (!ready(opened.instanceId)) return false;
    const copy = activePromptSelectedCopy(selectedChoice, opened.copyId);
    return copy === undefined || ready(activePromptCopyInstance(copy, props.instanceId));
  })();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reopens skill detail against the reloaded catalog after a conflict
  useEffect(() => {
    if (view === "detail" && readyToReopen && opened !== null) {
      // oxlint-disable-next-line react/set-state-in-effect -- Starting the file read marks its new selection as loading before the RPC answers.
      openDetail(opened.name, opened.copyId ?? undefined, { preserveActionError: true });
    }
  }, [openDetail, opened, readyToReopen, view]);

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
    if (!opened || !detailInstanceId || !detail || !fileActions.editable) return;
    setBusy(true);
    setActionError(null);
    const result = await writeSkill({
      environmentId: props.environmentId,
      input: {
        instanceId: detailInstanceId,
        cwd: props.cwd,
        skillName: opened.name,
        expectedRevision: detail.revision ?? "",
        ...(detail.fileId === undefined ? {} : { expectedFileId: detail.fileId }),
        content: editDraft,
      },
    });
    setBusy(false);
    if (readRequestRef.current !== opened.requestId) return;
    if (result._tag === "Success") {
      setOpened((current) =>
        current?.requestId === opened.requestId && current.detail
          ? {
              ...current,
              detail: {
                ...current.detail,
                filePath: result.value.filePath,
                rawContent: editDraft,
                body: result.value.body,
                revision: result.value.revision,
              },
            }
          : current,
      );
      setEditing(false);
      if (catalogCapability) reloadCatalog();
    } else {
      setActionError(thrownErrorMessage(result.cause));
      if (isActivePromptConflict(squashAtomCommandFailure(result))) reopenDetail();
    }
  };

  const handleCreate = async () => {
    const trimmedName = newName.trim();
    if (!trimmedName || !createInstanceId) return;
    setBusy(true);
    setActionError(null);
    const result = await createSkill({
      environmentId: props.environmentId,
      input: {
        instanceId: createInstanceId,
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
      if (catalogCapability) reloadCatalog();
      // An undiscovered name has no row yet: back to the list, with the notice saying why.
      if (result.value.discovered) openDetail(result.value.name);
      else setView("list");
    } else {
      setActionError(thrownErrorMessage(result.cause));
    }
  };

  const handleDelete = async () => {
    if (!opened || !selectedChoice || !detailInstanceId || !detail || !fileActions.deletable)
      return;
    setBusy(true);
    setActionError(null);
    const result = await deleteSkill({
      environmentId: props.environmentId,
      input: {
        instanceId: detailInstanceId,
        cwd: props.cwd,
        skillName: opened.name,
        ...(detail.fileId === undefined ? {} : { expectedFileId: detail.fileId }),
        ...(detail.revision === undefined ? {} : { expectedRevision: detail.revision }),
      },
    });
    setBusy(false);
    if (readRequestRef.current !== opened.requestId) return;
    if (result._tag === "Success") {
      // Another copy may still deliver the pin, so it goes only when the server saw none left.
      if (
        selectedChoice.pinned &&
        canEditCurrentScope &&
        unpinsAfterActivePromptDelete(catalogCapability, result.value)
      ) {
        saveScopePins(toggleActivePrompt(currentScopePins, selectedChoice.name));
      }
      setConfirmDelete(false);
      backToList();
      if (catalogCapability) reloadCatalog();
    } else {
      setActionError(thrownErrorMessage(result.cause));
      if (isActivePromptConflict(squashAtomCommandFailure(result))) {
        setConfirmDelete(false);
        reopenDetail();
      }
    }
  };

  const hasScopeOverride =
    (activeScope === "thread" && effectiveState.hasThreadOverride && canManageCapability) ||
    (activeScope === "project" && effectiveState.projectOverride !== undefined);

  const activeCount = currentScopePins.length;

  const sheetTitle =
    view === "create"
      ? gt("New prompt skill")
      : view === "detail" && opened !== null
        ? (selectedChoice?.name ?? opened.name)
        : gt("Active prompts");

  const renderRow = (choice: ActivePromptCatalogChoice) => (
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
          {offForThread(choice) ? (
            <Text className="text-xs font-medium text-warning-foreground">
              {gt("Off", { $context: "a skill the thread's provider turned off" })}
            </Text>
          ) : !choice.available ? (
            <Text className="text-xs font-medium text-warning-foreground">{gt("Missing")}</Text>
          ) : deliveredByT3(choice) ? (
            <Text className="text-xs font-medium text-primary-text">{gt("Delivered by T3")}</Text>
          ) : null}
        </View>
        {catalogCapability && choice.instanceIds.length > 0 ? (
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {[
              formatScopeLabel(choice.copy?.managed, gt),
              providersText(choice.instanceIds),
              choice.instanceIds.some((id) => recheckingProviders.has(id)) ? gt("Checking…") : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        ) : null}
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
    <Sheet
      title={sheetTitle}
      onClose={() => {
        readRequestRef.current++;
        props.onClose();
      }}
      dismissDisabled={busy}
    >
      <ScrollView
        ref={scrollRef}
        className="flex-1 bg-sheet-solid"
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-4 p-4"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
        scrollEventThrottle={16}
        onScroll={(event) => {
          if (selectedInstruction === null && view === "list") {
            listScrollYRef.current = event.nativeEvent.contentOffset.y;
          }
        }}
        onScrollBeginDrag={() => {
          pendingScrollYRef.current = null;
        }}
        onContentSizeChange={() => {
          if (pendingScrollYRef.current === null) return;
          scrollRef.current?.scrollTo({ y: pendingScrollYRef.current, animated: false });
          pendingScrollYRef.current = null;
        }}
      >
        {actionError ? (
          <View className="rounded-xl border border-destructive/40 bg-destructive/10 p-3">
            <Text className="text-xs text-destructive-foreground">{actionError}</Text>
          </View>
        ) : null}
        {view === "detail" && reopening ? (
          reloadFinished && !readyToReopen ? (
            <Button size="compact" tone="secondary" label={gt("Retry")} onPress={reopenDetail} />
          ) : (
            <ActivityIndicator />
          )
        ) : null}
        {notice ? (
          <View className="rounded-xl border border-border bg-card p-3">
            <Text className="text-xs text-foreground-muted">{notice}</Text>
          </View>
        ) : null}

        {selectedInstruction ? (
          <ThreadT3InstructionDetail section={selectedInstruction} onBack={closeInstruction} />
        ) : view === "list" ? (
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
              {catalogCapability ? (
                <View className="flex-row flex-wrap items-center justify-between gap-2">
                  <Text className="min-w-0 flex-1 text-sm font-medium text-foreground">
                    {[
                      catalogState.failed && catalogState.catalog === null
                        ? gt("Could not load the skills on this environment")
                        : gt("Skills from {count} providers", { count: catalog.instances.length }),
                      catalogState.failed && catalogState.catalog !== null
                        ? gt("Could not refresh")
                        : null,
                      pendingCount === 0
                        ? null
                        : catalogReading || catalogState.catalog === null
                          ? gt("{count} still loading", { count: pendingCount })
                          : gt("{count} did not answer in time", { count: pendingCount }),
                      staleCount > 0
                        ? gt("{count} may be out of date", { count: staleCount })
                        : null,
                      failedCount > 0
                        ? gt("{count} could not be read", { count: failedCount })
                        : null,
                    ]
                      .filter((part) => part !== null)
                      .join(" · ")}
                  </Text>
                  <Button
                    size="compact"
                    tone="text"
                    disabled={catalogState.loading}
                    label={catalogUnsettled ? gt("Retry") : gt("Refresh")}
                    onPress={refreshCatalog}
                  />
                  {[
                    problems.pending.length > 0
                      ? gt("Still reading: {providers}", {
                          providers: problems.pending.map(labelOf).join(", "),
                        })
                      : null,
                    problems.stale.length > 0
                      ? gt("Refresh failed, showing an earlier list: {providers}", {
                          providers: problems.stale.map(labelOf).join(", "),
                        })
                      : null,
                    problems.failed.length > 0
                      ? gt("Could not read: {providers}", {
                          providers: problems.failed.map(labelOf).join(", "),
                        })
                      : null,
                    problems.unsupported.length > 0
                      ? gt("Lists no skills: {providers}", {
                          providers: problems.unsupported.map(labelOf).join(", "),
                        })
                      : null,
                  ]
                    .filter((line) => line !== null)
                    .map((line) => (
                      <Text key={line} className="w-full text-xs text-foreground-muted">
                        {line}
                      </Text>
                    ))}
                </View>
              ) : props.instanceId === undefined && availableProviders.length > 1 && provider ? (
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
              {!catalogCapability &&
              canManageCapability &&
              canWriteFiles &&
              provider &&
              creationRoots === null ? (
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

            {normalizedSearchQuery ? null : (
              <ThreadT3Instructions
                state={instructions}
                onSelect={openInstruction}
                onRefresh={refreshInstructions}
              />
            )}

            <View className="gap-2">
              <Text className="px-1 text-xs font-semibold uppercase text-foreground-muted">
                {gt("Available ({count})", { count: inactiveChoices.length })}
              </Text>
              {inactiveChoices.length === 0 ? (
                <Text className="px-1 text-xs text-foreground-muted">
                  {choices.length === 0
                    ? catalogCapability
                      ? catalogState.loading
                        ? gt("Looking for skills…")
                        : gt("No provider lists skills here yet.")
                      : gt("This provider lists no skills here yet.")
                    : gt("All available skills are enabled.")}
                </Text>
              ) : (
                inactiveChoices.map(renderRow)
              )}
            </View>
          </>
        ) : view === "create" ? (
          <View className="gap-3.5">
            <Button size="compact" tone="text" label={gt("Back to list")} onPress={backToList} />

            {catalogCapability && creatableProviders.length > 1 && createProvider ? (
              <Menu
                accessible
                accessibilityRole="button"
                accessibilityLabel={gt("Provider: {provider}", {
                  provider: providerLabel(createProvider),
                })}
                title={gt("Provider")}
                actions={creatableProviders.map((candidate): MenuAction => ({
                  id: candidate.instanceId,
                  title: providerLabel(candidate),
                  state: candidate.instanceId === createInstanceId ? "on" : undefined,
                }))}
                onPressAction={({ nativeEvent }) => {
                  const next = creatableProviders.find(
                    (candidate) => candidate.instanceId === nativeEvent.event,
                  );
                  if (next !== undefined) setChosenCreateInstanceId(next.instanceId);
                }}
              >
                <Pressable className="active:opacity-70">
                  <Text className="text-sm font-medium text-foreground">
                    {gt("Provider: {provider}", { provider: providerLabel(createProvider) })}
                  </Text>
                </Pressable>
              </Menu>
            ) : null}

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
        ) : view === "detail" && selectedChoice === null ? (
          <View className="gap-3.5">
            <Button size="compact" tone="text" label={gt("Back to list")} onPress={backToList} />
            {reopening ? null : catalogState.loading ? (
              <Text className="text-sm text-foreground-muted">{gt("Looking for skills…")}</Text>
            ) : (
              <Text className="text-sm text-warning-foreground">
                {gt(
                  "No provider on this environment lists this skill, so it is skipped until one does.",
                )}
              </Text>
            )}
          </View>
        ) : view === "detail" && selectedChoice !== null ? (
          <View className="gap-3.5">
            <View className="flex-row items-center justify-between gap-2">
              <Button size="compact" tone="text" label={gt("Back to list")} onPress={backToList} />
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

            {detail?.filePath || selectedCopy?.path ? (
              <Text className="font-mono text-xs text-foreground-muted" selectable>
                {detail?.filePath ?? selectedCopy?.path}
              </Text>
            ) : null}
            {managementLabel ? (
              <Text className="text-xs text-foreground-muted">{managementLabel}</Text>
            ) : null}

            {offForThread(selectedChoice) && props.instanceId !== undefined ? (
              <Text className="text-xs text-warning-foreground">
                {gt(
                  "{provider} turned this skill off, so it is not added to this thread's turns.",
                  { provider: labelOf(props.instanceId) },
                )}
              </Text>
            ) : null}

            {deliveredByT3(selectedChoice) && props.instanceId !== undefined ? (
              <Text className="text-xs text-foreground-muted">
                {gt(
                  "{provider} does not list this skill, so T3 Code reads another provider's copy and adds it to every turn.",
                  { provider: labelOf(props.instanceId) },
                )}
              </Text>
            ) : null}

            {catalogCapability && selectedChoice.copies.length > 1 ? (
              <View className="gap-1.5">
                <Text className="text-xs font-semibold uppercase text-foreground-muted">
                  {gt("Copies ({count})", { count: selectedChoice.copies.length })}
                </Text>
                {selectedChoice.copies.map((copy) => {
                  const off = copy.listings
                    .filter((listing) => !listing.enabled)
                    .map((listing) => listing.instanceId);
                  return (
                    <Pressable
                      key={copy.id}
                      accessibilityRole="button"
                      accessibilityState={{ selected: copy.id === selectedCopy?.id }}
                      className={
                        copy.id === selectedCopy?.id
                          ? "gap-0.5 rounded-xl border border-border bg-card px-3 py-2"
                          : "gap-0.5 rounded-xl border border-transparent px-3 py-2 active:opacity-70"
                      }
                      onPress={() => openDetail(selectedChoice.name, copy.id)}
                    >
                      <Text className="font-mono text-xs text-foreground" numberOfLines={2}>
                        {copy.path}
                      </Text>
                      <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                        {[
                          formatScopeLabel(copy.managed ?? copy.scope, gt),
                          providersText(copy.instanceIds),
                          off.length === 0
                            ? null
                            : gt("Off in {providers}", { providers: providersText(off) }),
                        ]
                          .filter((part) => part !== null && part !== "")
                          .join(" · ")}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}

            {detail !== null && fileActions.editable ? (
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
                    {fileActions.deletable ? (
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

            {confirmDelete && fileActions.deletable && detail?.filePath ? (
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

            {reopening ? null : catalogCapability &&
              opened?.copyId == null &&
              detail === null &&
              !detailLoading &&
              detailError === null ? (
              selectedChoice.copy !== undefined ? (
                // Opened before any list held it; the catalog lists it now.
                <Button
                  size="compact"
                  tone="secondary"
                  label={gt("Tap to view content")}
                  onPress={() => openDetail(selectedChoice.name)}
                />
              ) : selectedChoice.delivery === "unknown" ? (
                <Text className="text-sm text-foreground-muted">{gt("Looking for skills…")}</Text>
              ) : (
                <Text className="text-sm text-warning-foreground">
                  {gt(
                    "No provider on this environment lists this skill, so it is skipped until one does.",
                  )}
                </Text>
              )
            ) : detailLoading ? (
              <View className="items-center py-8">
                <ActivityIndicator />
              </View>
            ) : detailError ? (
              <Text className="text-xs text-destructive-foreground">{detailError}</Text>
            ) : editing && fileActions.editable ? (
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
                ) : !detail.editable && canWriteFiles && management === undefined ? (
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
