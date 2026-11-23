import {
  type ActivePromptReadSkillResult,
  type ActivePromptSkillCreationRoots,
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
  activePromptCatalogProblems,
  activePromptCopyInstance,
  activePromptManagerChoices,
  activePromptSelectedCopy,
  activePromptSkillFileActions,
  isActivePromptConflict,
  localActivePromptCatalog,
  resolveActivePromptsManagerProviders,
  resolveEffectiveActivePrompts,
  summarizeActivePromptProviders,
  toggleActivePrompt,
  unpinsAfterActivePromptDelete,
  type ActivePromptCatalogChoice,
} from "@t3tools/client-runtime/providerSkills";
import { keyedThreadInstructions } from "@t3tools/client-runtime/thread-instructions";
import { clearProjectSettingsOverrides } from "@t3tools/shared/projectSettings";
import { useGT } from "gt-react";
import {
  AlertTriangleIcon,
  ExternalLinkIcon,
  EyeIcon,
  FileCode2Icon,
  PencilIcon,
  PinIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SearchIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useQuietThreadShell, useServerConfigs } from "~/state/entities";
import { useEnvironmentProviders } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  ActivePromptT3InstructionDetail,
  ActivePromptT3Instructions,
  useThreadInstructions,
} from "./ActivePromptT3Instructions";
import { useActivePromptCatalog } from "./useActivePromptCatalog";
import { useProviderWorkspaceSnapshotRefresh } from "./useProviderWorkspaceSnapshotRefresh";

export type ActivePromptsManagerScope = "thread" | "project" | "environment";

export interface ActivePromptsManagerDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly threadId?: ThreadId | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly projectName?: string | undefined;
  /** Names the one environment a Settings manager changes; threads show their own. */
  readonly environmentLabel?: string | undefined;
  readonly gitCwd: string | null;
  /** A thread's provider. Without one, the manager opens on the project's default provider. */
  readonly instanceId?: ProviderInstanceId | undefined;
  /** The provider new threads in this scope start with, as Settings resolves it. */
  readonly defaultInstanceId?: ProviderInstanceId | undefined;
  readonly initialScope?: ActivePromptsManagerScope | undefined;
}

interface LoadedSkillDetail {
  readonly key: string;
  readonly detail: ActivePromptReadSkillResult | null;
  readonly error: string | null;
}

function skillFileHint(
  roots: ActivePromptSkillCreationRoots,
  scope: ActivePromptSkillScope,
  name: string,
): string {
  return scope === "project"
    ? `${roots.project}/${name}/SKILL.md`
    : `~/${roots.user}/${name}/SKILL.md`;
}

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
    default:
      return scope ?? null;
  }
}

export function ActivePromptsManagerDialog(props: ActivePromptsManagerDialogProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="flex h-[min(84dvh,680px)] w-[calc(100vw-2rem)] max-w-4xl flex-col overflow-hidden">
        {props.open ? <ActivePromptsManagerContent {...props} /> : null}
      </DialogPopup>
    </Dialog>
  );
}

