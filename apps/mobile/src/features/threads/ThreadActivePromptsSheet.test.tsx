import {
  type ActivePromptReadSkillResult,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  mergeActivePromptCatalog,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type { ActivePromptCatalogState } from "@t3tools/client-runtime/providerSkills";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    config: new Map(),
    catalogState: {} as ActivePromptCatalogState,
    readSkill: vi.fn(),
  },
}));

vi.mock("@effect/atom-react", () => ({
  useAtomMount: () => {},
  useAtomRefresh: () => () => {},
  useAtomSet: () => () => {},
  useAtomValue: () => mocks.catalogState,
}));
vi.mock("gt-react-native", () => ({ useGT: () => (text: string) => text }));
vi.mock("react-native", () => ({
  ActivityIndicator: () => <span>Loading</span>,
  View: Children,
  ScrollView: Children,
  Pressable: ({
    children,
    onPress,
    accessibilityState,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityState?: { selected?: boolean };
  }) => (
    <button onClick={onPress} aria-pressed={accessibilityState?.selected}>
      {children}
    </button>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children, AppTextInput: () => null }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress?: () => void;
    disabled?: boolean;
  }) => (
    <button onClick={onPress} disabled={disabled}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Menu", () => ({ Menu: Children }));
vi.mock("../../components/ui/SegmentedControl", () => ({ SegmentedControl: () => null }));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({ children, title }: { children?: ReactNode; title: string }) => (
    <>
      <h1>{title}</h1>
      {children}
    </>
  ),
}));
vi.mock("../../components/ui/ThemedSwitch", () => ({ ThemedSwitch: () => null }));
vi.mock("../../state/active-prompt-catalog", () => ({ activePromptCatalog: () => ({}) }));
vi.mock("../../state/entities", () => ({ useServerConfigs: () => mocks.config }));
vi.mock("../../state/provider-workspace-snapshot-refresh", () => ({
  providerWorkspaceSnapshotRefresh: () => ({}),
}));
vi.mock("../../state/server", () => ({ serverEnvironment: { readActivePromptSkill: "read" } }));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/threads", () => ({ threadEnvironment: {} }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (command === "read" ? mocks.readSkill : vi.fn()),
}));
vi.mock("./ThreadT3Instructions", () => ({
  ThreadT3InstructionDetail: () => null,
  ThreadT3Instructions: () => null,
  useThreadInstructions: () => ({ state: { kind: "idle" }, refresh: () => {} }),
}));

import { ThreadActivePromptsSheet } from "./ThreadActivePromptsSheet";

const environmentId = EnvironmentId.make("environment");
const instanceId = ProviderInstanceId.make("claudeAgent");
const threadId = ThreadId.make("thread");
const filePath = "/repo/.claude/skills/review/SKILL.md";

async function setup() {
  const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  mocks.readSkill.mockReset();
  mocks.config.set(environmentId, {
    environment: { capabilities: { activePromptsCatalog: true, activePromptsManage: true } },
    settings: { ...DEFAULT_SERVER_SETTINGS, activePromptsEnabled: true },
    providers: [],
  });
  mocks.catalogState = {
    catalog: mergeActivePromptCatalog(
      [
        {
          instanceId,
          status: "ready",
          skills: [{ name: "review", path: filePath, enabled: true }],
        },
      ],
      "/repo",
    ),
    loading: false,
    failed: false,
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ThreadActivePromptsSheet
        environmentId={environmentId}
        threadId={threadId}
        threadPins={["review", "missing"]}
        cwd="/repo"
        instanceId={instanceId}
        onClose={() => {}}
      />,
    );
  });
  return {
    container,
    press: async (label: string) => {
      const button = [...container.querySelectorAll("button")].find((candidate) =>
        candidate.textContent?.includes(label),
      );
      expect(button, label).toBeDefined();
      await act(async () => button!.click());
    },
    async [Symbol.asyncDispose]() {
      await act(async () => root.unmount());
      actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
    },
  };
}

it("discards a pending file read when a missing pin is opened", async () => {
  await using sheet = await setup();
  const read = Promise.withResolvers<AsyncResult.AsyncResult<ActivePromptReadSkillResult>>();
  mocks.readSkill.mockReturnValue(read.promise);
  await sheet.press("review");
  expect(mocks.readSkill).toHaveBeenCalledOnce();
  await sheet.press("Back to list");
  await sheet.press("missing");
  expect(sheet.container.querySelector("h1")?.textContent).toBe("missing");
  expect(mocks.readSkill).toHaveBeenCalledOnce();

  await act(async () =>
    read.resolve(
      AsyncResult.success({
        name: "review",
        found: true,
        filePath,
        editable: true,
        deletable: true,
        rawContent: "Review instructions.",
        body: "Review instructions.",
        truncated: false,
      }),
    ),
  );

  expect(sheet.container.textContent).not.toContain("Review instructions.");
  expect(sheet.container.textContent).not.toContain(filePath);
  expect(sheet.container.textContent).not.toContain("Delete");
});
