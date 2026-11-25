import type { ContextPolicy, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AccessibilityInfo: {
    announceForAccessibility: () => {},
    announceForAccessibilityWithOptions: () => {},
  },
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
    size = "default",
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    size?: string;
    onPress: () => void;
  }) => (
    <button type="button" data-size={size} disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../../components/ui/SegmentedControl", () => ({
  SegmentedControl: <Value extends string>({
    options,
    selected,
    size = "default",
    disabled,
    onSelect,
  }: {
    options: ReadonlyArray<{ readonly value: Value; readonly label: string }>;
    selected: Value;
    size?: string;
    disabled?: boolean;
    onSelect: (value: Value) => void;
  }) => (
    <div role="radiogroup" data-size={size} data-disabled={String(Boolean(disabled))}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === selected}
          disabled={disabled}
          onClick={() => onSelect(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../../../components/ui/ListRow", () => ({
  ListRow: ({
    label,
    description,
    detail,
    disabled,
    onPress,
  }: {
    label: string;
    description?: string;
    detail?: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button
      type="button"
      disabled={disabled}
      aria-label={[label, description, detail].filter(Boolean).join(", ")}
      onClick={onPress}
    >
      <span>{label}</span>
      {description ? <span>{description}</span> : null}
      {detail ? <span>{detail}</span> : null}
    </button>
  ),
}));
vi.mock("../../../components/ui/ListRowLayout", () => ({
  ListRowLayout: ({
    label,
    description,
    detail,
    disabled,
  }: {
    label: string;
    description?: string;
    detail?: string;
    disabled?: boolean;
  }) => (
    <div data-row-layout="" data-disabled={String(Boolean(disabled))}>
      <span>{label}</span>
      {description ? <span>{description}</span> : null}
      {detail ? <span>{detail}</span> : null}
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
  isAggregate: false,
  writableCount: 1,
  anySupported: true,
  allSupported: true,
  effective: undefined,
  revision: undefined,
  mixed: false,
  hasAnyEffective: false,
  hasUnstampedRaw: false,
  unstampedRaw: undefined,
  unstampedCheckoutLabels: [],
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

  it("uses 44pt/48dp touch targets, propagates disabled to segmented controls, and renders a read-only summary when readOnly", () => {
    const onSave = vi.fn<(policy: ContextPolicy | null) => void>();
    const savedState: MobileProjectContextPolicyState = {
      ...emptySupportedState,
      effective: { mode: "threshold", at: { unit: "windowShare", basisPoints: 8_000 } },
      revision: "rev-1",
      hasAnyEffective: true,
    };

    // Writable with in-flight save (`disabled={true}`): touch target sizes + disabled propagated to segmented controls.
    act(() => {
      root.render(
        <ProjectContextPolicySection
          scopeKey="project-a11y|env-1:proj-1"
          state={savedState}
          disabled
          onSave={onSave}
        />,
      );
    });
    const groups = Array.from(container.querySelectorAll('[role="radiogroup"]'));
    expect(groups.length).toBeGreaterThanOrEqual(2);
    for (const group of groups) {
      expect(group.getAttribute("data-size")).toBe("touch");
      expect(group.getAttribute("data-disabled")).toBe("true");
    }
    const buttonsWithSize = Array.from(container.querySelectorAll("button[data-size]"));
    expect(buttonsWithSize.length).toBeGreaterThan(0);
    for (const btn of buttonsWithSize) {
      expect(btn.getAttribute("data-size")).toBe("default");
    }

    // Read-only permission (`readOnly={true}`): renders summary text only, zero editor buttons/radiogroups/inputs.
    act(() => {
      root.render(
        <ProjectContextPolicySection
          scopeKey="project-a11y|env-1:proj-1"
          state={savedState}
          disabled
          readOnly
          onSave={onSave}
        />,
      );
    });
    expect(container.textContent).toContain("Compact at 80% of window");
    expect(container.querySelector('[role="radiogroup"]')).toBeNull();
    expect(container.querySelector("h2")?.textContent).toBe("Default compaction policy");
    expect(container.querySelector("input")).toBeNull();
    expect(container.querySelectorAll("button")).toHaveLength(0);
  });

  it("points to the owning checkout without seeding or offering aggregate activation for an unstamped entry across checkouts", () => {
    const onSave = vi.fn<(policy: ContextPolicy | null) => void>();
    const unstampedPolicy: ContextPolicy = {
      mode: "threshold",
      at: { unit: "tokens", value: 120_000 },
    };

    // Aggregate view across checkouts (1 writable + 1 unstamped): do NOT seed from another checkout's unstamped value,
    // do NOT offer Reset for the unstamped checkout, and do NOT tell the user to save below to activate it.
    act(() => {
      root.render(
        <ProjectContextPolicySection
          scopeKey="project-agg|env-1:proj-1,env-2:proj-2"
          state={{
            ...emptySupportedState,
            supportedCount: 2,
            totalCount: 2,
            isAggregate: true,
            writableCount: 1,
            mixed: true,
            hasAnyEffective: false,
            hasUnstampedRaw: true,
            unstampedRaw: unstampedPolicy,
            unstampedCheckoutLabels: ["Laptop"],
          }}
          disabled={false}
          onSave={onSave}
        />,
      );
    });
    expect(container.textContent).not.toContain("Save below to activate it");
    expect(container.textContent).toContain("Laptop");
    expect(container.textContent).toContain("select that checkout");
    expect(container.textContent).not.toContain("Reset to provider defaults");
    expect(container.querySelector("input")).toBeNull();

    // Aggregate view where every checkout is unstamped: renders read-only summary with no Save/Reset actions.
    act(() => {
      root.render(
        <ProjectContextPolicySection
          scopeKey="project-agg-all-unstamped|env-1:proj-1,env-2:proj-2"
          state={{
            ...emptySupportedState,
            supportedCount: 2,
            totalCount: 2,
            isAggregate: true,
            writableCount: 0,
            mixed: true,
            hasAnyEffective: false,
            hasUnstampedRaw: true,
            unstampedRaw: unstampedPolicy,
            unstampedCheckoutLabels: ["Server", "Laptop"],
          }}
          disabled={false}
          onSave={onSave}
        />,
      );
    });
    expect(container.querySelectorAll("button")).toHaveLength(0);
    expect(container.textContent).toContain("Server, Laptop");

    // Single-checkout view: DOES offer activation, Reset, and seeds the editor from its own unstamped value.
    act(() => {
      root.render(
        <ProjectContextPolicySection
          scopeKey="project-agg|env-2:proj-2"
          state={{
            ...emptySupportedState,
            supportedCount: 1,
            totalCount: 1,
            isAggregate: false,
            writableCount: 1,
            mixed: false,
            hasUnstampedRaw: true,
            unstampedRaw: unstampedPolicy,
            unstampedCheckoutLabels: ["Laptop"],
          }}
          disabled={false}
          onSave={onSave}
        />,
      );
    });
    expect(container.textContent).toContain("Save below to activate it");
    expect(container.textContent).toContain("Reset to provider defaults");
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Compact at (tokens)"]')?.value,
    ).toBe("120000");
  });

  it("opens an online unstamped checkout from the aggregate warning and lists offline ones as non-pressable", () => {
    const onSave = vi.fn<(policy: ContextPolicy | null) => void>();
    const onSelectCheckout = vi.fn();
    const onlineEnv = "env-a" as EnvironmentId;
    const onlineProject = "proj-a" as ProjectId;
    const offlineEnv = "env-b" as EnvironmentId;
    const offlineProject = "proj-b" as ProjectId;

    act(() => {
      root.render(
        <ProjectContextPolicySection
          scopeKey="project-agg|env-a:proj-a,env-b:proj-b|env-a:proj-a"
          state={{
            ...emptySupportedState,
            supportedCount: 1,
            totalCount: 1,
            isAggregate: true,
            writableCount: 0,
            mixed: false,
            hasAnyEffective: false,
            hasUnstampedRaw: true,
            unstampedRaw: { mode: "off" },
            unstampedCheckoutLabels: ["QA Desktop · /work/a"],
          }}
          warningCheckouts={[
            {
              projectKey: "project-agg",
              environmentId: onlineEnv,
              projectId: onlineProject,
              label: "QA Desktop · /work/a",
              online: true,
              openable: true,
            },
            {
              projectKey: "project-agg",
              environmentId: offlineEnv,
              projectId: offlineProject,
              label: "QA Desktop · /work/b",
              online: false,
              openable: false,
            },
          ]}
          disabled={false}
          onSave={onSave}
          onSelectCheckout={onSelectCheckout}
        />,
      );
    });

    const buttons = Array.from(container.querySelectorAll("button"));
    expect(buttons).toHaveLength(1);
    const openRow = buttons[0]!;
    expect(openRow.getAttribute("aria-label")).toBe("QA Desktop · /work/a, Open checkout settings");
    act(() => {
      openRow.click();
    });
    expect(onSelectCheckout).toHaveBeenCalledOnce();
    expect(onSelectCheckout).toHaveBeenCalledWith("project-agg", {
      environmentId: onlineEnv,
      projectId: onlineProject,
    });

    const offlineRow = container.querySelector('[data-row-layout=""]');
    expect(offlineRow).not.toBeNull();
    expect(offlineRow?.getAttribute("data-disabled")).toBe("true");
    expect(offlineRow?.textContent).toContain("QA Desktop · /work/b");
    expect(offlineRow?.textContent).toContain("Offline");
  });
});
