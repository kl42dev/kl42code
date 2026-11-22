import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { providerEndpointMutation } from "./providerEndpointSettings.ts";

const instanceId = ProviderInstanceId.make("claude_endpoint");
const baseUrl = "https://gateway.example";
const savedInstance = {
  driver: ProviderDriverKind.make("claudeAgent"),
  config: { endpointUrl: baseUrl, endpointCredentialKind: "apiKey", endpointCredential: "••••••" },
};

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
});
