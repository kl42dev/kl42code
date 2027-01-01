import { describe, expect, it } from "vite-plus/test";

import { pickTriageEnvironment } from "./triageTarget";

describe("pickTriageEnvironment", () => {
  it("triages the machine on screen", () => {
    expect(
      pickTriageEnvironment({
        onScreen: "laptop",
        connected: ["desktop", "laptop"],
        inScope: () => true,
        supportsTriage: () => true,
      }),
    ).toBe("laptop");
  });

  it("with nothing on screen, skips connected machines whose server lacks triage", () => {
    expect(
      pickTriageEnvironment({
        onScreen: null,
        connected: ["old-server", "new-server"],
        inScope: () => true,
        supportsTriage: (environmentId) => environmentId === "new-server",
      }),
    ).toBe("new-server");
  });

  it("never picks a machine that the thread list does not cover", () => {
    const pick = (covered: ReadonlyArray<string>) =>
      pickTriageEnvironment({
        onScreen: "laptop",
        connected: ["laptop", "studio"],
        inScope: (environmentId) => covered.includes(environmentId),
        supportsTriage: () => true,
      });
    expect(pick(["studio"])).toBe("studio");
    expect(pick([])).toBeNull();
  });
});
