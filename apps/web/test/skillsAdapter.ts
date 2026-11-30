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
  const update = (patch: Partial<SkillsManagerSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  };
  const adapter = {
    subscribe: vi.fn((listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    getSnapshot: () => snapshot,
    setVisible: vi.fn((visible) => update({ visible })),
    setContext: vi.fn(),
    selectProject: vi.fn(),
    dispose: vi.fn(),
    setTab: vi.fn((tab) => update({ tab, detail: null, packageTools: false })),
    setQuery: vi.fn((query) => update({ query })),
    setTeamScopes: vi.fn(),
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
    closePackageTools: vi.fn(() => update({ detail: null, packageTools: false })),
    loadPackageHistory: vi.fn(async () => success),
    canUsePackageTools: vi.fn(() => false),
    openPins: vi.fn(async () => success),
    openInstructions: vi.fn(async () => success),
    openCheckout: vi.fn(async () => success),
    setPins: vi.fn(async () => success),
    createSkill: vi.fn<SkillsManagerAdapter["createSkill"]>(
      async () => ({ ok: false, error: "denied" }) as const,
    ),
    saveFile: vi.fn(async () => success),
    deleteFile: vi.fn(async () => ({ ok: false, error: "denied" }) as const),
    previewSelection: vi.fn(async () => success),
    commitSelection: vi.fn(async () => success),
    writeLock: vi.fn(async () => success),
    previewPull: vi.fn(async () => success),
    previewPublish: vi.fn(async () => success),
    confirmRelayReview: vi.fn(async () => success),
    removeRevision: vi.fn(async () => success),
  } satisfies SkillsManagerAdapter;
  return { adapter, update, snapshot: () => snapshot, listeners };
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
