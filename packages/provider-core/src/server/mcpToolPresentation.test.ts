import { describe, expect, it } from "@effect/vitest";
import { mcpToolPresentation } from "./mcpToolPresentation.ts";

describe("mcpToolPresentation", () => {
  it("omits media in a provider display name without changing its source key", () => {
    expect(
      mcpToolPresentation({
        serverName: "weather",
        serverDisplayName: "Weather data:image/png;base64,V0VBVEhFUg==",
        toolName: "get_weather",
      }).toolSource,
    ).toEqual({ key: "mcp:weather", name: "Weather [image omitted]", kind: "integration" });
  });

  it.each([
    "javascript:alert(1)",
    "file:///tmp/logo.png",
    "not a URL",
    "https://example.com/" + "x".repeat(4096),
  ])("ignores an invalid logo %s", (iconUrl) => {
    expect(
      mcpToolPresentation({
        serverName: "weather",
        toolName: "get_weather",
        iconUrl,
        title: "x".repeat(161),
      }),
    ).toEqual({
      title: "get weather",
      toolSource: { key: "mcp:weather", name: "weather", kind: "integration" },
    });
  });
});
