import { useAtomValue } from "@effect/atom-react";
import type { StaticScreenProps } from "@react-navigation/native";
import {
  assignOmpModelRole,
  canResetOmpSetting,
  filterOmpSettings,
  nextLoadedOmpConfiguration,
  ompCurrentChoice,
  ompRoleStatus,
  ompSettingHasChoices,
  ompSettingsTabs,
  ompSettingText,
  parseOmpSettingText,
  withOmpSetting,
  type LoadedOmpConfiguration,
} from "@t3tools/client-runtime/omp-configuration";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  OmpModelRole,
  OmpSettingEntry,
  ProjectId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import type { MenuAction } from "@react-native-menu/menu";
import { LegendList } from "@legendapp/list/react-native";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Platform, Pressable, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Menu } from "../../components/ui/Menu";
import { useSearchToolbarInset } from "../../components/ui/useBarInset";
import { m } from "../../i18n/messages";
import { cn } from "../../lib/cn";
import { MOBILE_SHAPE } from "../../lib/designTokens";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useProjects } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import {
  isOmpDraftUnsaved,
  ompDraftKey,
  reduceOmpSettingDrafts,
  type OmpSettingDraftEvent,
  type OmpSettingDrafts,
} from "./ompSettingDrafts";

const MACHINE = "machine";
const UNASSIGNED = "unassigned";
const CARD_RADIUS = Platform.OS === "android" ? MOBILE_SHAPE.group.android : MOBILE_SHAPE.group.ios;

type SettingsListItem =
  | { readonly type: "group"; readonly key: string; readonly label: string }
  | {
      readonly type: "setting";
      readonly key: string;
      readonly entry: OmpSettingEntry;
      readonly first: boolean;
      readonly last: boolean;
    };

/** Settings rows under a header per group; a search spans tabs, so its headers name the tab. */
function settingsListItems(
  entries: ReadonlyArray<OmpSettingEntry>,
  tabLabels: ReadonlyMap<string, string>,
  searching: boolean,
): ReadonlyArray<SettingsListItem> {
  const labels = entries.map((entry) => {
    const tabLabel = tabLabels.get(entry.tab) ?? entry.tab;
    return searching
      ? [tabLabel, entry.group].filter(Boolean).join(" · ")
      : (entry.group ?? tabLabel);
  });
  return entries.flatMap((entry, index): ReadonlyArray<SettingsListItem> => {
    const label = labels[index] ?? "";
    const first = index === 0 || labels[index - 1] !== label;
    const setting: SettingsListItem = {
      type: "setting",
      key: `setting:${entry.path}`,
      entry,
      first,
      last: labels[index + 1] !== label,
    };
    return first ? [{ type: "group", key: `group:${index}:${label}`, label }, setting] : [setting];
  });
}

function failureMessage(title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return null;
  const error = squashAtomCommandFailure(result);
  return `${title}: ${error instanceof Error ? error.message : m(msg("The OMP operation failed."))}`;
}

export function SettingsOmpRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
}>) {
  const { environmentId, instanceId } = route.params;
  return (
    <OmpConfiguration
      key={`${environmentId}:${instanceId}`}
      environmentId={environmentId}
      instanceId={instanceId}
    />
  );
}

