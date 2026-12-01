import type {
  SkillsCreationOption,
  SkillsDraftTarget,
} from "@t3tools/client-runtime/state/skillsManager";
import type { ActivePromptSkillScope, ProviderInstanceId } from "@t3tools/contracts";

export interface SkillsFileDraft {
  readonly target: SkillsDraftTarget;
  readonly copyId: string;
  readonly copyName: string;
  readonly displayPath: string | null;
  readonly baseContent: string;
  readonly text: string;
  readonly hadConflict: boolean;
  /** Unseen disk copy from a post-conflict reread; held until the user adopts it or keeps their draft. */
  readonly conflictReread: {
    readonly revision: string | null;
    readonly content: string;
  } | null;
}

type CreateLocations = Readonly<Record<ActivePromptSkillScope, SkillsCreationOption>>;

export interface SkillsCreateDefaults {
  readonly target: SkillsDraftTarget;
  readonly instanceId: ProviderInstanceId | undefined;
  readonly scope: ActivePromptSkillScope | null;
  readonly locations: CreateLocations | null;
}

export interface SkillsCreateDraft {
  readonly open: boolean;
  readonly target: SkillsDraftTarget | null;
  readonly capturedInstanceId: ProviderInstanceId | undefined;
  readonly capturedLocations: CreateLocations | null;
  readonly instanceId: ProviderInstanceId | undefined;
  readonly scope: ActivePromptSkillScope | null;
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly pinOnCreate: boolean;
  readonly resultMessage: string | null;
  readonly version: number;
}

export interface SkillsDraftsSnapshot {
  readonly file: SkillsFileDraft | null;
  readonly create: SkillsCreateDraft;
}

const EMPTY_CREATE: SkillsCreateDraft = {
  open: false,
  target: null,
  capturedInstanceId: undefined,
  capturedLocations: null,
  instanceId: undefined,
  scope: null,
  name: "",
  description: "",
  body: "",
  pinOnCreate: false,
  resultMessage: null,
  version: 0,
};

export function isFileDraftDirty(file: SkillsFileDraft | null): boolean {
  return file !== null && file.text !== file.baseContent;
}

export function isCreateDraftDirty(create: SkillsCreateDraft): boolean {
  return (
    create.open &&
    create.resultMessage === null &&
    (create.name.trim().length > 0 ||
      create.description.trim().length > 0 ||
      create.body.trim().length > 0)
  );
}

export function isAnySkillsDraftDirty(state: SkillsDraftsSnapshot): boolean {
  return isFileDraftDirty(state.file) || isCreateDraftDirty(state.create);
}

export interface SkillsDraftStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => SkillsDraftsSnapshot;
  readonly startFileEdit: (input: {
    readonly target: SkillsDraftTarget;
    readonly copyId: string;
    readonly copyName: string;
    readonly displayPath: string | null;
    readonly baseContent: string;
  }) => void;
  readonly setFileText: (text: string) => void;
  readonly markFileConflict: () => void;
  readonly recordConflictReread: (revision: string | null, content: string) => void;
  readonly adoptReloadedFile: (content: string) => void;
  readonly keepFileDraftOverReload: () => void;
  readonly clearFileDraft: () => void;
  readonly openCreate: (defaults: SkillsCreateDefaults) => void;
  readonly closeCreate: () => void;
  readonly setCreateInstance: (
    instanceId: ProviderInstanceId,
    locations: CreateLocations | null,
    targetDrifted: boolean,
  ) => void;
  readonly setCreateScope: (scope: ActivePromptSkillScope) => void;
  readonly setCreateField: (
    field: "name" | "description" | "body",
    value: string,
    target: SkillsDraftTarget,
    instanceId: ProviderInstanceId | undefined,
    locations: CreateLocations | null,
  ) => void;
  readonly setCreatePin: (pinOnCreate: boolean) => void;
  readonly setCreateResult: (message: string | null) => void;
  readonly resetCreateForAnother: (defaults: SkillsCreateDefaults) => void;
  readonly discardAll: () => void;
}

