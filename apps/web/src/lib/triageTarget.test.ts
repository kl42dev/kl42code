import { describe, expect, it } from "vite-plus/test";

import { pickTriageEnvironment } from "./triageTarget";

describe("pickTriageEnvironment", () => {
  it("skips a primary machine whose server lacks triage", () => {
    expect(
      pickTriageEnvironment({
        onScreen: null,
        primary: "old-primary",
        connected: ["old-primary", "new-remote"],
        inScope: () => true,
        supportsTriage: (environmentId) => environmentId === "new-remote",
      }),
    ).toBe("new-remote");
  });

  it("prefers a capable primary over other capable machines", () => {
    expect(
      pickTriageEnvironment({
        onScreen: null,
        primary: "primary",
        connected: ["remote", "primary"],
        inScope: () => true,
        supportsTriage: () => true,
      }),
    ).toBe("primary");
  });

  it("never picks a machine that the thread list does not cover", () => {
    const pick = (covered: ReadonlyArray<string>) =>
      pickTriageEnvironment({
        onScreen: "laptop",
        primary: "laptop",
        connected: ["laptop", "studio"],
        inScope: (environmentId) => covered.includes(environmentId),
        supportsTriage: () => true,
      });
    expect(pick(["studio"])).toBe("studio");
    expect(pick([])).toBeNull();
  });
});
