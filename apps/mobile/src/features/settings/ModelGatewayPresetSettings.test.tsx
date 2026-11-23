import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  GatewayConfigurationError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import type { SecretTextInputProps } from "../../components/ui/SecretTextInput.types";
import type { SettingsTarget } from "./settings-environment-filter";

const configure = vi.hoisted(() => vi.fn());

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  AppState: {
    currentState: "active",
    addEventListener: () => ({ remove: () => {} }),
  },
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("../../state/server", () => ({
  serverEnvironment: { configureModelGateway: { permissionAtom: () => null } },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => configure }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
}));
vi.mock("../../components/ui/ListActionRow", () => ({ ListActionRow: () => null }));
vi.mock("../../components/ui/ControlPill", () => ({
  ControlPill: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/SecretTextInput", () => ({
  SecretTextInput: ({ value, onChangeText }: SecretTextInputProps) => (
    <input
      type="password"
      value={value}
      onInput={(event) => onChangeText(event.currentTarget.value)}
    />
  ),
}));

import { ModelGatewayPresetSettings } from "./ModelGatewayPresetSettings";

const environment = {
  environmentId: EnvironmentId.make("mobile-fixture"),
  label: "Mobile fixture",
  serverConfig: {
    environment: { capabilities: { modelGatewayPresets: true } },
    settings: DEFAULT_SERVER_SETTINGS,
  },
} as SettingsTarget;

async function press(container: HTMLElement, label: string) {
  const button = Array.from(container.querySelectorAll("button")).find(
    (candidate) => candidate.textContent === label,
  );
  expect(button, `Missing "${label}" action`).toBeDefined();
  await act(async () => button!.click());
}

it("returns from replacing a key to reusing it without saving the draft", async () => {
  configure
    .mockReset()
    .mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(new GatewayConfigurationError({ reason: "key-already-configured" })),
      ),
    )
    .mockResolvedValueOnce(AsyncResult.success({}));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const enterDraft = async () => {
    const field = container.querySelector("input")!;
    await act(() => {
      field.value = "fixture-draft";
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  try {
    await act(() =>
      root.render(
        <ModelGatewayPresetSettings
          environment={environment}
          providers={[]}
          editorActive
          onOpenEditor={vi.fn()}
          onRevealPreset={vi.fn()}
        />,
      ),
    );
    await press(container, "Add gateway preset");
    await enterDraft();
    await press(container, "Add gateway preset");
    await press(container, "Replace key");
    await enterDraft();
    await press(container, "Back");
    expect(container.querySelector("input")).toBeNull();
    await press(container, "Use existing key");
    expect(configure).toHaveBeenCalledTimes(2);
    expect(configure.mock.calls[1]?.[0]).toEqual({
      environmentId: environment.environmentId,
      input: { operation: "createPreset", harness: "codex", preset: "kimi", label: "Codex · Kimi" },
    });
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("clears a vendor key with no preset after one confirmation", async () => {
  configure.mockReset().mockResolvedValue(AsyncResult.success({}));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(() =>
      root.render(
        <ModelGatewayPresetSettings
          environment={{
            ...environment,
            serverConfig: { ...environment.serverConfig, modelGatewayConfiguredVendors: ["kimi"] },
          }}
          providers={[]}
          editorActive
          onOpenEditor={vi.fn()}
          onRevealPreset={vi.fn()}
        />,
      ),
    );
    expect(container.textContent).toContain("A key is set");
    await press(container, "Clear key");
    expect(container.textContent).toContain("Clear the Kimi key on Mobile fixture?");
    expect(configure).not.toHaveBeenCalled();
    await press(container, "Clear key");
    expect(configure).toHaveBeenCalledExactlyOnceWith({
      environmentId: environment.environmentId,
      input: { operation: "clearVendorKey", vendor: "kimi" },
    });
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
