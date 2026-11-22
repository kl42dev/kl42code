import {
  type ActivePromptListSkillsResult,
  type ActivePromptReadSkillResult,
  ActivePromptSkillError,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  mergeActivePromptCatalog,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { RegistryContext } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    config: new Map(),
    listSkills: vi.fn<() => Effect.Effect<ActivePromptListSkillsResult, string>>(),
    readSkill: vi.fn(),
    deleteSkill: vi.fn(),
  },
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
vi.mock("../../state/entities", () => ({ useServerConfigs: () => mocks.config }));
vi.mock("../../state/provider-workspace-snapshot-refresh", () => ({
  providerWorkspaceSnapshotRefresh: () => ({}),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    readActivePromptSkill: "read",
    deleteActivePromptSkill: "delete",
    listActivePromptSkills: { label: "list skills", run: mocks.listSkills },
  },
}));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/threads", () => ({ threadEnvironment: {} }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => {
    if (command === "read") return mocks.readSkill;
    if (command === "delete") return mocks.deleteSkill;
    return vi.fn();
  },
}));
vi.mock("./ThreadT3Instructions", () => ({
  ThreadT3InstructionDetail: () => null,
  ThreadT3Instructions: () => null,
  useThreadInstructions: () => ({ state: { kind: "idle" }, refresh: () => {} }),
}));

import { ThreadActivePromptsSheet } from "./ThreadActivePromptsSheet";

const environmentId = EnvironmentId.make("environment");
const instanceId = ProviderInstanceId.make("claudeAgent");
const otherInstanceId = ProviderInstanceId.make("codex");
const threadId = ThreadId.make("thread");
const filePath = "/repo/.claude/skills/review/SKILL.md";
const otherPath = "/repo/.agents/skills/review/SKILL.md";

const catalog = (otherStatus?: "ready" | "pending") =>
  mergeActivePromptCatalog(
    [
      { instanceId, status: "ready", skills: [{ name: "review", path: filePath, enabled: true }] },
      ...(otherStatus === undefined
        ? []
        : [
            {
              instanceId: otherInstanceId,
              status: otherStatus,
              skills: [{ name: "review", path: otherPath, enabled: true }],
            },
          ]),
    ],
    "/repo",
  );

const preview = (path: string, body: string) =>
  AsyncResult.success({
    name: "review",
    found: true,
    filePath: path,
    editable: true,
    deletable: true,
    rawContent: body,
    body,
    truncated: false,
  } satisfies ActivePromptReadSkillResult);

async function setup(initialCatalog = catalog()) {
  const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  mocks.readSkill.mockReset();
  mocks.deleteSkill.mockReset();
  mocks.listSkills.mockReset().mockReturnValueOnce(Effect.succeed(initialCatalog));
  mocks.config.set(environmentId, {
    environment: { capabilities: { activePromptsCatalog: true, activePromptsManage: true } },
    settings: { ...DEFAULT_SERVER_SETTINGS, activePromptsEnabled: true },
    providers: [],
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  const registry = AtomRegistry.make();
  await act(async () => {
    root.render(
      <RegistryContext.Provider value={registry}>
        <ThreadActivePromptsSheet
          environmentId={environmentId}
          threadId={threadId}
          threadPins={["review", "missing"]}
          cwd="/repo"
          instanceId={instanceId}
          onClose={() => {}}
        />
      </RegistryContext.Provider>,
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
      registry.dispose();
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

  await act(async () => read.resolve(preview(filePath, "Review instructions.")));

  expect(sheet.container.textContent).not.toContain("Review instructions.");
  expect(sheet.container.textContent).not.toContain(filePath);
  expect(sheet.container.textContent).not.toContain("Delete");
});

it.each(["pending", "failed", "ready"] as const)(
  "reopens the selected copy after a conflict and a %s catalog response",
  async (outcome) => {
    await using sheet = await setup(catalog("ready"));
    mocks.readSkill.mockImplementation(async ({ input }: { input: { instanceId: string } }) =>
      input.instanceId === otherInstanceId
        ? preview(otherPath, "Other copy.")
        : preview(filePath, "Default copy."),
    );
    mocks.deleteSkill.mockResolvedValue(
      AsyncResult.failure(
        Cause.fail(new ActivePromptSkillError({ code: "conflict", detail: "The file changed." })),
      ),
    );
    const followUp = Promise.withResolvers<ActivePromptListSkillsResult>();
    switch (outcome) {
      case "pending":
        mocks.listSkills
          .mockReturnValueOnce(Effect.succeed(catalog("pending")))
          .mockReturnValueOnce(Effect.promise(() => followUp.promise));
        break;
      case "failed":
        mocks.listSkills.mockReturnValueOnce(Effect.fail("offline"));
        break;
      case "ready":
        mocks.listSkills.mockReturnValueOnce(Effect.succeed(catalog("ready")));
        break;
    }
    await sheet.press("review");
    await sheet.press(otherPath);
    expect(sheet.container.textContent).toContain("Other copy.");
    await sheet.press("Delete");
    await sheet.press("Confirm delete");

    if (outcome !== "ready") {
      expect(mocks.readSkill).toHaveBeenCalledTimes(2);
      expect(sheet.container.textContent).not.toContain("Other copy.");
      if (outcome === "pending") {
        expect(sheet.container.textContent).not.toContain("Retry");
        await act(async () => followUp.resolve(catalog("pending")));
      }
      expect(sheet.container.querySelector('[aria-pressed="true"]')?.textContent).toContain(
        otherPath,
      );
      expect(mocks.readSkill).toHaveBeenCalledTimes(2);
      mocks.listSkills.mockReturnValueOnce(Effect.succeed(catalog("ready")));
      await sheet.press("Retry");
    }

    expect(mocks.readSkill).toHaveBeenCalledTimes(3);
    expect(mocks.readSkill).toHaveBeenLastCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ instanceId: otherInstanceId }),
      }),
    );
    expect(sheet.container.textContent).toContain("Other copy.");
  },
);
