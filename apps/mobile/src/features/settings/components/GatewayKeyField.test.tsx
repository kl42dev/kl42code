import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { AppStateStatus } from "react-native";
import { expect, it, vi } from "vite-plus/test";
import type { SecretTextInputProps } from "../../../components/ui/SecretTextInput.types";

const fixture = vi.hoisted(() => ({
  state: "active" as AppStateStatus,
  listeners: new Set<(state: AppStateStatus) => void>(),
}));

vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return fixture.state;
    },
    addEventListener: (_event: string, listener: (state: AppStateStatus) => void) => {
      fixture.listeners.add(listener);
      return { remove: () => fixture.listeners.delete(listener) };
    },
  },
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
}));
vi.mock("../../../components/ui/ControlPill", () => ({
  ControlPill: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../../components/ui/SecretTextInput", () => ({
  SecretTextInput: ({ value, onChangeText }: SecretTextInputProps) => (
    <input
      type="password"
      value={value}
      onInput={(event) => onChangeText(event.currentTarget.value)}
    />
  ),
}));

import { GatewayKeyField } from "./GatewayKeyField";

function transition(state: AppStateStatus) {
  fixture.state = state;
  for (const listener of fixture.listeners) listener(state);
}

it.each(["inactive", "background"] as const)(
  "covers and empties a key when the app becomes %s",
  async (state) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    fixture.state = "active";
    fixture.listeners.clear();
    const onSubmit = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);
    const field = () => (
      <GatewayKeyField
        actionLabel="Save key"
        disabled={false}
        required
        onSubmit={onSubmit}
        onInvalid={vi.fn()}
      />
    );
    try {
      await act(() => root.render(field()));
      const input = container.querySelector("input")!;
      await act(() => {
        input.value = "fixture-key";
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(input.value).toBe("fixture-key");
      await act(() => transition(state));
      expect(container.querySelector("input")).toBeNull();
      expect(container.querySelector('[data-testid="gateway-key-cover"]')).not.toBeNull();
      await act(() => transition("active"));
      expect(container.querySelector("input")?.value).toBe("");
      expect(onSubmit).not.toHaveBeenCalled();
    } finally {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
    expect(fixture.listeners.size).toBe(0);
  },
);
