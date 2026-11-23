import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vite-plus/test";
import {
  providerEndpointMutation,
  readProviderEndpointSettings,
  type ProviderEndpointDraft,
} from "./providerEndpointSettings.ts";

const instanceId = ProviderInstanceId.make("claude_endpoint");
const baseUrl = "https://gateway.example";
const savedInstance = {
  driver: ProviderDriverKind.make("claudeAgent"),
  config: { endpointUrl: baseUrl, endpointCredentialKind: "apiKey", endpointCredential: "••••••" },
};
const blankDraft: ProviderEndpointDraft = {
  baseUrl,
  credential: "",
  credentialKind: "apiKey",
  ignoreMachineProviderVariables: false,
};

describe("readProviderEndpointSettings", () => {
  it.each([
    { driver: "claudeAgent", config: undefined, isolated: false },
    { driver: "codex", config: { setupMode: "existing" }, isolated: false },
    { driver: "codex", config: { setupMode: "managed" }, isolated: true },
    {
      driver: "codex",
      config: { setupMode: "managed", ignoreMachineProviderVariables: false },
      isolated: false,
    },
  ])("reads machine isolation for $driver ($config)", ({ driver, config, isolated }) => {
    const saved = readProviderEndpointSettings({ driver: ProviderDriverKind.make(driver), config });
    expect(saved).toEqual({
      baseUrl: "",
      credentialKind: "apiKey",
      credentialSet: false,
      ignoreMachineProviderVariables: isolated,
    });
  });

  it("recognizes a redacted credential without returning its value", () => {
    expect(readProviderEndpointSettings(savedInstance)).toEqual({
      baseUrl,
      credentialKind: "apiKey",
      credentialSet: true,
      ignoreMachineProviderVariables: false,
    });
  });
});

describe("providerEndpointMutation", () => {
  it("requires a replacement before changing the kind of a saved credential", () => {
    const submission = providerEndpointMutation(
      instanceId,
      savedInstance,
      {
        baseUrl,
        credential: "   ",
        credentialKind: "token",
        ignoreMachineProviderVariables: false,
      },
      "save",
    );
    expect(submission).toMatchObject({ error: expect.any(String) });
  });

  it("keeps the credential on an unchanged kind and preserves unrelated settings", () => {
    const instance = {
      ...savedInstance,
      config: { ...savedInstance.config, homePath: "/fixture/claude" },
    };
    expect(
      providerEndpointMutation(
        instanceId,
        instance,
        { ...blankDraft, baseUrl: `  ${baseUrl}/v1  `, ignoreMachineProviderVariables: true },
        "save",
      ),
    ).toEqual({
      mutation: {
        operation: "upsert",
        instanceId,
        instance: {
          ...instance,
          config: { ...instance.config, ignoreMachineProviderVariables: true },
        },
        endpointUpdate: { baseUrl: `${baseUrl}/v1` },
      },
    });
  });

  it.each([
    { driver: "claudeAgent", kind: "token" },
    { driver: "codex", kind: "apiKey" },
  ])("uses the right kind for a replacement credential on $driver", ({ driver, kind }) => {
    const fixtureCredential = "fake-endpoint-replacement";
    const submission = providerEndpointMutation(
      instanceId,
      { ...savedInstance, driver: ProviderDriverKind.make(driver) },
      { ...blankDraft, credential: ` ${fixtureCredential} `, credentialKind: "token" },
      "save",
    );
    if (!("mutation" in submission) || submission.mutation.operation !== "upsert") {
      throw new Error("Expected an endpoint update");
    }
    const credential = submission.mutation.endpointUpdate?.credential;
    expect(credential?.kind).toBe(kind);
    expect(credential != null && Redacted.value(credential.value) === fixtureCredential).toBe(true);
  });

  it.each([
    { action: "clearCredential", endpointUpdate: { baseUrl, credential: null } },
    { action: "clearEndpoint", endpointUpdate: null },
  ] as const)("uses saved fields on $action", ({ action, endpointUpdate }) => {
    expect(
      providerEndpointMutation(
        instanceId,
        savedInstance,
        { ...blankDraft, baseUrl: "https://unsaved.example", ignoreMachineProviderVariables: true },
        action,
      ),
    ).toEqual({
      mutation: { operation: "upsert", instanceId, instance: savedInstance, endpointUpdate },
    });
  });

  it("rejects a URL with a query before sending any change", () => {
    const submission = providerEndpointMutation(
      instanceId,
      savedInstance,
      { ...blankDraft, baseUrl: `${baseUrl}?query=value` },
      "save",
    );
    expect(submission).toMatchObject({ error: expect.any(String) });
  });
});
