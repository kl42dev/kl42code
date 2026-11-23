import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { ModelGatewayPresetCreateForm } from "./ModelGatewayPresetSection";

const configure = vi.hoisted(() => vi.fn());
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useConfigureModelGateway: () => configure,
}));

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
