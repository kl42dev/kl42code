import type {
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
  SkillsResult,
} from "@t3tools/client-runtime/state/skillsManager";
import { vi } from "vite-plus/test";

const success: SkillsResult = { ok: true, value: undefined };

export function skillsTestAdapter(initial: SkillsManagerSnapshot) {
  let snapshot = { ...initial, visible: false };
  const listeners = new Set<() => void>();
  const publish = (next: SkillsManagerSnapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const update = (patch: Partial<SkillsManagerSnapshot>) => publish({ ...snapshot, ...patch });
  const adapter = {
    subscribe: vi.fn((listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    getSnapshot: () => snapshot,
    setVisible: vi.fn((visible) => update({ visible })),
    setSuspended: vi.fn((suspended: boolean) => {
      const { suspended: _prior, ...rest } = snapshot;
      publish({ ...rest, visible: !suspended, ...(suspended ? { suspended: true } : {}) });
    }),
    revalidate: vi.fn(),
    setContext: vi.fn(),
    selectProject: vi.fn(),
    returnToGroup: vi.fn(),
    dispose: vi.fn(),
    setTab: vi.fn((tab) => update({ tab, detail: null, packageTools: false })),
    setQuery: vi.fn((query) => update({ query })),
    setTeamScopes: vi.fn(),
    setTeamScope: vi.fn(),
    setLocalPackageFilter: vi.fn(),
    refresh: vi.fn(),
    retry: vi.fn(),
    loadMore: vi.fn(),
    backToFirstResults: vi.fn(),
    continueHead: vi.fn(),
    compareHead: vi.fn(() => "unknown" as const),
    retryTeams: vi.fn(),
    openDetail: vi.fn(),
    closeDetail: vi.fn(() => update({ detail: null })),
    openPackageTools: vi.fn(),
    openLocalTools: vi.fn(),
    openConnectTools: vi.fn(),
    closePackageTools: vi.fn(() =>
      update({ detail: null, toolsTarget: null, connectToolsLaunch: null }),
    ),
    retryDetail: vi.fn(async () => success),
    loadPackageHistory: vi.fn(async () => success),
    canUsePackageTools: vi.fn(() => false),
    openPins: vi.fn(async () => success),
    openInstructions: vi.fn(async () => success),
    openCheckout: vi.fn(async () => success),
    setPins: vi.fn(async () => success),
    addPin: vi.fn(async () => success),
    removePin: vi.fn(async () => success),
    togglePin: vi.fn(async () => success),
    turnOffPins: vi.fn(async () => success),
    resetPins: vi.fn(async () => success),
    clearPins: vi.fn(async () => success),
    createSkill: vi.fn<SkillsManagerAdapter["createSkill"]>(
      async () => ({ ok: false, error: "denied" }) as const,
    ),
    openCreatedSkill: vi.fn<SkillsManagerAdapter["openCreatedSkill"]>(async () => success),
    saveFile: vi.fn<SkillsManagerAdapter["saveFile"]>(async () => success),
    deleteFile: vi.fn<SkillsManagerAdapter["deleteFile"]>(async () => ({
      ok: false,
      error: "denied",
    })),
    rereadFile: vi.fn(async () => success),
    dismissFileReceipt: vi.fn(() => update({ fileReceipt: null })),
    createFilePath: vi.fn<SkillsManagerAdapter["createFilePath"]>(() => null),
    previewSelection: vi.fn(async () => success),
    previewSelectionIntent: vi.fn<SkillsManagerAdapter["previewSelectionIntent"]>(
      async () => success,
    ),
    previewRemoveSelection: vi.fn<SkillsManagerAdapter["previewRemoveSelection"]>(
      async () => success,
    ),
    discardSelectionReview: vi.fn(),
    commitSelection: vi.fn<SkillsManagerAdapter["commitSelection"]>(async () => success),
    writeLock: vi.fn(async () => success),
    previewPull: vi.fn(async () => success),
    previewPublish: vi.fn(async () => success),
    confirmRelayReview: vi.fn(async () => success),
    removeRevision: vi.fn(async () => success),
  } satisfies SkillsManagerAdapter;
  return { adapter, update, replace: publish, snapshot: () => snapshot, listeners };
}

export function mockSkillsFocus() {
  const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  return {
    focused,
    visibility,
    [Symbol.dispose]() {
      visibility.mockRestore();
      focused.mockRestore();
    },
  };
}
