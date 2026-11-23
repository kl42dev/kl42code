import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import type { GatewayPresetRow } from "@t3tools/client-runtime/model-gateway-settings";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import {
  ModelGatewayPresetCreateForm,
  ModelGatewayPresetDetails,
  ModelGatewayPresetSection,
} from "./ModelGatewayPresetSection";

const configure = vi.hoisted(() => vi.fn());
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useConfigureModelGateway: () => configure,
}));

const target = {
  environmentId: EnvironmentId.make("local-fixture"),
  environmentLabel: "Local fixture",
  access: "editable",
} as const;
const readyPreset: GatewayPresetRow = {
  instanceId: ProviderInstanceId.make("model-gateway-ready"),
  harness: "codex",
  vendor: "kimi",
  label: "Codex · Kimi",
  enabled: true,
  status: { preset: "kimi", readiness: "ready", keyConfigured: true },
};

function form(environment: string, onCreated = vi.fn()) {
  return (
    <ModelGatewayPresetCreateForm
      target={{
        environmentId: EnvironmentId.make(environment),
        environmentLabel: environment,
        access: "editable",
      }}
      presets={[]}
      harnesses={["codex", "claudeAgent"]}
      onCreated={onCreated}
    />
  );
}

it("clears and focuses the write-only key field when an explicit replacement follows a conflict", async () => {
  configure
    .mockReset()
    .mockResolvedValueOnce({
      kind: "failure",
      reason: "key-already-configured",
      message: "That vendor already has a key.",
    })
    .mockResolvedValueOnce({ kind: "success", value: {} })
    .mockResolvedValueOnce({
      kind: "success",
      value: { instanceId: ProviderInstanceId.make("model-gateway-fixture") },
    });
  const onCreated = vi.fn();
  await using screen = await render(form("Local fixture", onCreated));
  const field = screen.getByLabelText("Coding plan key", { exact: true });
  await expect.element(field).toHaveAttribute("type", "password");
  await expect.element(field).toHaveValue("");
  await userEvent.fill(field, "fixture-key");
  await userEvent.click(screen.getByRole("button", { name: "Add gateway preset" }));
  await expect.element(field).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Use existing key" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Replace key" }));
  await expect.element(field).toHaveValue("");
  await expect.element(field).toHaveFocus();
  await userEvent.fill(field, "fixture-replacement");
  await userEvent.click(screen.getByRole("button", { name: "Save replacement key" }));
  await expect.element(field).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Add gateway preset" }));
  expect(configure.mock.calls[1]?.[0]).toMatchObject({
    operation: "replaceVendorKey",
    vendor: "kimi",
  });
  expect(configure.mock.calls[2]?.[0]).toEqual({
    operation: "createPreset",
    harness: "codex",
    preset: "kimi",
    label: "Codex · Kimi",
  });
  expect(onCreated).toHaveBeenCalledWith("model-gateway-fixture", "codex");
});

it("drops the key field when the vendor or environment changes", async () => {
  configure.mockReset();
  await using screen = await render(form("First fixture"));
  const field = screen.getByLabelText("Coding plan key", { exact: true });
  await userEvent.fill(field, "fixture-key");
  await userEvent.click(screen.getByRole("combobox", { name: "Vendor" }));
  await userEvent.click(screen.getByRole("option", { name: "GLM" }));
  await expect.element(field).toHaveValue("");
  await userEvent.fill(field, "other-fixture-key");
  await screen.rerender(form("Second fixture"));
  await expect.element(field).toHaveValue("");
  expect(configure).not.toHaveBeenCalled();
});

it("offers replacement of the shared key while this preset is waiting for status", async () => {
  configure.mockReset();
  const pending: GatewayPresetRow = {
    ...readyPreset,
    instanceId: ProviderInstanceId.make("model-gateway-pending"),
    harness: "claudeAgent",
    label: "Claude Code · Kimi",
    status: undefined,
  };
  await using screen = await render(
    <ModelGatewayPresetDetails target={target} preset={pending} presets={[readyPreset, pending]} />,
  );

  await expect.element(screen.getByText("A key is set")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Clear key" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "Add key", exact: true }).query()).toBeNull();
  await expect.element(screen.getByRole("button", { name: "Replace key" })).toBeEnabled();
});

it("shows why the environment's policy blocks adding presets", async () => {
  await using screen = await render(
    <ModelGatewayPresetSection
      target={target}
      presets={[]}
      onAdd={vi.fn()}
      onOpenPreset={vi.fn()}
      allowedByPolicy={false}
    />,
  );
  expect(screen.getByRole("button", { name: "Add gateway preset" }).query()).toBeDisabled();
  await expect
    .element(screen.getByText("This environment's policy does not allow gateway presets."))
    .toBeVisible();
});

it.each(["Replace key", "Clear key", "Remove preset"])(
  "returns focus to %s when its inline form is canceled",
  async (label) => {
    configure.mockReset();
    await using screen = await render(
      <ModelGatewayPresetDetails target={target} preset={readyPreset} presets={[readyPreset]} />,
    );
    const trigger = screen.getByRole("button", { name: label });
    await userEvent.click(trigger);
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(trigger.query()).toHaveFocus();
  },
);
