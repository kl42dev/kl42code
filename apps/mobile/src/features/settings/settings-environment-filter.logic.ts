import type { EnvironmentId } from "@t3tools/contracts";
import type { SetStateAction } from "react";

/**
 * Toggles one connected environment in the Settings scope. `null` means every environment.
 * Known offline environments keep their selection when they reconnect.
 */
export function toggleSettingsEnvironment(
  selected: ReadonlySet<EnvironmentId> | null,
  available: readonly { readonly environmentId: EnvironmentId }[],
  toggledId: EnvironmentId,
  known: readonly { readonly environmentId: EnvironmentId }[] = available,
): ReadonlySet<EnvironmentId> | null {
  if (!available.some((entry) => entry.environmentId === toggledId)) return selected;
  const ids = known.map((entry) => entry.environmentId);
  const next = new Set(selected ?? ids);
  if (next.has(toggledId)) next.delete(toggledId);
  else next.add(toggledId);
  return ids.every((id) => next.has(id)) ? null : next;
}

export function settingsTargetsForProject<T extends { readonly environmentId: EnvironmentId }>(
  targets: readonly T[],
  group:
    | {
        readonly members: readonly {
          readonly project: { readonly environmentId: EnvironmentId };
        }[];
      }
    | null
    | undefined,
): readonly T[] {
  if (group === null) return targets;
  return targets.filter((target) =>
    group?.members.some((member) => member.project.environmentId === target.environmentId),
  );
}

/** One physical checkout: the project record a thread belongs to on its machine. */
export interface SettingsCheckout {
  readonly environmentId: EnvironmentId;
  readonly projectId: string;
}

type SettingsGroupLike<Project> = { readonly members: readonly { readonly project: Project }[] };

/** Matched by ref, never by name: same-named projects and grouped checkouts stay apart. */
export function settingsProjectSelectionFor(
  groups: readonly ({ readonly key: string } & SettingsGroupLike<{
    readonly environmentId: EnvironmentId;
    readonly id: string;
  }>)[],
  ref: SettingsCheckout,
): {
  readonly projectKey: string;
  readonly environmentId: EnvironmentId;
  readonly checkout: SettingsCheckout;
} | null {
  const group = groups.find((candidate) =>
    candidate.members.some(
      (member) =>
        member.project.environmentId === ref.environmentId && member.project.id === ref.projectId,
    ),
  );
  return group ? { projectKey: group.key, environmentId: ref.environmentId, checkout: ref } : null;
}

/** The selected project's members, narrowed to one checkout; a vanished checkout leaves none. */
export function settingsProjectMembers<
  Member extends {
    readonly project: { readonly environmentId: EnvironmentId; readonly id: string };
  },
>(group: { readonly members: readonly Member[] } | undefined, checkout: SettingsCheckout | null) {
  const members = group?.members ?? [];
  return checkout === null
    ? members
    : members.filter(
        (member) =>
          member.project.environmentId === checkout.environmentId &&
          member.project.id === checkout.projectId,
      );
}

export interface SettingsScopeSelection {
  readonly selectedIds: ReadonlySet<EnvironmentId> | null;
  readonly selectedProjectKey: string | null;
  /** Set only by a link to one checkout, such as a thread's project; any manual change drops it. */
  readonly selectedCheckout: SettingsCheckout | null;
}

export type SettingsScopeAction =
  | {
      readonly type: "environments";
      readonly update: SetStateAction<ReadonlySet<EnvironmentId> | null>;
    }
  | { readonly type: "project"; readonly projectKey: string | null }
  | { readonly type: "checkout"; readonly projectKey: string; readonly checkout: SettingsCheckout }
  | { readonly type: "reset" };

export const EMPTY_SETTINGS_SCOPE: SettingsScopeSelection = {
  selectedIds: null,
  selectedProjectKey: null,
  selectedCheckout: null,
};

export function reduceSettingsScope(
  state: SettingsScopeSelection,
  action: SettingsScopeAction,
): SettingsScopeSelection {
  switch (action.type) {
    case "environments":
      return {
        ...state,
        selectedIds:
          typeof action.update === "function" ? action.update(state.selectedIds) : action.update,
        selectedCheckout: null,
      };
    case "project":
      return { ...state, selectedProjectKey: action.projectKey, selectedCheckout: null };
    case "checkout":
      return {
        selectedIds: new Set([action.checkout.environmentId]),
        selectedProjectKey: action.projectKey,
        selectedCheckout: action.checkout,
      };
    case "reset":
      return EMPTY_SETTINGS_SCOPE;
  }
}