function OmpConfiguration({
  environmentId,
  instanceId,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const insets = useSafeAreaInsets();
  const canReadRoles = useAtomValue(
    serverEnvironment.getOmpModelRoles.permissionAtom(environmentId),
  );
  const canEdit = useAtomValue(serverEnvironment.setOmpSetting.permissionAtom(environmentId));
  const commandOptions = { reportFailure: false };
  const getRoles = useAtomCommand(serverEnvironment.getOmpModelRoles, commandOptions);
  const setRole = useAtomCommand(serverEnvironment.setOmpModelRole, commandOptions);
  const getSettings = useAtomCommand(serverEnvironment.getOmpSettings, commandOptions);
  const setSetting = useAtomCommand(serverEnvironment.setOmpSetting, commandOptions);
  const projects = useProjects().filter(
    (project) => project.environmentId === environmentId && project.archivedAt == null,
  );

  const [projectId, setProjectId] = useState<ProjectId | null>(null);
  const [loaded, setLoaded] = useState<LoadedOmpConfiguration | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState("model");
  const [query, setQuery] = useState("");
  // Drafts live here so a row the list unmounts or reuses neither loses nor leaks an edit.
  const [drafts, setDrafts] = useState<OmpSettingDrafts>({});
  const updateDrafts = (event: OmpSettingDraftEvent) =>
    setDrafts((previous) => reduceOmpSettingDrafts(previous, event));

  // Only what was read for the selected target is shown or edited; another target's values never are.
  const current = loaded !== null && loaded.projectId === projectId ? loaded : null;
  const roles = current?.roles ?? null;
  const settings = current?.settings ?? null;
  const target = { instanceId, projectId };
  const busy = loading || saving !== null;

  const load = async (nextProjectId: ProjectId | null) => {
    setLoading(true);
    setError(null);
    const input = { instanceId, projectId: nextProjectId };
    const [nextRoles, nextSettings] = await Promise.all([
      getRoles({ environmentId, input }),
      canEdit ? getSettings({ environmentId, input }) : Promise.resolve(null),
    ]);
    setLoading(false);
    setError(
      failureMessage(gt("Could not read OMP model roles"), nextRoles) ??
        (nextSettings === null
          ? null
          : failureMessage(gt("Could not read OMP settings"), nextSettings)),
    );
    setLoaded((previous) =>
      nextLoadedOmpConfiguration(previous, nextProjectId, nextRoles, nextSettings),
    );
    updateDrafts({
      type: "load",
      scope: nextProjectId,
      settings: nextSettings?._tag === "Success" ? nextSettings.value.settings : null,
    });
  };

  /** `text` is the draft being saved; a change without `value` resets the setting. */
  const changeSetting = async (
    entry: OmpSettingEntry,
    change: { readonly value?: unknown },
    text?: string,
  ) => {
    const scope = target.projectId;
    setSaving(entry.path);
    setError(null);
    const result = await setSetting({
      environmentId,
      input: { ...target, path: entry.path, ...change },
    });
    setSaving(null);
    const succeeded = result._tag === "Success";
    if (!("value" in change)) updateDrafts({ type: "reset", scope, path: entry.path, succeeded });
    else if (text !== undefined) {
      updateDrafts({ type: "save", scope, path: entry.path, text, succeeded });
    }
    if (result._tag === "Success") {
      setLoaded((previous) => withOmpSetting(previous, target.projectId, result.value));
    } else
      setError(failureMessage(gt("Could not change {setting}", { setting: entry.label }), result));
  };

  const assignRole = async (role: OmpModelRole, model: string | null) => {
    setSaving(role.role);
    setError(null);
    const { storageFailed, result } = await assignOmpModelRole({
      target,
      roles,
      role,
      model,
      setSetting: (input) => setSetting({ environmentId, input }),
      setRole: (input) => setRole({ environmentId, input }),
    });
    setSaving(null);
    if (storageFailed) {
      setError(failureMessage(gt("Could not turn on per-project model roles"), result));
    } else if (result._tag === "Success") {
      setLoaded((previous) =>
        previous === null || previous.projectId !== target.projectId
          ? previous
          : { ...previous, roles: result.value },
      );
    } else
      setError(
        failureMessage(gt("Could not change the {role} model", { role: role.name }), result),
      );
  };

  const visibleTabs = settings === null ? [] : ompSettingsTabs(settings);
  const searching = query.trim().length > 0;
  const items =
    settings === null
      ? []
      : settingsListItems(
          filterOmpSettings(settings, tab, query),
          new Map(settings.tabs.map((candidate) => [candidate.id, candidate.label])),
          searching,
        );
  const search =
    settings === null
      ? undefined
      : {
          value: query,
          onChangeText: setQuery,
          placeholder: gt("Search OMP settings"),
          clearAccessibilityLabel: gt("Clear OMP settings search"),
        };
  const searchInset = useSearchToolbarInset(search);

  const header = !canReadRoles ? (
    <View className="px-5 pt-4">
      <Text className="text-foreground-muted">
        {gt("This session can't read OMP's configuration on this environment.")}
      </Text>
    </View>
  ) : (
    <View className="gap-6 px-5 pt-4">
      {error ? <ErrorBanner message={error} /> : null}
      <SettingsSection
        title={gt("Applies to")}
        footer={gt(
          "OMP keeps a model per role and its own settings, for this machine or per project.",
        )}
      >
        <MenuRow
          label={gt("Scope", { $context: "where OMP settings apply" })}
          value={
            projectId === null
              ? gt("This machine")
              : (projects.find((project) => project.id === projectId)?.title ?? gt("Project"))
          }
          disabled={busy}
          actions={[
            {
              id: MACHINE,
              title: gt("This machine"),
              state: projectId === null ? "on" : undefined,
            },
            ...projects.map((project): MenuAction => ({
              id: project.id,
              title: project.title,
              state: project.id === projectId ? "on" : undefined,
            })),
          ]}
          onSelect={(id) => {
            const next =
              id === MACHINE ? null : (projects.find((project) => project.id === id)?.id ?? null);
            if (next === projectId) return;
            setProjectId(next);
            if (loaded !== null) void load(next);
          }}
        />
      </SettingsSection>
      {roles === null ? (
        <SettingsSection title={gt("Model roles")}>
          <ListActionRow
            icon="arrow.down.circle"
            label={loading ? gt("Loading") : gt("Load models and settings")}
            description={gt("Reads OMP's model roles and settings from this environment.")}
            loading={loading}
            disabled={busy}
            onPress={() => void load(projectId)}
          />
        </SettingsSection>
      ) : (
        <SettingsSection
          title={gt("Model roles")}
          footer={[
            roles.active === undefined
              ? null
              : gt("OMP currently starts on {model}.", { model: roles.active }),
            projectId === null
              ? gt(
                  "Changes are saved for this machine and apply to threads that use “Omp default”.",
                )
              : gt(
                  "Changes are saved for this project and apply to threads that use “Omp default”.",
                ),
          ]
            .filter(Boolean)
            .join(" ")}
        >
          {roles.roles.map((role, index) => {
            const stored = projectId === null ? role.global : role.project;
            const models =
              stored !== undefined && !role.models.includes(stored)
                ? [stored, ...role.models]
                : role.models;
            return (
              <Separated key={role.role} index={index}>
                <MenuRow
                  label={role.tag === undefined ? role.name : `${role.name} (${role.role})`}
                  description={[role.effective ?? gt("OMP chooses"), ompRoleStatus(role, resolve)]
                    .filter(Boolean)
                    .join(" · ")}
                  value={saving === role.role ? gt("Saving") : (stored ?? gt("Not set here"))}
                  disabled={!canEdit || busy}
                  actions={[
                    {
                      id: UNASSIGNED,
                      title: gt("Not set here"),
                      state: stored === undefined ? "on" : undefined,
                    },
                    ...models.map((model): MenuAction => ({
                      id: `model:${model}`,
                      title: model,
                      state: model === stored ? "on" : undefined,
                    })),
                  ]}
                  onSelect={(id) => {
                    const model = id === UNASSIGNED ? null : id.slice("model:".length);
                    if (model === (stored ?? null)) return;
                    void assignRole(role, model);
                  }}
                />
              </Separated>
            );
          })}
        </SettingsSection>
      )}
      {settings === null ? null : (
        <SettingsSection
          title={gt("Settings")}
          footer={gt(
            "OMP's own settings, saved in its configuration on this machine. Running threads may need a new session to pick up a change.",
          )}
        >
          <MenuRow
            label={gt("Group", { $context: "group of OMP settings" })}
            value={
              searching
                ? gt("All groups")
                : (visibleTabs.find((candidate) => candidate.id === tab)?.label ?? tab)
            }
            disabled={searching}
            actions={visibleTabs.map((candidate): MenuAction => ({
              id: candidate.id,
              title: candidate.label,
              state: candidate.id === tab ? "on" : undefined,
            }))}
            onSelect={setTab}
          />
        </SettingsSection>
      )}
    </View>
  );

  const renderItem = ({ item }: { readonly item: SettingsListItem }) => {
    if (item.type === "group") {
      return (
        <View className="px-7 pt-5 pb-2">
          <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
            {item.label}
          </Text>
        </View>
      );
    }
    const { entry } = item;
    return (
      <View className="px-5">
        <View
          className={cn(
            "overflow-hidden border-continuous bg-grouped-card",
            !item.first && "border-t border-border-subtle",
          )}
          style={{
            borderTopLeftRadius: item.first ? CARD_RADIUS : 0,
            borderTopRightRadius: item.first ? CARD_RADIUS : 0,
            borderBottomLeftRadius: item.last ? CARD_RADIUS : 0,
            borderBottomRightRadius: item.last ? CARD_RADIUS : 0,
          }}
        >
          <OmpSettingRow
            entry={entry}
            disabled={!canEdit || busy}
            saving={saving === entry.path}
            draft={drafts[ompDraftKey(projectId, entry.path)] ?? null}
            onDraft={(text) =>
              updateDrafts({ type: "edit", scope: projectId, path: entry.path, text })
            }
            onDiscard={() => updateDrafts({ type: "discard", scope: projectId, path: entry.path })}
            onSettle={() => updateDrafts({ type: "settle", scope: projectId, entry })}
            onChange={(value, text) => void changeSetting(entry, { value }, text)}
            onReset={() => void changeSetting(entry, {})}
            onInvalid={() =>
              setError(gt("{setting} must be valid JSON.", { setting: entry.label }))
            }
          />
        </View>
      </View>
    );
  };

  return (
    <SettingsScreen
      title="OMP"
      {...(search ? { search } : {})}
      refresh={{
        accessibilityLabel: gt("Reload OMP models and settings"),
        disabled: busy || !canReadRoles,
        onPress: () => void load(projectId),
      }}
    >
      <LegendList
        renderScrollComponent={NativeScrollView}
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          paddingBottom: searchInset + Math.max(insets.bottom, 18) + 18,
        }}
        data={items}
        extraData={{ busy, saving, canEdit, drafts, projectId }}
        estimatedItemSize={88}
        getItemType={(item) => item.type}
        keyExtractor={(item) => item.key}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        ListHeaderComponent={header}
        ListEmptyComponent={
          settings === null ? null : (
            <View className="px-5 pt-5">
              <View
                className="overflow-hidden border-continuous bg-grouped-card"
                style={{ borderRadius: CARD_RADIUS }}
              >
                <ListRowLayout
                  label={gt("No settings match")}
                  description={gt("Try another search or group.")}
                />
              </View>
            </View>
          )
        }
        renderItem={renderItem}
      />
    </SettingsScreen>
  );
}

