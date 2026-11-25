import type { ContextPolicy } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children,
    disabled,
    onPress,
    accessibilityLabel,
    accessibilityRole,
  }: {
    children?: ReactNode;
    disabled?: boolean;
    onPress?: () => void;
    accessibilityLabel?: string;
    accessibilityRole?: string;
  }) => (
    <button
      type="button"
      role={accessibilityRole}
      disabled={disabled}
      aria-label={accessibilityLabel}
      onClick={onPress}
    >
      {children}
    </button>
  ),
  TextInput: ({
    value,
    onChangeText,
    editable = true,
    accessibilityLabel,
  }: {
    value?: string;
    onChangeText?: (value: string) => void;
    editable?: boolean;
    accessibilityLabel?: string;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value ?? ""}
      disabled={!editable}
      onChange={(event) => onChangeText?.(event.target.value)}
    />
  ),
}));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../../components/ui/SegmentedControl", () => ({
  SegmentedControl: <Value extends string>({
    options,
    selected,
    onSelect,
  }: {
    options: ReadonlyArray<{ readonly value: Value; readonly label: string }>;
    selected: Value;
    onSelect: (value: Value) => void;
  }) => (
    <div role="radiogroup">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === selected}
          onClick={() => onSelect(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("./SettingsSection", () => ({
  SettingsSection: ({
    title,
    footer,
    children,
  }: {
    title: string;
    footer?: string;
    children?: ReactNode;
  }) => (
    <section>
      <h2>{title}</h2>
      {children}
      {footer ? <p>{footer}</p> : null}
    </section>
  ),
}));

import type { MobileProjectContextPolicyState } from "../settings-scoped-server";
import { ProjectContextPolicySection } from "./ProjectContextPolicySection";

const emptySupportedState: MobileProjectContextPolicyState = {
  supportedCount: 1,
  totalCount: 1,
  anySupported: true,
  allSupported: true,
  effective: undefined,
  revision: undefined,
  mixed: false,
  hasAnyEffective: false,
  hasUnstampedRaw: false,
  unstampedRaw: undefined,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function clickButton(label: string) {
  const button = Array.from(container.querySelectorAll("button")).find(
    (candidate) => candidate.textContent === label,
  );
  if (!button) throw new Error(`Button "${label}" not found`);
  act(() => {
    button.click();
  });
}

function setInputValue(label: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!input) throw new Error(`Input "${label}" not found`);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("ProjectContextPolicySection scope boundaries", () => {
  it("remounts the editor when switching from project A to project B with equal initial values", () => {
    const onSave = vi.fn<(policy: ContextPolicy | null) => void>();
    const renderSection = (scopeKey: string) => {
      act(() => {
        root.render(
          <ProjectContextPolicySection
            scopeKey={scopeKey}
            state={emptySupportedState}
            disabled={false}
            onSave={onSave}
          />,
        );
      });
    };

    renderSection("project-a|env-1:proj-a");
    clickButton("Custom threshold");
    setInputValue("Compact at (% of window)", "65");
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Compact at (% of window)"]')
        ?.value,
    ).toBe("65");

    // Switch directly to project B with the same empty default and no revision.
    renderSection("project-b|env-1:proj-b");
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Compact at (% of window)"]'),
    ).toBeNull();
    clickButton("Save project default");
    expect(onSave).toHaveBeenCalledWith(null);
  });

  it("remounts the editor when switching checkout scope within a multi-checkout project", () => {
    const onSave = vi.fn<(policy: ContextPolicy | null) => void>();
    const renderSection = (scopeKey: string, supportedCount: number) => {
      act(() => {
        root.render(
          <ProjectContextPolicySection
            scopeKey={scopeKey}
            state={{ ...emptySupportedState, supportedCount, totalCount: supportedCount }}
            disabled={false}
            onSave={onSave}
          />,
        );
      });
    };

    renderSection("project-a|env-1:proj-a1,env-2:proj-a2", 2);
    clickButton("Custom threshold");
    setInputValue("Compact at (% of window)", "72");
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Compact at (% of window)"]')
        ?.value,
    ).toBe("72");

    // Narrow to one checkout with identical initial values: the unsaved draft must reset.
    renderSection("project-a|env-1:proj-a1", 1);
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Compact at (% of window)"]'),
    ).toBeNull();
    clickButton("Save project default");
    expect(onSave).toHaveBeenCalledWith(null);
  });

  it("parses decimal-comma window shares without stripping the comma into a 10x value", () => {
    const onSave = vi.fn<(policy: ContextPolicy | null) => void>();
    act(() => {
      root.render(
        <ProjectContextPolicySection
          scopeKey="project-locale|env-1:proj-1"
          state={emptySupportedState}
          disabled={false}
          onSave={onSave}
        />,
      );
    });
    clickButton("Custom threshold");
    setInputValue("Compact at (% of window)", "7,5");
    clickButton("Save project default");
    expect(onSave).toHaveBeenCalledWith({
      mode: "threshold",
      at: { unit: "windowShare", basisPoints: 750 },
    });
  });
});
