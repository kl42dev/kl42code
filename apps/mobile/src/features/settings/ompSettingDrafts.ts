import { ompSettingText } from "@t3tools/client-runtime/omp-configuration";
import type { OmpSettingEntry, ProjectId } from "@t3tools/contracts";

/** Unsaved text for OMP settings, keyed by scope and path so rows the list reuses keep their own. */
export type OmpSettingDrafts = Readonly<Record<string, string>>;

type Scope = ProjectId | null;

export type OmpSettingDraftEvent =
  | { readonly type: "edit"; readonly scope: Scope; readonly path: string; readonly text: string }
  | { readonly type: "discard"; readonly scope: Scope; readonly path: string }
  /** Editing ended; a draft that matches the stored value is no longer an edit. */
  | { readonly type: "settle"; readonly scope: Scope; readonly entry: OmpSettingEntry }
  | {
      readonly type: "save";
      readonly scope: Scope;
      readonly path: string;
      readonly text: string;
      readonly succeeded: boolean;
    }
  | {
      readonly type: "reset";
      readonly scope: Scope;
      readonly path: string;
      readonly succeeded: boolean;
    }
  /** `settings` is null when the read failed. */
  | {
      readonly type: "load";
      readonly scope: Scope;
      readonly settings: ReadonlyArray<OmpSettingEntry> | null;
    };

export function ompDraftKey(scope: Scope, path: string): string {
  return `${scope ?? "machine"}:${path}`;
}

/** Whether `draft` differs from what OMP stores; OMP withholds credentials, so those always do. */
export function isOmpDraftUnsaved(entry: OmpSettingEntry, draft: string | null): boolean {
  return draft !== null && (entry.secret === true || draft !== ompSettingText(entry.value));
}

function without(drafts: OmpSettingDrafts, key: string): OmpSettingDrafts {
  if (!(key in drafts)) return drafts;
  return Object.fromEntries(Object.entries(drafts).filter(([candidate]) => candidate !== key));
}

export function reduceOmpSettingDrafts(
  drafts: OmpSettingDrafts,
  event: OmpSettingDraftEvent,
): OmpSettingDrafts {
  switch (event.type) {
    case "edit":
      return { ...drafts, [ompDraftKey(event.scope, event.path)]: event.text };
    case "discard":
      return without(drafts, ompDraftKey(event.scope, event.path));
    case "settle": {
      const key = ompDraftKey(event.scope, event.entry.path);
      return isOmpDraftUnsaved(event.entry, drafts[key] ?? null) ? drafts : without(drafts, key);
    }
    case "save": {
      const key = ompDraftKey(event.scope, event.path);
      // Text typed while the save ran is a newer edit and stays.
      return event.succeeded && drafts[key] === event.text ? without(drafts, key) : drafts;
    }
    case "reset":
      return event.succeeded ? without(drafts, ompDraftKey(event.scope, event.path)) : drafts;
    case "load":
      return (event.settings ?? []).reduce(
        (next, entry) =>
          reduceOmpSettingDrafts(next, { type: "settle", scope: event.scope, entry }),
        drafts,
      );
  }
}