/** Session-level owner for file and Create drafts. Decides nothing about the model. */
export function createSkillsDraftStore(): SkillsDraftStore {
  const listeners = new Set<() => void>();
  let state: SkillsDraftsSnapshot = {
    file: null,
    create: EMPTY_CREATE,
  };

  const set = (next: SkillsDraftsSnapshot) => {
    state = next;
    for (const listener of listeners) listener();
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => state,
    startFileEdit(input) {
      if (state.file && state.file.copyId === input.copyId) {
        set({
          ...state,
          file: {
            ...state.file,
            copyName: input.copyName,
            displayPath: input.displayPath,
          },
        });
        return;
      }
      set({
        ...state,
        file: {
          ...input,
          text: input.baseContent,
          hadConflict: false,
          conflictReread: null,
        },
      });
    },
    setFileText(text) {
      if (!state.file || state.file.text === text) return;
      set({ ...state, file: { ...state.file, text } });
    },
    markFileConflict() {
      if (!state.file || state.file.hadConflict) return;
      set({ ...state, file: { ...state.file, hadConflict: true } });
    },
    recordConflictReread(revision, content) {
      if (!state.file) return;
      if (
        state.file.conflictReread?.revision === revision &&
        state.file.conflictReread?.content === content
      ) {
        return;
      }
      set({
        ...state,
        file: { ...state.file, hadConflict: true, conflictReread: { revision, content } },
      });
    },
    adoptReloadedFile(content) {
      if (!state.file) return;
      set({
        ...state,
        file: {
          ...state.file,
          baseContent: content,
          text: content,
          hadConflict: false,
          conflictReread: null,
        },
      });
    },
    keepFileDraftOverReload() {
      if (!state.file) return;
      set({
        ...state,
        file: { ...state.file, hadConflict: false, conflictReread: null },
      });
    },
    clearFileDraft() {
      if (!state.file) return;
      set({ ...state, file: null });
    },
    openCreate(defaults) {
      if (isCreateDraftDirty(state.create)) {
        set({ ...state, create: { ...state.create, open: true } });
        return;
      }
      set({
        ...state,
        create: {
          ...EMPTY_CREATE,
          open: true,
          target: defaults.target,
          capturedInstanceId: defaults.instanceId,
          capturedLocations: defaults.locations,
          instanceId: defaults.instanceId,
          scope: defaults.scope,
          version: state.create.version + 1,
        },
      });
    },
    closeCreate() {
      if (!state.create.open) return;
      set({ ...state, create: { ...EMPTY_CREATE, version: state.create.version + 1 } });
    },
    setCreateInstance(instanceId, locations, targetDrifted) {
      set({
        ...state,
        create: {
          ...state.create,
          instanceId,
          ...(targetDrifted
            ? {}
            : { capturedInstanceId: instanceId, capturedLocations: locations }),
        },
      });
    },
    setCreateScope(scope) {
      set({ ...state, create: { ...state.create, scope } });
    },
    setCreateField(field, value, target, instanceId, locations) {
      const captured = state.create.target !== null;
      set({
        ...state,
        create: {
          ...state.create,
          ...(captured
            ? {}
            : { target, capturedInstanceId: instanceId, capturedLocations: locations }),
          [field]: value,
        },
      });
    },
    setCreatePin(pinOnCreate) {
      set({ ...state, create: { ...state.create, pinOnCreate } });
    },
    setCreateResult(resultMessage) {
      set({ ...state, create: { ...state.create, resultMessage } });
    },
    resetCreateForAnother(defaults) {
      set({
        ...state,
        create: {
          ...EMPTY_CREATE,
          open: true,
          target: defaults.target,
          capturedInstanceId: defaults.instanceId,
          capturedLocations: defaults.locations,
          instanceId: defaults.instanceId,
          scope: defaults.scope,
          version: state.create.version + 1,
        },
      });
    },
    discardAll() {
      set({
        file: null,
        create: { ...EMPTY_CREATE, version: state.create.version + 1 },
      });
    },
  };
}