function ActivePromptsManagerContent(props: ActivePromptsManagerDialogProps) {
  const gt = useGT();
  const serverConfig = useServerConfigs().get(props.environmentId);
  const serverSettings = serverConfig?.settings;
  const canManageCapability = serverConfig?.environment.capabilities.activePromptsManage === true;
  // Older servers list and resolve one provider's skills; the manager then shows that provider.
  const catalogCapability = serverConfig?.environment.capabilities.activePromptsCatalog === true;
  const shell = useQuietThreadShell(
    props.threadId ? { environmentId: props.environmentId, threadId: props.threadId } : null,
  );
  const providers = useEnvironmentProviders().get(props.environmentId) ?? [];
  const effectiveProjectId = props.projectId ?? shell?.projectId ?? null;
  const threadInstanceId = props.instanceId ?? shell?.providerInstanceId;
  const [chosenInstanceId, setChosenInstanceId] = useState<ProviderInstanceId | undefined>(
    props.defaultInstanceId,
  );
  const { available: availableProviders, provider } = resolveActivePromptsManagerProviders({
    threadInstanceId,
    chosenInstanceId,
    providers,
    serverSettings,
    projectId: effectiveProjectId,
  });
  const resolvedInstanceId = provider?.instanceId;
  const providerLabel = (candidate: (typeof providers)[number]) =>
    candidate.displayName ?? candidate.instanceId;
  const labelOf = (instanceId: ProviderInstanceId) => {
    const candidate = providers.find((entry) => entry.instanceId === instanceId);
    return candidate ? providerLabel(candidate) : instanceId;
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

  const { scanning } = useProviderWorkspaceSnapshotRefresh({
    environmentId: props.environmentId,
    gitCwd: props.gitCwd,
    instanceId: catalogCapability ? undefined : resolvedInstanceId,
  });
  const canListSkills = useEnvironmentScope(props.environmentId, AuthOrchestrationReadScope);
  const {
    state: catalogState,
    reload: reloadCatalog,
    refresh: refreshCatalog,
  } = useActivePromptCatalog({
    environmentId: props.environmentId,
    cwd: props.gitCwd,
    enabled: catalogCapability && canListSkills,
  });

  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const canWriteSettings = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const canReadFiles = useEnvironmentScope(props.environmentId, AuthFilesystemReadScope);
  const canWriteFiles = useEnvironmentScope(props.environmentId, AuthFilesystemWriteScope);

  const setActivePrompts = useAtomCommand(threadEnvironment.setActivePrompts, "active prompts");
  const updateServerSettings = useAtomCommand(
    serverEnvironment.updateSettings,
    "active prompts defaults",
  );
  const readSkill = useAtomCommand(serverEnvironment.readActivePromptSkill, "read active prompt");
  const writeSkill = useAtomCommand(serverEnvironment.writeActivePromptSkill, "save active prompt");
  const createSkill = useAtomCommand(
    serverEnvironment.createActivePromptSkill,
    "create active prompt",
  );
  const deleteSkill = useAtomCommand(
    serverEnvironment.deleteActivePromptSkill,
    "delete active prompt",
  );
  const readSkillStable = useStableCallback(readSkill);
  // The kept snapshot stays within its TTL, so an explicit refresh scans the files again.
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, "refresh skills");
  const [rescanning, setRescanning] = useState(false);
  const rescanSkills = async () => {
    setReloadNonce((n) => n + 1);
    // The server rereads every provider's list once, so instances never invalidate each other.
    if (catalogCapability) {
      refreshCatalog();
      return;
    }
    if (resolvedInstanceId === undefined) return;
    setRescanning(true);
    await refreshProviders({
      environmentId: props.environmentId,
      input: {
        instanceId: resolvedInstanceId,
        ...(props.gitCwd === null ? {} : { cwd: props.gitCwd, fresh: true }),
      },
    });
    setRescanning(false);
    setReloadNonce((n) => n + 1);
  };

  const availableScopes: ReadonlyArray<ActivePromptsManagerScope> = [
    ...(props.threadId ? (["thread"] as const) : []),
    ...(canManageCapability && effectiveProjectId ? (["project"] as const) : []),
    ...(canManageCapability ? (["environment"] as const) : []),
  ];

  const defaultScope: ActivePromptsManagerScope =
    props.initialScope && availableScopes.includes(props.initialScope)
      ? props.initialScope
      : (availableScopes[0] ?? "thread");

  const [activeScope, setActiveScope] = useState<ActivePromptsManagerScope>(defaultScope);
  const { state: instructions, refresh: refreshInstructions } = useThreadInstructions({
    environmentId: props.environmentId,
    threadId: props.threadId,
    active: activeScope === "thread",
    capability: serverConfig?.environment.capabilities.threadInstructionsRead === true,
  });
  const [instructionSelection, setInstructionSelection] = useState<ThreadInstructionSection | null>(
    null,
  );
  const selectedInstructionEntry =
    instructions.kind === "ready" && instructionSelection !== null
      ? (keyedThreadInstructions(instructions.sections).find(
          (entry) => entry.section === instructionSelection,
        ) ?? null)
      : null;
  const selectedInstruction = selectedInstructionEntry?.section ?? null;
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [selectedCopyId, setSelectedCopyId] = useState<string | null>(null);
  const [panelMode, setPanelMode] = useState<"preview" | "edit" | "create">("preview");
  const [showRawPreview, setShowRawPreview] = useState(false);

  const [loadedDetail, setLoadedDetail] = useState<LoadedSkillDetail | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [editDraft, setEditDraft] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const [newName, setNewName] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [newBody, setNewBody] = useState("");
  const [newScope, setNewScope] = useState<ActivePromptSkillScope>(
    props.gitCwd ? "project" : "user",
  );
  const [activateOnCreate, setActivateOnCreate] = useState(true);
  const [creating, setCreating] = useState(false);

  const effectiveState = resolveEffectiveActivePrompts({
    threadPins: shell?.source.activePromptSkills,
    serverSettings,
    projectId: effectiveProjectId,
  });

  // Until the server answers, the lists this client holds stand in.
  const catalog =
    catalogState.catalog ??
    localActivePromptCatalog(catalogCapability ? providers : availableProviders, props.gitCwd);
  const catalogLoading = catalogCapability ? catalogState.loading : scanning;
  const problems = activePromptCatalogProblems(catalogCapability ? catalog : null);
  const pendingProviders = problems.pending.map(labelOf);
  const staleProviders = problems.stale.map(labelOf);
  const failedProviders = problems.failed.map(labelOf);
  const unsupportedProviders = problems.unsupported.map(labelOf);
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
      (catalogState.catalog !== null &&
        (pendingProviders.length > 0 || staleProviders.length > 0 || failedProviders.length > 0)));

  const currentScopePins: ReadonlyArray<string> =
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
    cwd: props.gitCwd,
    instanceId: activeScope === "thread" ? (threadInstanceId ?? null) : null,
  });

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredChoices = normalizedQuery
    ? choices.filter(
        (choice) =>
          choice.name.toLowerCase().includes(normalizedQuery) ||
          (choice.description?.toLowerCase().includes(normalizedQuery) ?? false) ||
          (choice.scope?.toLowerCase().includes(normalizedQuery) ?? false),
      )
    : choices;

  const activeChoices = filteredChoices.filter((choice) => choice.pinned);
  const inactiveChoices = filteredChoices.filter((choice) => !choice.pinned);

  const selectedKey = selectedName === null ? null : activePromptSkillKey(selectedName);
  const selectedChoice: ActivePromptCatalogChoice | null =
    selectedKey === null
      ? (choices[0] ?? null)
      : (choices.find((choice) => activePromptSkillKey(choice.name) === selectedKey) ??
        choices[0] ??
        null);
  const selectedSkillName = selectedChoice?.name ?? null;
  const selectedCopy = activePromptSelectedCopy(selectedChoice, selectedCopyId);
  // A file is read, edited and deleted through an instance that lists that copy.
  const detailInstanceId = catalogCapability
    ? activePromptCopyInstance(selectedCopy, threadInstanceId)
    : resolvedInstanceId;
  const selectChoice = (name: string | null) => {
    setInstructionSelection(null);
    setSelectedName(name);
    setSelectedCopyId(null);
  };

  const detailRequestKey =
    selectedInstruction === null &&
    panelMode !== "create" &&
    selectedSkillName !== null &&
    canManageCapability &&
    canReadFiles &&
    detailInstanceId !== undefined
      ? `${props.environmentId}\0${detailInstanceId}\0${props.gitCwd ?? ""}\0${selectedSkillName}\0${selectedCopy?.id ?? ""}\0${reloadNonce}`
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the selected skill's file content from the environment RPC while the dialog is mounted
  useEffect(() => {
    if (detailRequestKey === null || !selectedSkillName || !detailInstanceId) return;
    let cancelled = false;
    void readSkillStable({
      environmentId: props.environmentId,
      input: {
        instanceId: detailInstanceId,
        cwd: props.gitCwd,
        skillName: selectedSkillName,
      },
    }).then((result) => {
      if (cancelled) return;
      if (result._tag === "Success") {
        setLoadedDetail({ key: detailRequestKey, detail: result.value, error: null });
        setEditDraft(result.value.rawContent ?? "");
      } else {
        setLoadedDetail({
          key: detailRequestKey,
          detail: null,
          error: thrownErrorMessage(squashAtomCommandFailure(result)),
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    detailRequestKey,
    detailInstanceId,
    props.environmentId,
    props.gitCwd,
    readSkillStable,
    selectedSkillName,
  ]);

  const detail =
    detailRequestKey !== null && loadedDetail?.key === detailRequestKey
      ? loadedDetail.detail
      : null;
  const detailError =
    detailRequestKey !== null && loadedDetail?.key === detailRequestKey ? loadedDetail.error : null;
  const detailLoading = detailRequestKey !== null && loadedDetail?.key !== detailRequestKey;
  const fileActions = activePromptSkillFileActions(selectedCopy, detail, canWriteFiles);
  const management = detail?.managed ?? selectedCopy?.managed;
  const detailScopeLabel = formatScopeLabel(
    management ?? selectedCopy?.scope ?? selectedChoice?.scope,
    gt,
  );

  const canEditCurrentScope =
    activeScope === "thread" ? canOperate && props.threadId !== undefined : canWriteSettings;

  const saveScopePins = (nextSkillNames: ReadonlyArray<string>) => {
    if (nextSkillNames.length > MAX_ACTIVE_PROMPT_SKILLS) {
      toastManager.add({
        type: "error",
        title: gt("Too many active prompts"),
        description: gt("You can enable up to {max} active prompts at once.", {
          max: MAX_ACTIVE_PROMPT_SKILLS,
        }),
      });
      return;
    }
    if (activeScope === "thread") {
      if (!props.threadId) return;
      void setActivePrompts({
        environmentId: props.environmentId,
        input: { threadId: props.threadId, skillNames: nextSkillNames },
      });
      return;
    }
    if (!serverSettings) return;
    if (activeScope === "project" && effectiveProjectId) {
      const existing = serverSettings.projectSettingsOverrides[effectiveProjectId] ?? {};
      const patch: ServerSettingsPatch = {
        projectSettingsOverrides: {
          [effectiveProjectId]: {
            ...existing,
            defaultActivePromptSkills: [...nextSkillNames],
          },
        },
      };
      void updateServerSettings({ environmentId: props.environmentId, input: { patch } });
      return;
    }
    if (activeScope === "environment") {
      const patch: ServerSettingsPatch = {
        defaultActivePromptSkills: [...nextSkillNames],
      };
      void updateServerSettings({ environmentId: props.environmentId, input: { patch } });
    }
  };

  const resetCurrentScope = () => {
    if (activeScope === "thread") {
      if (!props.threadId) return;
      void setActivePrompts({
        environmentId: props.environmentId,
        input: { threadId: props.threadId, skillNames: null },
      });
      return;
    }
    if (activeScope === "project" && effectiveProjectId && serverSettings) {
      const cleared = clearProjectSettingsOverrides(serverSettings, effectiveProjectId, [
        "defaultActivePromptSkills",
      ]);
      const patch: ServerSettingsPatch = {
        projectSettingsOverrides: { [effectiveProjectId]: cleared },
      };
      void updateServerSettings({ environmentId: props.environmentId, input: { patch } });
    }
  };

  const handleToggleChoice = (name: string) => {
    if (!canEditCurrentScope) return;
    saveScopePins(toggleActivePrompt(currentScopePins, name));
  };

  const handleSaveEdit = async () => {
    if (!selectedChoice || !detailInstanceId || !detail || !fileActions.editable) return;
    setSavingEdit(true);
    const result = await writeSkill({
      environmentId: props.environmentId,
      input: {
        instanceId: detailInstanceId,
        cwd: props.gitCwd,
        skillName: selectedChoice.name,
        expectedRevision: detail.revision ?? "",
        ...(detail.fileId === undefined ? {} : { expectedFileId: detail.fileId }),
        content: editDraft,
      },
    });
    setSavingEdit(false);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Could not save prompt"),
        description: thrownErrorMessage(error),
      });
      if (isActivePromptConflict(error)) {
        if (catalogCapability) reloadCatalog();
        setReloadNonce((n) => n + 1);
      }
      return;
    }
    const saved = result.value;
    if (detailRequestKey !== null) {
      setLoadedDetail({
        key: detailRequestKey,
        detail: {
          ...detail,
          filePath: saved.filePath,
          rawContent: editDraft,
          body: saved.body,
          revision: saved.revision,
        },
        error: null,
      });
    }
    setPanelMode("preview");
    if (catalogCapability) reloadCatalog();
    toastManager.add({
      type: "success",
      title: gt("Prompt saved"),
      description: selectedChoice.name,
    });
  };

  const handleCreateSkill = async () => {
    const trimmedName = newName.trim();
    if (!trimmedName || !createInstanceId) return;
    setCreating(true);
    const result = await createSkill({
      environmentId: props.environmentId,
      input: {
        instanceId: createInstanceId,
        cwd: props.gitCwd,
        scope: newScope,
        name: trimmedName,
        ...(newDescription.trim() ? { description: newDescription.trim() } : {}),
        body: newBody,
      },
    });
    setCreating(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt("Could not create prompt"),
        description: thrownErrorMessage(squashAtomCommandFailure(result)),
      });
      return;
    }
    const created = result.value;
    // A pin applies only to a name the provider lists, so enable only what it found.
    if (activateOnCreate && canEditCurrentScope && created.discovered) {
      const next = currentScopePins.includes(created.name)
        ? currentScopePins
        : [...currentScopePins, created.name];
      saveScopePins(next);
    }
    // An undiscovered name has no row yet, so the list stays as it is.
    selectChoice(created.discovered ? created.name : null);
    if (catalogCapability) reloadCatalog();
    setNewName("");
    setNewDescription("");
    setNewBody("");
    setPanelMode("preview");
    setReloadNonce((n) => n + 1);
    toastManager.add(
      created.discovered
        ? { type: "success", title: gt("Prompt created"), description: created.filePath }
        : {
            type: "warning",
            title: gt("Prompt created but not listed yet"),
            description: gt(
              "The provider does not list {name} yet, so it was not enabled. Refresh, then turn it on.",
              { name: created.name },
            ),
          },
    );
  };

  const handleDeleteSkill = async () => {
    if (!selectedChoice || !detailInstanceId || !fileActions.deletable) return;
    setDeleting(true);
    const result = await deleteSkill({
      environmentId: props.environmentId,
      input: {
        instanceId: detailInstanceId,
        cwd: props.gitCwd,
        skillName: selectedChoice.name,
        ...(detail?.fileId === undefined ? {} : { expectedFileId: detail.fileId }),
        ...(detail?.revision === undefined ? {} : { expectedRevision: detail.revision }),
      },
    });
    setDeleting(false);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Could not delete prompt"),
        description: thrownErrorMessage(error),
      });
      if (isActivePromptConflict(error)) {
        setConfirmingDelete(false);
        if (catalogCapability) reloadCatalog();
        setReloadNonce((n) => n + 1);
      }
      return;
    }
    const removed = result.value;
    // Another copy may still deliver the pin, so it goes only when the server saw none left.
    if (
      selectedChoice.pinned &&
      canEditCurrentScope &&
      unpinsAfterActivePromptDelete(catalogCapability, removed)
    ) {
      saveScopePins(toggleActivePrompt(currentScopePins, selectedChoice.name));
    }
    setConfirmingDelete(false);
    selectChoice(null);
    if (catalogCapability) reloadCatalog();
    setLoadedDetail(null);
    setPanelMode("preview");
    toastManager.add({
      type: "success",
      title: gt("Prompt deleted"),
      description: removed.filePath,
    });
  };

  const isEditDirty = detail !== null && editDraft !== (detail.rawContent ?? "");
  const hasScopeOverride =
    (activeScope === "thread" && effectiveState.hasThreadOverride && canManageCapability) ||
    (activeScope === "project" && effectiveState.projectOverride !== undefined);

  const missingCount = choices.filter(
    (choice) => choice.pinned && choice.delivery === "missing",
  ).length;
  const activeCount = currentScopePins.length;

  const statusDescription =
    activeScope === "thread"
      ? activeCount === 0
        ? effectiveState.hasThreadOverride
          ? gt("Off on this thread (overriding defaults).")
          : gt("Off on this thread. Enable prompts below to apply them to every turn.")
        : effectiveState.source === "thread"
          ? gt("Custom for this thread. Applied to every turn.")
          : effectiveState.source === "project"
            ? gt("Inherited from project defaults. Applied to every turn.")
            : gt("Inherited from environment defaults. Applied to every turn.")
      : activeScope === "project"
        ? effectiveState.projectOverride !== undefined
          ? gt(
              "Overridden for {project}. Threads in this project inherit these prompts by default.",
              {
                project: props.projectName ?? gt("this project"),
              },
            )
          : gt(
              "Inheriting from environment defaults. Toggle any prompt to customize for this project.",
            )
        : gt(
            "Default active prompts inherited by all threads on this environment unless overridden.",
          );

  const openFileInViewer = () => {
    if (!props.threadId || !detail?.filePath) return;
    useRightPanelStore
      .getState()
      .openFile({ environmentId: props.environmentId, threadId: props.threadId }, detail.filePath);
    props.onOpenChange(false);
  };

  const providersText = (instanceIds: ReadonlyArray<ProviderInstanceId>) => {
    const { shown, more } = summarizeActivePromptProviders(instanceIds, labelOf);
    return more > 0
      ? gt("{providers} +{count}", { providers: shown.join(", "), count: more })
      : shown.join(", ");
  };
  // Marked on a thread only: defaults apply to threads of every provider.
  const deliveredByT3 = (choice: ActivePromptCatalogChoice) =>
    catalogCapability && activeScope === "thread" && choice.delivery === "elsewhere";
  const offForThread = (choice: ActivePromptCatalogChoice) =>
    catalogCapability && activeScope === "thread" && choice.delivery === "disabled";

  const renderChoiceRow = (choice: ActivePromptCatalogChoice) => {
    const isSelected =
      selectedInstruction === null &&
      panelMode !== "create" &&
      selectedChoice?.name === choice.name;
    const scopeText = formatScopeLabel(choice.scope, gt);
    return (
      <div
        key={choice.name}
        role="option"
        aria-selected={isSelected}
        className={cn(
          "group flex items-start gap-2.5 rounded-lg border px-2.5 py-2 transition-colors",
          isSelected
            ? "border-border bg-accent/70 text-foreground"
            : "border-transparent hover:bg-accent/40",
        )}
      >
        <button
          type="button"
          className="flex min-w-0 flex-1 flex-col gap-0.5 text-left outline-none"
          onClick={() => {
            selectChoice(choice.name);
            setPanelMode("preview");
            setConfirmingDelete(false);
          }}
        >
          <span className="flex items-center gap-1.5">
            <span
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                !choice.available
                  ? "bg-warning-foreground"
                  : choice.pinned
                    ? "bg-success-foreground"
                    : "bg-muted-foreground/40",
              )}
            />
            <span className="truncate font-medium text-sm">{choice.name}</span>
          </span>
          <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            {scopeText ? <span>{scopeText}</span> : null}
            {offForThread(choice) ? (
              <span className="text-warning-foreground">
                {gt("Off", { $context: "a skill the thread's provider turned off" })}
              </span>
            ) : !choice.available ? (
              <span className="text-warning-foreground">{gt("Missing")}</span>
            ) : deliveredByT3(choice) ? (
              <span className="text-info-foreground">{gt("Delivered by T3")}</span>
            ) : choice.description ? (
              <span className="truncate">{choice.description}</span>
            ) : null}
          </span>
          {catalogCapability && choice.instanceIds.length > 0 ? (
            <span className="truncate text-2xs text-muted-foreground">
              {providersText(choice.instanceIds)}
              {choice.instanceIds.some((id) => recheckingProviders.has(id)) &&
                ` · ${gt("Checking…")}`}
            </span>
          ) : null}
        </button>
        <div className="flex shrink-0 items-center pt-0.5">
          <Switch
            aria-label={
              choice.pinned
                ? gt("Disable {name}", { name: choice.name })
                : gt("Enable {name}", { name: choice.name })
            }
            checked={choice.pinned}
            disabled={!canEditCurrentScope}
            onCheckedChange={() => handleToggleChoice(choice.name)}
          />
        </div>
      </div>
    );
  };

  return (
    <>
      <div className="shrink-0 border-b">
        <DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2 pe-8">
            <div className="flex items-center gap-2">
              <PinIcon className="size-4 text-muted-foreground" />
              <DialogTitle>{gt("Active prompts")}</DialogTitle>
              <Badge size="sm" variant={activeCount > 0 ? "success" : "secondary"}>
                {activeCount > 0 ? gt("{count} ON", { count: activeCount }) : gt("OFF")}
              </Badge>
              {missingCount > 0 ? (
                <Badge size="sm" variant="warning">
                  <AlertTriangleIcon className="size-3" />
                  {gt("{count} missing", { count: missingCount })}
                </Badge>
              ) : null}
            </div>
            {availableScopes.length > 1 ? (
              <div
                role="tablist"
                aria-label={gt("Active prompts scope")}
                className="inline-flex items-center rounded-lg border bg-muted/50 p-0.5 text-xs"
              >
                {availableScopes.map((scope) => {
                  const count =
                    scope === "thread"
                      ? effectiveState.effective.length
                      : scope === "project"
                        ? effectiveState.inheritedDefaults.length
                        : effectiveState.environmentDefaults.length;
                  const label =
                    scope === "thread"
                      ? gt("This thread")
                      : scope === "project"
                        ? gt("Project defaults")
                        : gt("Environment defaults");
                  return (
                    <button
                      key={scope}
                      type="button"
                      role="tab"
                      aria-selected={activeScope === scope}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors",
                        activeScope === scope
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                      onClick={() => {
                        if (scope !== activeScope) setInstructionSelection(null);
                        setActiveScope(scope);
                      }}
                    >
                      <span>{label}</span>
                      {count > 0 ? (
                        <span className="rounded-full bg-primary/12 px-1.5 text-3xs font-semibold text-primary">
                          {count}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {catalogCapability ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span tabIndex={0} className="font-medium text-foreground outline-none" />
                  }
                >
                  {catalogState.failed && catalogState.catalog === null
                    ? gt("Could not load the skills on this environment")
                    : gt("Skills from {count} providers", { count: catalog.instances.length })}
                  {catalogState.failed && catalogState.catalog !== null
                    ? ` · ${gt("Could not refresh")}`
                    : null}
                  {pendingProviders.length > 0
                    ? ` · ${
                        catalogReading || catalogState.catalog === null
                          ? gt("{count} still loading", { count: pendingProviders.length })
                          : gt("{count} did not answer in time", {
                              count: pendingProviders.length,
                            })
                      }`
                    : null}
                  {staleProviders.length > 0
                    ? ` · ${gt("{count} may be out of date", { count: staleProviders.length })}`
                    : null}
                  {failedProviders.length > 0
                    ? ` · ${gt("{count} could not be read", { count: failedProviders.length })}`
                    : null}
                </TooltipTrigger>
                {pendingProviders.length > 0 ||
                staleProviders.length > 0 ||
                failedProviders.length > 0 ||
                unsupportedProviders.length > 0 ? (
                  <TooltipPopup side="bottom">
                    {pendingProviders.length > 0 ? (
                      <p>
                        {gt("Still reading: {providers}", {
                          providers: pendingProviders.join(", "),
                        })}
                      </p>
                    ) : null}
                    {staleProviders.length > 0 ? (
                      <p>
                        {gt("Refresh failed, showing an earlier list: {providers}", {
                          providers: staleProviders.join(", "),
                        })}
                      </p>
                    ) : null}
                    {failedProviders.length > 0 ? (
                      <p>
                        {gt("Could not read: {providers}", {
                          providers: failedProviders.join(", "),
                        })}
                      </p>
                    ) : null}
                    {unsupportedProviders.length > 0 ? (
                      <p>
                        {gt("Lists no skills: {providers}", {
                          providers: unsupportedProviders.join(", "),
                        })}
                      </p>
                    ) : null}
                  </TooltipPopup>
                ) : null}
              </Tooltip>
            ) : threadInstanceId === undefined && availableProviders.length > 1 ? (
              <Select
                value={resolvedInstanceId ?? null}
                onValueChange={(value) => {
                  if (value === null) return;
                  setChosenInstanceId(value as ProviderInstanceId);
                  selectChoice(null);
                  setPanelMode("preview");
                }}
              >
                <SelectTrigger size="sm" aria-label={gt("Provider")}>
                  <SelectValue>
                    {() => (provider ? providerLabel(provider) : gt("Provider"))}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="start" alignItemWithTrigger={false}>
                  {availableProviders.map((candidate) => (
                    <SelectItem key={candidate.instanceId} value={candidate.instanceId}>
                      {providerLabel(candidate)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : provider ? (
              <span className="font-medium text-foreground">{providerLabel(provider)}</span>
            ) : null}
            {catalogUnsettled ? (
              <Button size="xs" variant="ghost" onClick={() => void rescanSkills()}>
                <RotateCcwIcon className="size-3" />
                {gt("Retry")}
              </Button>
            ) : null}
            <span className="min-w-0 truncate">
              {[props.environmentLabel, props.projectName, props.gitCwd]
                .filter((part) => part !== undefined && part !== null && part !== "")
                .join(" · ")}
            </span>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <DialogDescription>{statusDescription}</DialogDescription>
            {hasScopeOverride && canEditCurrentScope ? (
              <Button size="xs" variant="ghost" onClick={resetCurrentScope}>
                <RotateCcwIcon className="size-3" />
                {activeScope === "thread"
                  ? gt("Reset to defaults")
                  : gt("Reset to environment default")}
              </Button>
            ) : null}
          </div>
        </DialogHeader>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)_minmax(0,1fr)] divide-y md:grid-cols-[300px_minmax(0,1fr)] md:grid-rows-1 md:divide-x md:divide-y-0">
        {/* Left pane: searchable list with Active / Available separation */}
        <div className="flex min-h-0 flex-col bg-muted/20">
          <div className="flex items-center gap-1.5 border-b p-3">
            <InputGroup className="flex-1">
              <InputGroupAddon>
                <SearchIcon className="size-3.5 text-muted-foreground" />
              </InputGroupAddon>
              <InputGroupInput
                size="sm"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder={gt("Filter prompts…")}
              />
            </InputGroup>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={gt("Refresh skills")}
              disabled={rescanning}
              onClick={() => void rescanSkills()}
            >
              <RefreshCwIcon
                className={cn("size-3.5", (catalogLoading || rescanning) && "animate-spin")}
              />
            </Button>
            {canManageCapability && canWriteFiles && creationRoots !== null ? (
              <Button
                size="sm"
                variant={panelMode === "create" ? "default" : "outline"}
                onClick={() => {
                  setNewScope(props.gitCwd ? "project" : "user");
                  setPanelMode("create");
                  setInstructionSelection(null);
                  setConfirmingDelete(false);
                }}
              >
                <PlusIcon className="size-3.5" />
                {gt("New")}
              </Button>
            ) : null}
          </div>

          {!catalogCapability &&
          canManageCapability &&
          canWriteFiles &&
          provider &&
          creationRoots === null ? (
            <p className="border-b px-3 py-2 text-xs text-muted-foreground">
              {gt(
                "T3 Code can list and enable this provider's skills, but cannot create new ones for it.",
              )}
            </p>
          ) : null}
          <ScrollArea className="min-h-0 flex-1">
            <div
              role="listbox"
              aria-label={gt("Prompt skills")}
              className="flex flex-col gap-3 p-2.5"
            >
              {choices.length === 0 ? (
                <div className="px-3 py-8 text-center text-xs text-muted-foreground">
                  {catalogLoading
                    ? gt("Looking for skills…")
                    : catalogCapability
                      ? gt("No provider lists skills here yet.")
                      : gt("This provider lists no skills here yet.")}
                </div>
              ) : filteredChoices.length === 0 ? (
                <div className="px-3 py-8 text-center text-xs text-muted-foreground">
                  {gt("No prompts match your filter.")}
                </div>
              ) : (
                <>
                  <div className="space-y-1">
                    <div className="flex items-center justify-between px-2 py-0.5 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                      <span>{gt("Active ({count})", { count: activeChoices.length })}</span>
                      {activeCount > 0 && canEditCurrentScope ? (
                        <button
                          type="button"
                          className="font-normal normal-case tracking-normal text-muted-foreground hover:text-foreground"
                          onClick={() => saveScopePins([])}
                        >
                          {gt("Turn all off")}
                        </button>
                      ) : null}
                    </div>
                    {activeChoices.length === 0 ? (
                      <p className="px-2 py-1.5 text-xs text-muted-foreground">
                        {gt("None enabled.")}
                      </p>
                    ) : (
                      activeChoices.map(renderChoiceRow)
                    )}
                  </div>

                  <div className="space-y-1">
                    <div className="px-2 py-0.5 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                      {gt("Available ({count})", { count: inactiveChoices.length })}
                    </div>
                    {inactiveChoices.length === 0 ? (
                      <p className="px-2 py-1.5 text-xs text-muted-foreground">
                        {gt("All available skills are enabled.")}
                      </p>
                    ) : (
                      inactiveChoices.map(renderChoiceRow)
                    )}
                  </div>
                </>
              )}
            </div>
            <ActivePromptT3Instructions
              state={instructions}
              selected={selectedInstruction}
              onRefresh={refreshInstructions}
              onSelect={(section) => {
                setInstructionSelection(section);
                setPanelMode("preview");
                setConfirmingDelete(false);
              }}
            />
          </ScrollArea>
        </div>

        {/* Right pane: Content preview, editor, or create form */}
        <div className="flex min-h-0 flex-col bg-background">
          {selectedInstructionEntry ? (
            <ActivePromptT3InstructionDetail
              key={selectedInstructionEntry.key}
              section={selectedInstructionEntry.section}
            />
          ) : panelMode === "create" ? (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex items-center justify-between border-b px-5 py-3">
                <div>
                  <h3 className="font-medium text-sm">{gt("Create new prompt skill")}</h3>
                  {creationRoots !== null ? (
                    <p className="font-mono text-xs text-muted-foreground">
                      {skillFileHint(
                        creationRoots,
                        newScope,
                        activePromptSkillSlug(newName) ?? "<name>",
                      )}
                    </p>
                  ) : null}
                </div>
                <Button size="sm" variant="ghost" onClick={() => setPanelMode("preview")}>
                  {gt("Cancel")}
                </Button>
              </div>

              <ScrollArea className="min-h-0 flex-1">
                <div className="space-y-4 p-5">
                  {catalogCapability && creatableProviders.length > 1 ? (
                    <div className="space-y-1.5">
                      <span className="block font-medium text-xs text-foreground">
                        {gt("Provider")}
                      </span>
                      <Select
                        value={createInstanceId ?? null}
                        onValueChange={(value) => {
                          if (value !== null)
                            setChosenCreateInstanceId(value as ProviderInstanceId);
                        }}
                      >
                        <SelectTrigger size="sm" aria-label={gt("Provider")}>
                          <SelectValue>
                            {() =>
                              createProvider ? providerLabel(createProvider) : gt("Provider")
                            }
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup align="start" alignItemWithTrigger={false}>
                          {creatableProviders.map((candidate) => (
                            <SelectItem key={candidate.instanceId} value={candidate.instanceId}>
                              {providerLabel(candidate)}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>
                  ) : null}
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <label
                        htmlFor="new-active-prompt-name"
                        className="font-medium text-xs text-foreground"
                      >
                        {gt("Name")}
                      </label>
                      <Input
                        id="new-active-prompt-name"
                        size="sm"
                        value={newName}
                        onChange={(event) => setNewName(event.target.value)}
                        placeholder={gt("e.g. code-review")}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <span className="block font-medium text-xs text-foreground">
                        {gt("Save location")}
                      </span>
                      <div className="inline-flex w-full rounded-lg border bg-muted/40 p-0.5 text-xs">
                        <button
                          type="button"
                          disabled={!props.gitCwd}
                          className={cn(
                            "flex-1 rounded-md px-2.5 py-1 font-medium transition-colors disabled:opacity-50",
                            newScope === "project"
                              ? "bg-background text-foreground shadow-xs"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                          onClick={() => setNewScope("project")}
                        >
                          {gt("Project")}
                        </button>
                        <button
                          type="button"
                          className={cn(
                            "flex-1 rounded-md px-2.5 py-1 font-medium transition-colors",
                            newScope === "user"
                              ? "bg-background text-foreground shadow-xs"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                          onClick={() => setNewScope("user")}
                        >
                          {gt("Personal")}
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="new-active-prompt-description"
                      className="font-medium text-xs text-foreground"
                    >
                      {gt("Short description (optional)")}
                    </label>
                    <Input
                      id="new-active-prompt-description"
                      size="sm"
                      value={newDescription}
                      onChange={(event) => setNewDescription(event.target.value)}
                      placeholder={gt("Shown in the prompt list")}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="new-active-prompt-body"
                      className="font-medium text-xs text-foreground"
                    >
                      {gt("Instructions (Markdown)")}
                    </label>
                    <textarea
                      id="new-active-prompt-body"
                      rows={10}
                      className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/24 dark:bg-input/32"
                      value={newBody}
                      onChange={(event) => setNewBody(event.target.value)}
                      placeholder={gt("Write the standing instructions the agent should follow…")}
                    />
                  </div>

                  {canEditCurrentScope ? (
                    <label className="flex items-center gap-2 text-xs text-foreground">
                      <Checkbox
                        checked={activateOnCreate}
                        onCheckedChange={(checked) => setActivateOnCreate(Boolean(checked))}
                      />
                      <span>
                        {activeScope === "thread"
                          ? gt("Enable on this thread right away")
                          : activeScope === "project"
                            ? gt("Enable in project defaults right away")
                            : gt("Enable in environment defaults right away")}
                      </span>
                    </label>
                  ) : null}
                </div>
              </ScrollArea>

              <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
                <Button size="sm" variant="outline" onClick={() => setPanelMode("preview")}>
                  {gt("Cancel")}
                </Button>
                <Button
                  size="sm"
                  disabled={creating || !newName.trim()}
                  onClick={() => void handleCreateSkill()}
                >
                  {creating ? <Spinner className="size-3.5" /> : null}
                  {gt("Create prompt")}
                </Button>
              </div>
            </div>
          ) : selectedChoice ? (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b px-5 py-3">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="truncate font-semibold text-sm">{selectedChoice.name}</h3>
                    <Badge
                      size="sm"
                      variant={
                        !selectedChoice.available
                          ? "warning"
                          : selectedChoice.pinned
                            ? "success"
                            : "secondary"
                      }
                    >
                      {offForThread(selectedChoice)
                        ? gt("Off", { $context: "a skill the thread's provider turned off" })
                        : !selectedChoice.available
                          ? gt("Missing")
                          : selectedChoice.pinned
                            ? gt("Active")
                            : gt("Inactive")}
                    </Badge>
                    {deliveredByT3(selectedChoice) ? (
                      <Badge size="sm" variant="info">
                        {gt("Delivered by T3")}
                      </Badge>
                    ) : null}
                    {detailScopeLabel ? (
                      <Badge size="sm" variant="outline">
                        {detailScopeLabel}
                      </Badge>
                    ) : null}
                  </div>
                  {detail?.filePath || selectedCopy?.path ? (
                    <p className="truncate font-mono text-2xs text-muted-foreground">
                      {detail?.filePath ?? selectedCopy?.path}
                    </p>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {detail?.filePath && props.threadId ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={openFileInViewer}
                      title={gt("Open in file viewer")}
                    >
                      <ExternalLinkIcon className="size-3.5" />
                      {gt("Open file")}
                    </Button>
                  ) : null}
                  {detail !== null && fileActions.editable ? (
                    <div className="inline-flex items-center rounded-md border bg-muted/40 p-0.5">
                      <button
                        type="button"
                        className={cn(
                          "inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-medium",
                          panelMode === "preview"
                            ? "bg-background text-foreground shadow-xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                        onClick={() => setPanelMode("preview")}
                      >
                        <EyeIcon className="size-3" />
                        {gt("Preview")}
                      </button>
                      <button
                        type="button"
                        className={cn(
                          "inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-medium",
                          panelMode === "edit"
                            ? "bg-background text-foreground shadow-xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                        onClick={() => {
                          setEditDraft(detail.rawContent ?? "");
                          setPanelMode("edit");
                        }}
                      >
                        <PencilIcon className="size-3" />
                        {gt("Edit")}
                      </button>
                    </div>
                  ) : null}
                  {fileActions.deletable ? (
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt("Delete prompt")}
                      onClick={() => setConfirmingDelete((prev) => !prev)}
                    >
                      <Trash2Icon className="size-3.5 text-muted-foreground hover:text-destructive-foreground" />
                    </Button>
                  ) : null}
                  <Switch
                    aria-label={
                      selectedChoice.pinned
                        ? gt("Disable {name}", { name: selectedChoice.name })
                        : gt("Enable {name}", { name: selectedChoice.name })
                    }
                    checked={selectedChoice.pinned}
                    disabled={!canEditCurrentScope}
                    onCheckedChange={() => handleToggleChoice(selectedChoice.name)}
                  />
                </div>
              </div>

              {catalogCapability && selectedChoice.copies.length > 1 ? (
                <div className="space-y-1 border-b px-5 py-2.5">
                  <div className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {gt("Copies ({count})", { count: selectedChoice.copies.length })}
                  </div>
                  {selectedChoice.copies.map((copy) => {
                    const off = copy.listings
                      .filter((listing) => !listing.enabled)
                      .map((listing) => listing.instanceId);
                    return (
                      <button
                        key={copy.id}
                        type="button"
                        aria-pressed={copy.id === selectedCopy?.id}
                        className={cn(
                          "flex w-full min-w-0 flex-col rounded-md px-2 py-1 text-left text-xs",
                          copy.id === selectedCopy?.id ? "bg-accent/70" : "hover:bg-accent/40",
                        )}
                        onClick={() => {
                          setSelectedCopyId(copy.id);
                          setConfirmingDelete(false);
                          setPanelMode("preview");
                        }}
                      >
                        <span className="truncate font-mono text-2xs">{copy.path}</span>
                        <span className="truncate text-muted-foreground">
                          {[
                            formatScopeLabel(copy.managed ?? copy.scope, gt),
                            providersText(copy.instanceIds),
                            off.length === 0
                              ? null
                              : gt("Off in {providers}", { providers: providersText(off) }),
                          ]
                            .filter((part) => part !== null && part !== "")
                            .join(" · ")}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : null}

              {confirmingDelete && fileActions.deletable && detail?.filePath ? (
                <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-destructive/8 px-5 py-2.5 text-xs">
                  <span className="min-w-0 flex-1 text-destructive-foreground">
                    {gt("Delete {path}?", { path: detail.filePath })}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={deleting}
                      onClick={() => setConfirmingDelete(false)}
                    >
                      {gt("Cancel")}
                    </Button>
                    <Button
                      size="xs"
                      variant="destructive"
                      disabled={deleting}
                      onClick={() => void handleDeleteSkill()}
                    >
                      {deleting ? <Spinner className="size-3" /> : null}
                      {gt("Delete")}
                    </Button>
                  </div>
                </div>
              ) : null}

              {panelMode === "edit" && detail !== null && fileActions.editable ? (
                <div className="flex min-h-0 flex-1 flex-col">
                  <div className="min-h-0 flex-1 p-4">
                    <textarea
                      aria-label={gt("Prompt markdown content")}
                      value={editDraft}
                      onChange={(event) => setEditDraft(event.target.value)}
                      className="size-full resize-none rounded-lg border border-input bg-background p-3 font-mono text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/24 dark:bg-input/32"
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2 border-t px-5 py-3">
                    <span className="text-xs text-muted-foreground">
                      {isEditDirty ? gt("Unsaved changes") : gt("Saved")}
                    </span>
                    <div className="flex items-center gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={savingEdit}
                        onClick={() => {
                          setEditDraft(detail.rawContent ?? "");
                          setPanelMode("preview");
                        }}
                      >
                        {gt("Discard")}
                      </Button>
                      <Button
                        size="sm"
                        disabled={savingEdit || !isEditDirty}
                        onClick={() => void handleSaveEdit()}
                      >
                        {savingEdit ? <Spinner className="size-3.5" /> : null}
                        {gt("Save")}
                      </Button>
                    </div>
                  </div>
                </div>
              ) : (
                <ScrollArea className="min-h-0 flex-1">
                  <div className="space-y-3 p-5">
                    {offForThread(selectedChoice) && threadInstanceId !== undefined ? (
                      <p className="text-xs text-warning-foreground">
                        {gt(
                          "{provider} turned this skill off, so it is not added to this thread's turns.",
                          { provider: labelOf(threadInstanceId) },
                        )}
                      </p>
                    ) : null}
                    {deliveredByT3(selectedChoice) && threadInstanceId !== undefined ? (
                      <p className="text-xs text-muted-foreground">
                        {gt(
                          "{provider} does not list this skill, so T3 Code reads another provider's copy and adds it to every turn.",
                          { provider: labelOf(threadInstanceId) },
                        )}
                      </p>
                    ) : null}
                    {catalogCapability && selectedCopy === undefined ? (
                      selectedChoice.delivery === "unknown" ? (
                        <div className="flex items-center gap-2 py-8 text-xs text-muted-foreground">
                          <Spinner className="size-4" />
                          <span>{gt("Looking for skills…")}</span>
                        </div>
                      ) : (
                        <div className="rounded-lg border border-warning/30 bg-warning/8 p-3 text-xs text-warning-foreground">
                          {gt(
                            "No provider on this environment lists this skill, so it is skipped until one does.",
                          )}
                        </div>
                      )
                    ) : detailLoading ? (
                      <div className="flex items-center gap-2 py-8 text-xs text-muted-foreground">
                        <Spinner className="size-4" />
                        <span>{gt("Loading prompt content…")}</span>
                      </div>
                    ) : detailError ? (
                      <div className="rounded-lg border border-destructive/30 bg-destructive/8 p-3 text-xs text-destructive-foreground">
                        {detailError}
                      </div>
                    ) : !canManageCapability ? (
                      <div className="space-y-2 text-sm text-muted-foreground">
                        {selectedChoice.description ? <p>{selectedChoice.description}</p> : null}
                        <p className="text-xs">
                          {gt(
                            "Update this environment's server to inspect and edit prompt contents.",
                          )}
                        </p>
                      </div>
                    ) : !canReadFiles ? (
                      <p className="text-xs text-muted-foreground">
                        {gt("This connection does not have permission to read skill files.")}
                      </p>
                    ) : detail?.unavailableReason === "missing" ? (
                      <div className="rounded-lg border border-warning/30 bg-warning/8 p-3 text-xs text-warning-foreground">
                        {gt(
                          "This skill is currently missing or disabled for this provider and will be skipped until it returns.",
                        )}
                      </div>
                    ) : detail?.unavailableReason === "virtual" ? (
                      <div className="space-y-2 text-xs text-muted-foreground">
                        {selectedChoice.description ? (
                          <p className="text-sm text-foreground">{selectedChoice.description}</p>
                        ) : null}
                        <p>
                          {gt(
                            "This skill has no local file T3 Code can read. The provider loads its instructions itself.",
                          )}
                        </p>
                      </div>
                    ) : detail?.unavailableReason === "unreadable" ? (
                      <div className="rounded-lg border border-destructive/30 bg-destructive/8 p-3 text-xs text-destructive-foreground">
                        {gt("Could not read this skill's file on disk.")}
                      </div>
                    ) : detail ? (
                      <>
                        {detail.truncated ? (
                          <div className="rounded-lg border border-warning/30 bg-warning/8 px-3 py-2 text-xs text-warning-foreground">
                            {gt(
                              "File exceeds the preview limit and is shown truncated (read-only).",
                            )}
                          </div>
                        ) : !detail.editable && canWriteFiles && management === undefined ? (
                          <p className="text-xs text-muted-foreground">
                            {gt(
                              "Read-only here. T3 Code edits SKILL.md files in this project or your personal folders.",
                            )}
                          </p>
                        ) : null}
                        {detail.rawContent !== null && detail.body !== detail.rawContent ? (
                          <div className="flex justify-end">
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() => setShowRawPreview((prev) => !prev)}
                            >
                              <FileCode2Icon className="size-3.5" />
                              {showRawPreview ? gt("Show instructions") : gt("Show raw SKILL.md")}
                            </Button>
                          </div>
                        ) : null}
                        {showRawPreview ? (
                          <pre className="overflow-x-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap break-words">
                            {detail.rawContent ?? ""}
                          </pre>
                        ) : detail.body ? (
                          <ChatMarkdown
                            text={detail.body}
                            cwd={props.gitCwd ?? undefined}
                            environmentId={props.environmentId}
                            className="text-sm"
                          />
                        ) : (
                          <p className="text-xs text-muted-foreground">
                            {gt("This prompt file has no instructions body yet.")}
                          </p>
                        )}
                      </>
                    ) : null}
                  </div>
                </ScrollArea>
              )}
            </div>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
              <PinIcon className="size-6 opacity-50" />
              <p>{gt("Select a prompt to inspect its content, or create a new one.")}</p>
              {canManageCapability && canWriteFiles && creationRoots !== null ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setNewScope(props.gitCwd ? "project" : "user");
                    setPanelMode("create");
                    setInstructionSelection(null);
                  }}
                >
                  <PlusIcon className="size-3.5" />
                  {gt("Create prompt")}
                </Button>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
