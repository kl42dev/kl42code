import { DEFAULT_SERVER_SETTINGS, EnvironmentId, SecretProviderId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  planWsurfPairingTokenCommit,
  planWsurfSocketPathCommit,
  summarizeWsurfPreviewHostTargets,
  wsurfPairingTokenStatus,
  wsurfTargetIdsKey,
} from "./wsurfPreviewHost.logic";

const REDACTED = "\u2022\u2022\u2022\u2022\u2022\u2022";

describe("wsurfPreviewHost.logic", () => {
  it("classifies empty, literal, and secret-reference pairing tokens", () => {
    expect(wsurfPairingTokenStatus("")).toEqual({ configured: false, kind: "empty" });
    expect(wsurfPairingTokenStatus("   ")).toEqual({ configured: false, kind: "empty" });
    expect(wsurfPairingTokenStatus(REDACTED)).toEqual({ configured: true, kind: "literal" });
    expect(
      wsurfPairingTokenStatus({
        provider: SecretProviderId.make("onepassword"),
        reference: "op://vault/wsurf/token",
      }),
    ).toEqual({ configured: true, kind: "reference", provider: "onepassword" });
  });

  it("ignores blank, whitespace-only, and redacted marker commits while trimming real tokens", () => {
    expect(planWsurfPairingTokenCommit("")).toBeNull();
    expect(planWsurfPairingTokenCommit("   ")).toBeNull();
    expect(planWsurfPairingTokenCommit(REDACTED)).toBeNull();
    expect(planWsurfPairingTokenCommit(` ${REDACTED} `)).toBeNull();
    expect(planWsurfPairingTokenCommit("  wsurf_tok_123  ")).toEqual({
      pairingToken: "wsurf_tok_123",
    });
  });

  it("skips unchanged socket paths unless targets are mixed", () => {
    expect(planWsurfSocketPathCommit("", "   ", false)).toBeNull();
    expect(planWsurfSocketPathCommit("/tmp/custom.sock", " /tmp/custom.sock ", false)).toBeNull();
    expect(planWsurfSocketPathCommit("/tmp/custom.sock", "", false)).toEqual({ socketPath: "" });
    expect(planWsurfSocketPathCommit("", " /tmp/a.sock ", false)).toEqual({
      socketPath: "/tmp/a.sock",
    });
    expect(planWsurfSocketPathCommit("", "", true)).toEqual({ socketPath: "" });
  });

  it("summarizes mixed fields and configured tokens across multiple environments", () => {
    const first = {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        wsurfPreviewHost: {
          enabled: true,
          socketPath: "",
          pairingToken: REDACTED,
          access: "control" as const,
        },
      },
    };
    const second = {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        wsurfPreviewHost: {
          enabled: true,
          socketPath: "/tmp/b.sock",
          pairingToken: "",
          access: "developer" as const,
        },
      },
    };

    expect(
      summarizeWsurfPreviewHostTargets([first, second], first.settings.wsurfPreviewHost),
    ).toEqual({
      enabledMixed: false,
      socketPathMixed: true,
      accessMixed: true,
      pairingTokenMixed: true,
      anyTokenConfigured: true,
    });
    expect(summarizeWsurfPreviewHostTargets([second], second.settings.wsurfPreviewHost)).toEqual({
      enabledMixed: false,
      socketPathMixed: false,
      accessMixed: false,
      pairingTokenMixed: false,
      anyTokenConfigured: false,
    });
  });

  it("keys destination environment sets independently of order and changes on membership change", () => {
    const macA = { environmentId: EnvironmentId.make("mac-a") };
    const macB = { environmentId: EnvironmentId.make("mac-b") };
    expect(wsurfTargetIdsKey([macB, macA])).toBe(wsurfTargetIdsKey([macA, macB]));
    expect(wsurfTargetIdsKey([macA])).not.toBe(wsurfTargetIdsKey([macB]));
    expect(wsurfTargetIdsKey([macA])).not.toBe(wsurfTargetIdsKey([macA, macB]));
  });
});
