import {
  EnvironmentAuthorizationError,
  GatewayConfigurationError,
  ProviderDriverKind,
  ProviderInstanceId,
  WS_METHODS,
  clientRpcRequiredScopes,
  type GatewayStatus,
  type ProviderInstanceConfig,
} from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";
import {
  gatewaySetupMutation,
  gatewaySetupShowsKey,
  gatewayImageBlockReason,
  gatewayMutationFailure,
  gatewayPresetRows,
  gatewayPresetStatusMessage,
  gatewayVendorKeyConfigured,
  gatewayVendorRows,
  modelGatewaySettingsAccess,
  takeGatewayKey,
} from "./modelGatewaySettings.ts";

const codexId = ProviderInstanceId.make("model-gateway-codex");
const claudeId = ProviderInstanceId.make("model-gateway-claude");
const entry = (harness: string, enabled: boolean): ProviderInstanceConfig => ({
  driver: ProviderDriverKind.make("modelGateway"),
  enabled,
  displayName: `${harness} on Kimi`,
  config: { version: 1, harness, preset: "kimi" },
});
const instances = { [codexId]: entry("codex", true), [claudeId]: entry("claudeAgent", false) };
const configured: GatewayStatus = { preset: "kimi", readiness: "ready", keyConfigured: true };

describe("gateway settings", () => {
  it("requires both destination permissions and explicit server support", () => {
    expect(clientRpcRequiredScopes(WS_METHODS.serverConfigureModelGateway, undefined)).toEqual([
      "providers:manage",
      "settings:write",
    ]);
    expect(modelGatewaySettingsAccess({}, true)).toBe("unsupported");
    expect(modelGatewaySettingsAccess({ modelGatewayPresets: false }, true)).toBe("unsupported");
    expect(modelGatewaySettingsAccess({ modelGatewayPresets: true }, false)).toBe("read-only");
    expect(modelGatewaySettingsAccess({ modelGatewayPresets: true }, true)).toBe("editable");
  });

  it("reads only valid preset rows and uses key status from the environment's providers", () => {
    const [codex, claude] = gatewayPresetRows(
      {
        ...instances,
        [ProviderInstanceId.make("codex")]: { driver: ProviderDriverKind.make("codex") },
        [ProviderInstanceId.make("model-gateway-future")]: entry("future", true),
      },
      [
        {
          instanceId: codexId,
          driver: ProviderDriverKind.make("codex"),
          gatewayStatus: configured,
        },
        {
          instanceId: claudeId,
          driver: ProviderDriverKind.make("claudeAgent"),
          gatewayStatus: { ...configured, preset: "glm" },
        },
      ],
    );
    expect(codex).toMatchObject({
      instanceId: codexId,
      label: "codex on Kimi",
      vendor: "kimi",
      status: configured,
    });
    expect(claude).toMatchObject({ instanceId: claudeId, enabled: false, status: undefined });
    expect(gatewayVendorKeyConfigured([codex!, claude!], "kimi")).toBe(true);
    expect(gatewayVendorKeyConfigured([claude!], "kimi")).toBeUndefined();
    expect(gatewayVendorKeyConfigured([codex!, claude!], "glm")).toBeUndefined();
    expect(
      gatewayPresetRows({}, [
        {
          instanceId: codexId,
          driver: ProviderDriverKind.make("codex"),
          gatewayStatus: configured,
        },
      ]),
    ).toEqual([]);
  });

  it("does not show stale readiness when the enabled setting changes", () => {
    const [preset] = gatewayPresetRows({ [codexId]: entry("codex", true) }, [
      {
        instanceId: codexId,
        driver: ProviderDriverKind.make("codex"),
        gatewayStatus: { ...configured, readiness: "unavailable", reason: "disabled" },
      },
    ]);
    expect(mFallback(gatewayPresetStatusMessage(preset!))).toMatch(/waiting for/i);
  });

  it("prefers a reported preset key status and falls back to vendor presence", () => {
    const [present] = gatewayPresetRows(instances, [
      { instanceId: codexId, driver: ProviderDriverKind.make("codex"), gatewayStatus: configured },
    ]);
    const pending = { ...present!, status: undefined };
    const missing = {
      ...present!,
      status: {
        preset: "kimi",
        readiness: "unavailable",
        reason: "missing-key",
        keyConfigured: false,
      } satisfies GatewayStatus,
    };

    expect(gatewayVendorKeyConfigured([present!], "kimi", [])).toBe(true);
    expect(gatewayVendorKeyConfigured([missing], "kimi", ["kimi"])).toBe(false);
    expect(gatewayVendorKeyConfigured([pending], "kimi", ["kimi"])).toBe(true);
    expect(gatewayVendorKeyConfigured([pending], "kimi", ["glm"])).toBe(false);
    expect(gatewayVendorKeyConfigured([pending], "kimi")).toBeUndefined();
  });

  it("lists stored keys without presets and omits vendors with neither", () => {
    expect(gatewayVendorRows([], ["glm"])).toEqual([
      { vendor: "glm", presets: [], keyConfigured: true },
    ]);
    expect(gatewayVendorRows([], [])).toEqual([]);
    expect(gatewayVendorRows([])).toEqual([]);
  });

  it.each([
    ["disabled", /enable/i],
    ["missing-key", /coding plan key/i],
    ["runtime-missing", /install/i],
    ["managed-endpoint", /endpoint/i],
    ["managed-policy", /policy/i],
  ] as const)("explains %s readiness", (reason, message) => {
    const [preset] = gatewayPresetRows({ [codexId]: entry("codex", reason !== "disabled") }, [
      {
        instanceId: codexId,
        driver: ProviderDriverKind.make("codex"),
        gatewayStatus: { ...configured, readiness: "unavailable", reason },
      },
    ]);
    expect(mFallback(gatewayPresetStatusMessage(preset!))).toMatch(message);
  });

  it.each([
    ["codex", "Codex 0.171.0-alpha.13", "Claude Code"],
    ["claudeAgent", "Claude Code 2.1.330 with Agent SDK 0.3.321", "Codex"],
  ] as const)(
    "uses only the %s pin when the preset's runtime is unsupported",
    (harness, pin, other) => {
      const [preset] = gatewayPresetRows({ [codexId]: entry(harness, true) }, [
        {
          instanceId: codexId,
          driver: ProviderDriverKind.make(harness),
          gatewayStatus: { ...configured, readiness: "unavailable", reason: "unsupported-version" },
        },
      ]);
      const message = mFallback(gatewayPresetStatusMessage(preset!));
      expect(message).toContain(pin);
      expect(message).not.toContain(other);
    },
  );

  it("creates a named preset and omits the mutation key when reusing an existing key", () => {
    const key = Redacted.make("fixture-key");
    expect(gatewaySetupMutation("claudeAgent", "glm", "conflict", key)).toEqual({
      operation: "createPreset",
      harness: "claudeAgent",
      preset: "glm",
      label: "Claude Code · GLM",
    });
    expect(gatewaySetupMutation("claudeAgent", "glm", "replace", key)).toEqual({
      operation: "replaceVendorKey",
      vendor: "glm",
      key,
    });
    expect(gatewaySetupMutation("claudeAgent", "glm", "replace")).toBeUndefined();
    expect(gatewaySetupShowsKey("create", true)).toBe(false);
    expect(gatewaySetupShowsKey("create", undefined)).toBe(true);
    expect(gatewaySetupShowsKey("replace", true)).toBe(true);
    expect(gatewaySetupShowsKey("conflict", false)).toBe(false);
  });

  it("blocks image sends, including file-kind image attachments, only for a preset", () => {
    const ordinaryId = ProviderInstanceId.make("claudeAgent");
    const imageAttachment = { type: "image", mimeType: "image/png" };
    const fileImageAttachment = { type: "file", mimeType: "image/png" };
    const svgFileAttachment = { type: "file", mimeType: "IMAGE/SVG+XML" };
    const pdfFileAttachment = { type: "file", mimeType: "application/pdf" };
    const unknownAttachment = { type: "future-kind", mimeType: "image/png" };

    expect(gatewayImageBlockReason(claudeId, [])).toBeUndefined();
    expect(gatewayImageBlockReason(claudeId, [pdfFileAttachment])).toBeUndefined();
    expect(gatewayImageBlockReason(claudeId, [unknownAttachment])).toBeUndefined();
    expect(gatewayImageBlockReason(ordinaryId, [imageAttachment])).toBeUndefined();
    expect(gatewayImageBlockReason(ordinaryId, [fileImageAttachment])).toBeUndefined();
    expect(mFallback(gatewayImageBlockReason(claudeId, [imageAttachment])!)).toMatch(
      /remove the images/i,
    );
    expect(mFallback(gatewayImageBlockReason(claudeId, [fileImageAttachment])!)).toMatch(
      /remove the images/i,
    );
    expect(
      mFallback(gatewayImageBlockReason(claudeId, [pdfFileAttachment, svgFileAttachment])!),
    ).toMatch(/remove the images/i);
  });

  it.each([
    ["fixture-key", true],
    ["invalid key", false],
    ["", true],
  ])("empties the field on every submission, including validation failure", (input, valid) => {
    let field = input;
    const result = takeGatewayKey(field, () => {
      field = "";
    });
    expect(field).toBe("");
    if ("error" in result) {
      expect(valid).toBe(false);
      expect(mFallback(result.error)).toMatch(/valid coding plan key/i);
    } else {
      expect(valid).toBe(true);
      expect(result.key === undefined ? "" : Redacted.value(result.key)).toBe(input);
    }
  });

  it.each([
    ["credential-store-unavailable", /key store/i],
    ["credential-write-failed", /key/i],
    ["settings-unavailable", /settings/i],
    ["key-already-configured", /already/i],
    ["preset-not-found", /no longer exists/i],
    ["preset-policy-blocked", /policy/i],
    ["insecure-transport", /HTTPS/i],
  ] as const)("explains mutation error %s", (reason, message) => {
    const failure = gatewayMutationFailure(new GatewayConfigurationError({ reason }));
    expect(failure.reason).toBe(reason);
    expect(mFallback(failure.message)).toMatch(message);
  });

  it("uses safe fixed copy for privilege failures and never displays arbitrary exception text", () => {
    const denied = new EnvironmentAuthorizationError({
      requiredScope: "settings:write",
      message: "fixture detail",
    });
    expect(gatewayMutationFailure(denied).reason).toBe("read-only");
    expect(mFallback(gatewayMutationFailure(new Error("fixture detail")).message)).not.toContain(
      "fixture detail",
    );
  });
});
