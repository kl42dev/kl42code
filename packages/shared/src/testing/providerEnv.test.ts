import { expect, it, onTestFinished, vi } from "vite-plus/test";

it("keeps a requested Vault storage qualification when sanitizing the test environment", async () => {
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv("T3CODE_TEST_KEEP_PROVIDER_ENV", undefined);
  vi.stubEnv("T3CODE_QUALIFY_CONVERSION_STORAGE", "1");
  vi.stubEnv("T3CODE_TEST_UNLISTED", "1");

  vi.resetModules();
  await import("./providerEnv.ts");

  expect(process.env.T3CODE_QUALIFY_CONVERSION_STORAGE).toBe("1");
  expect(process.env.T3CODE_TEST_UNLISTED).toBeUndefined();
});
