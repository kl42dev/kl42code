import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  getProviderSummary,
  getProviderVersionAdvisoryPresentation,
  getProviderStatusKey,
} from "./providerStatus";

const provider: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", label: "ChatGPT" },
  checkedAt: "2026-08-23T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

describe("getProviderSummary", () => {
  it.each([
    ["endpointHomeSignIn", "Uses sign-in from the Claude config folder"],
    ["instanceEndpoint", "Uses the instance's credential"],
  ])("describes the selected credential for an unverified endpoint (%s)", (type, label) => {
    expect(getProviderSummary({ ...provider, auth: { status: "unknown", type } })).toEqual({
      headline: label,
      detail: null,
    });
  });

  it("does not hide a provider error behind a previous authenticated state", () => {
    expect(
      getProviderSummary({
        ...provider,
        status: "error",
        message: "The provider process failed to start.",
      }),
    ).toEqual({
      headline: "Unavailable",
      detail: "The provider process failed to start.",
    });
  });

  it("keeps authentication failures actionable when their provider status is error", () => {
    expect(
      getProviderSummary({
        ...provider,
        status: "error",
        auth: { status: "unauthenticated" },
        message: "Run codex login.",
      }),
    ).toEqual({
      headline: "Not authenticated",
      detail: "Run codex login.",
    });
  });

  it("gives a managed host's own reason instead of a missing CLI", () => {
    expect(
      getProviderSummary({
        ...provider,
        driver: ProviderDriverKind.make("piDurable"),
        installed: false,
        status: "error",
        auth: { status: "unknown" },
        managedHost: {
          phase: "unavailable",
          reason: "credential-unavailable",
          activeCount: 0,
          parkedCount: 0,
        },
      }),
    ).toEqual({
      headline: "Unavailable",
      detail: "The saved secret reference did not return a usable API key.",
    });
  });

  it("shows old-pin drain while the configured provider remains installed and authenticated", () => {
    const draining = {
      ...provider,
      driver: ProviderDriverKind.make("piDurable"),
      startAvailability: "unavailable",
      managedHost: {
        phase: "running",
        activeCount: 1,
        parkedCount: 0,
        recovery: { state: "draining" },
      },
    } as const satisfies ServerProvider;
    expect(getProviderStatusKey(draining)).toBe("warning");
    expect(getProviderSummary(draining)).toMatchObject({
      headline: "Finishing work on the previous version",
    });
  });

  it("shows live recovery, drain, stopping, and held-queue status for disabled or orphan Pi Durable hosts", () => {
    const epoch = "94184713-3664-4f01-8889-a4576eb7acd1";
    const orphanBlocked = {
      ...provider,
      driver: ProviderDriverKind.make("piDurable"),
      enabled: false,
      installed: false,
      status: "disabled",
      message: "This host has no configured provider instance.",
      managedHost: {
        phase: "recovery-required",
        activeCount: 0,
        parkedCount: 0,
        countsKnown: false,
        recovery: { state: "blocked", blocker: "credential-unavailable" },
        removalBlocked: true,
      },
    } as const satisfies ServerProvider;
    expect(getProviderStatusKey(orphanBlocked)).toBe("error");
    expect(getProviderSummary(orphanBlocked)).toEqual({
      headline: "Recovery required",
      detail: "The saved secret reference did not return a usable API key.",
    });

    const disabledDraining = {
      ...orphanBlocked,
      message: undefined,
      managedHost: {
        phase: "running",
        activeCount: 1,
        parkedCount: 0,
        epoch,
        recovery: { state: "draining" },
      },
    } as const satisfies ServerProvider;
    expect(getProviderStatusKey(disabledDraining)).toBe("warning");
    expect(getProviderSummary(disabledDraining)).toEqual({
      headline: "Finishing work on the previous version",
      detail: null,
    });

    const disabledStoppedHeld = {
      ...orphanBlocked,
      message: undefined,
      managedHost: {
        phase: "stopped",
        activeCount: 0,
        parkedCount: 0,
        queueHeld: true,
      },
    } as const satisfies ServerProvider;
    expect(getProviderStatusKey(disabledStoppedHeld)).toBe("warning");
    expect(getProviderSummary(disabledStoppedHeld)).toEqual({
      headline: "Stopped",
      detail: "Queue held after Stop",
    });
  });

  it("prefers live recovery or held-queue detail over stale provider.message when not installed", () => {
    const gateClosedRecovering = {
      ...provider,
      driver: ProviderDriverKind.make("piDurable"),
      enabled: true,
      installed: false,
      status: "error",
      message: "Pi Durable is disabled on this server.",
      managedHost: {
        phase: "recovery-required",
        activeCount: 0,
        parkedCount: 0,
        countsKnown: false,
        reason: "stop-stalled",
        recovery: { state: "blocked", blocker: "stop-stalled" },
        queueHeld: true,
      },
    } as const satisfies ServerProvider;
    expect(getProviderSummary(gateClosedRecovering)).toEqual({
      headline: "Recovery required",
      detail: "The host has not finished stopping.",
    });
  });
});