function Separated(props: { readonly index: number; readonly children: ReactNode }) {
  return (
    <View className={cn(props.index > 0 && "border-t border-border-subtle")}>{props.children}</View>
  );
}

function MenuRow(props: {
  readonly label: string;
  readonly description?: string;
  readonly meta?: ReactNode;
  readonly value: string;
  readonly disabled?: boolean;
  readonly actions: MenuAction[];
  readonly onSelect: (id: string) => void;
}) {
  const row = (
    <ListRowLayout
      label={props.label}
      description={props.description}
      meta={props.meta}
      detail={props.value}
      disabled={props.disabled}
      accessory={
        <SymbolView
          name="chevron.down"
          size={14}
          tintColorClassName="accent-chevron"
          type="monochrome"
        />
      }
    />
  );
  if (props.disabled || props.actions.length === 0) return row;
  return (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={`${props.label}, ${props.value}`}
      title={props.label}
      actions={props.actions}
      onPressAction={({ nativeEvent }) => props.onSelect(nativeEvent.event)}
    >
      <Pressable className="active:opacity-70">{row}</Pressable>
    </Menu>
  );
}

function OmpSettingRow(props: {
  readonly entry: OmpSettingEntry;
  readonly disabled: boolean;
  readonly saving: boolean;
  readonly draft: string | null;
  readonly onDraft: (text: string) => void;
  readonly onDiscard: () => void;
  readonly onSettle: () => void;
  readonly onChange: (value: unknown, text?: string) => void;
  readonly onReset: () => void;
  readonly onInvalid: () => void;
}) {
  const gt = useGT();
  const { entry, draft } = props;
  const status = props.saving ? gt("Saving…") : entry.warning;
  const unsaved = isOmpDraftUnsaved(entry, draft);
  const meta =
    status !== undefined || unsaved || (!props.disabled && canResetOmpSetting(entry)) ? (
      <View className="flex-row flex-wrap items-center gap-3">
        {unsaved ? (
          <Text textRole="footnote" className="font-t3-medium text-warning-foreground">
            {gt("Unsaved")}
          </Text>
        ) : null}
        {unsaved ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Discard unsaved {setting}", { setting: entry.label })}
            hitSlop={8}
            onPress={props.onDiscard}
          >
            <Text textRole="footnote" className="font-t3-medium text-primary-text">
              {gt("Discard")}
            </Text>
          </Pressable>
        ) : null}
        {status ? (
          <Text textRole="footnote" className="text-foreground-muted">
            {status}
          </Text>
        ) : null}
        {!props.disabled && canResetOmpSetting(entry) ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Reset {setting}", { setting: entry.label })}
            hitSlop={8}
            onPress={props.onReset}
          >
            <Text textRole="footnote" className="font-t3-medium text-primary-text">
              {gt("Reset")}
            </Text>
          </Pressable>
        ) : null}
      </View>
    ) : undefined;

  if (entry.kind === "boolean") {
    return (
      <View>
        <ListToggleRow
          label={entry.label}
          description={entry.description}
          disabled={props.disabled}
          value={entry.value === true}
          onValueChange={(checked) => props.onChange(checked)}
        />
        {meta ? <View className="-mt-2 px-4 pb-3">{meta}</View> : null}
      </View>
    );
  }
  if (ompSettingHasChoices(entry)) {
    const current = ompCurrentChoice(entry);
    return (
      <MenuRow
        label={entry.label}
        description={entry.description}
        meta={meta}
        value={entry.options?.find((option) => option.value === current)?.label ?? current}
        disabled={props.disabled}
        actions={(entry.options ?? []).map((option) => ({
          id: option.value,
          title: option.label,
          state: option.value === current ? "on" : undefined,
        }))}
        onSelect={(value) => {
          if (value !== current) props.onChange(value);
        }}
      />
    );
  }
  if (entry.kind === "multiselect") {
    const selected = Array.isArray(entry.value) ? entry.value.map(String) : [];
    const labels = (entry.options ?? [])
      .filter((option) => selected.includes(option.value))
      .map((option) => option.label);
    return (
      <MenuRow
        label={entry.label}
        description={entry.description}
        meta={meta}
        value={labels.length === 0 ? gt("None") : labels.join(", ")}
        disabled={props.disabled}
        actions={(entry.options ?? []).map((option) => ({
          id: option.value,
          title: option.label,
          state: selected.includes(option.value) ? "on" : undefined,
        }))}
        onSelect={(value) =>
          props.onChange(
            selected.includes(value)
              ? selected.filter((candidate) => candidate !== value)
              : [...selected, value],
          )
        }
      />
    );
  }
  const stored = entry.secret === true ? "" : ompSettingText(entry.value);
  const text = draft ?? stored;
  const commit = () => {
    if (draft === null) return;
    if (!unsaved) {
      props.onSettle();
      return;
    }
    const parsed = parseOmpSettingText(entry, draft);
    if (!parsed.ok) {
      props.onInvalid();
      return;
    }
    props.onChange(parsed.value, draft);
  };
  return (
    <View className={cn("gap-2 px-4 py-3", props.disabled && "opacity-45")}>
      <Text textRole="body" className="text-foreground">
        {entry.label}
      </Text>
      {entry.description ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {entry.description}
        </Text>
      ) : null}
      {meta}
      <TextInput
        accessibilityLabel={entry.label}
        className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
        placeholderTextColorClassName="accent-foreground-muted"
        placeholder={
          entry.secret === true && entry.isSet
            ? gt("Stored", { $context: "placeholder of a secret that is already saved" })
            : undefined
        }
        secureTextEntry={entry.secret === true}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!props.disabled}
        returnKeyType="done"
        value={text}
        onChangeText={props.onDraft}
        onEndEditing={commit}
      />
    </View>
  );
}