describe("Antigravity with unchecked sign-in", () => {
  const unchecked: ServerProvider = {
    ...provider,
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    status: "warning",
    auth: { status: "unknown" },
    message: "Antigravity is installed. Google account access is not checked yet.",
  };

  it("presents an unchecked Google sign-in neutrally without claiming authentication is required", () => {
    for (const auth of [unchecked.auth, { status: "unknown", type: "oauth-personal" }] as const) {
      const candidate = { ...unchecked, auth };
      expect.soft(getProviderSummary(candidate)).toEqual({
        headline: "Installed · Sign-in not checked",
        detail: unchecked.message,
      });
      expect(getProviderStatusKey(candidate)).toBe("neutral");
    }
  });

  // regression: #18623 neutral unchecked-sign-in display must not mask real warnings
  it("preserves actionable warnings, failures and disabled states outside unchecked Google sign-in", () => {
    const cases = [
      {
        name: "confirmed sign-out",
        change: { auth: { status: "unauthenticated" } },
        headline: "Not authenticated",
        status: "warning",
      },
      {
        name: "warning despite known authentication",
        change: { auth: { status: "authenticated" } },
        headline: "Needs attention",
        status: "warning",
      },
      {
        name: "probe failure",
        change: { status: "error" },
        headline: "Unavailable",
        status: "error",
      },
      {
        name: "missing CLI",
        change: { installed: false },
        headline: "Not found",
        status: "warning",
      },
      {
        name: "API key authentication",
        change: { auth: { status: "unknown", type: "gemini-api-key" } },
        headline: "Needs attention",
        status: "warning",
      },
      {
        name: "Agent Platform authentication",
        change: { auth: { status: "unknown", type: "agent-platform" } },
        headline: "Needs attention",
        status: "warning",
      },
      {
        name: "another provider",
        change: { driver: provider.driver },
        headline: "Needs attention",
        status: "warning",
      },
      {
        name: "disabled provider",
        change: { enabled: false },
        headline: "Disabled",
        status: "disabled",
      },
    ] as const;
    for (const { name, change, headline, status } of cases) {
      const candidate = { ...unchecked, ...change };
      expect.soft(getProviderSummary(candidate).headline, name).toBe(headline);
      expect.soft(getProviderStatusKey(candidate), name).toBe(status);
    }
  });
});

it("does not suggest copying a command that installs an incompatible latest version", () => {
  const advisory = {
    status: "behind_latest" as const,
    currentVersion: "1.0.0",
    latestVersion: "2.0.0",
    updateCommand: "npm install -g fixture@latest",
    canUpdate: true,
    checkedAt: provider.checkedAt,
    message: null,
  };
  const compatibility = {
    status: "supported" as const,
    latestVersionStatus: "broken" as const,
    message: null,
    recommendedRange: null,
    recommendedVersion: null,
  };
  expect(getProviderVersionAdvisoryPresentation(advisory, compatibility)).toBeNull();
  expect(
    getProviderVersionAdvisoryPresentation(advisory, { ...compatibility, status: "broken" }, false),
  ).toBeNull();
  expect(
    getProviderVersionAdvisoryPresentation(advisory, {
      ...compatibility,
      latestVersionStatus: "supported",
    }),
  ).not.toBeNull();
});

it("does not offer an update that cannot change a limited-support version", () => {
  // OpenCode 1.18.35 is the newest `opencode-ai`; the recommended 2.x ships as another package.
  const advisory = {
    status: "current" as const,
    currentVersion: "1.18.35",
    latestVersion: "1.18.35",
    updateCommand: "npm install -g opencode-ai@latest",
    canUpdate: true,
    checkedAt: provider.checkedAt,
    message: null,
  };
  const compatibility = {
    status: "graceful" as const,
    latestVersionStatus: "graceful" as const,
    message: null,
    recommendedRange: ">=2.0.18",
    recommendedVersion: null,
  };
  expect(getProviderVersionAdvisoryPresentation(advisory, compatibility)).toEqual({
    title: "Limited support",
    detail: "Use >=2.0.18 for full support.",
    updateCommand: null,
    emphasis: "normal",
    targetVersion: null,
  });
  expect(
    getProviderVersionAdvisoryPresentation(
      { ...advisory, status: "behind_latest", currentVersion: "1.18.34" },
      compatibility,
    )?.updateCommand,
  ).toBe(advisory.updateCommand);
});

it("shows compatibility in the version popover even when the installed version is current", () => {
  const advisory = {
    status: "current" as const,
    currentVersion: "2.0.0",
    latestVersion: "2.0.0",
    updateCommand: "npm install -g fixture@latest",
    canUpdate: true,
    checkedAt: provider.checkedAt,
    message: null,
  };
  const compatibility = {
    status: "broken" as const,
    latestVersionStatus: "broken" as const,
    message: "This version drops turns. Use 1.9.0.",
    recommendedRange: null,
    recommendedVersion: "1.9.0",
  };
  expect(getProviderVersionAdvisoryPresentation(advisory, compatibility)).toEqual({
    title: "Known broken version",
    detail: compatibility.message,
    updateCommand: null,
    emphasis: "strong",
    targetVersion: "1.9.0",
  });
  expect(
    getProviderVersionAdvisoryPresentation(undefined, {
      ...compatibility,
      status: "graceful",
      recommendedVersion: null,
      recommendedRange: ">=2.1.0",
      message: null,
    }),
  ).toEqual({
    title: "Limited support",
    detail: "Use >=2.1.0 for full support.",
    updateCommand: null,
    emphasis: "normal",
    targetVersion: null,
  });
});
