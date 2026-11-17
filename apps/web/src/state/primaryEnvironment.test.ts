import { activeConnectionRoute, isClientHostEnvironment } from "./clientHostEnvironment";
import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  type ConnectionTarget,
  PrimaryConnectionTarget,
  SshConnectionTarget,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { createThemeEnvironmentIdAtom } from "./primaryEnvironment";

const PRIMARY = EnvironmentId.make("primary");
const SERVICE = EnvironmentId.make("service");
const REMOTE = EnvironmentId.make("remote");

function themeEnvironmentId(input: {
  primary: EnvironmentId | null;
  host: string | null;
  catalog: ReadonlyArray<EnvironmentId>;
}) {
  const atom = createThemeEnvironmentIdAtom({
    primaryEnvironmentIdAtom: Atom.make(input.primary),
    hostEnvironmentIdAtom: Atom.make(input.host),
    catalogValueAtom: Atom.make({ entries: new Map(input.catalog.map((id) => [id, null])) }),
  });
  return AtomRegistry.make().get(atom);
}

describe("themeEnvironmentIdAtom", () => {
  it("prefers the primary environment over this machine's background service", () => {
    expect(
      themeEnvironmentId({ primary: PRIMARY, host: "service", catalog: [PRIMARY, SERVICE] }),
    ).toBe(PRIMARY);
  });

  it("uses the connected background service sharing the app's T3 home when there is no primary", () => {
    expect(themeEnvironmentId({ primary: null, host: "service", catalog: [REMOTE, SERVICE] })).toBe(
      SERVICE,
    );
  });

  it("uses no environment when that service is not among the connections", () => {
    expect(themeEnvironmentId({ primary: null, host: "service", catalog: [REMOTE] })).toBeNull();
    expect(themeEnvironmentId({ primary: null, host: null, catalog: [REMOTE] })).toBeNull();
  });
});

it("recognizes environments that share this client's loopback, excluding remote and forwarded ones", () => {
  const route = (target: ConnectionTarget, httpBaseUrl?: string) => ({
    target,
    profile:
      httpBaseUrl === undefined || target._tag !== "BearerConnectionTarget"
        ? Option.none()
        : Option.some(
            new BearerConnectionProfile({
              connectionId: target.connectionId,
              environmentId: target.environmentId,
              label: target.label,
              httpBaseUrl,
              wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
            }),
          ),
  });
  const primary = (httpBaseUrl: string) =>
    route(
      new PrimaryConnectionTarget({
        environmentId: PRIMARY,
        label: "Local",
        httpBaseUrl,
        wsBaseUrl: "ws://localhost/ws",
      }),
    );
  const bearer = (connectionId: string, httpBaseUrl: string) =>
    route(
      new BearerConnectionTarget({ environmentId: REMOTE, label: "Saved", connectionId }),
      httpBaseUrl,
    );
  const ssh = route(
    new SshConnectionTarget({ environmentId: REMOTE, label: "SSH", connectionId: "ssh-1" }),
  );
  const relay = route(new RelayConnectionTarget({ environmentId: REMOTE, label: "Relay" }));
  const cases = [
    ["desktop host service", SERVICE, "service", null, true, true],
    ["remote web primary", REMOTE, "service", primary("https://remote.example"), false, false],
    ["web primary on localhost", PRIMARY, null, primary("http://localhost:3000"), false, true],
    ["web primary on 127.0.0.1", PRIMARY, null, primary("http://127.0.0.1:3000"), false, true],
    ["desktop primary", PRIMARY, null, primary("https://remote.example"), true, true],
    ["unknown route", REMOTE, null, null, true, false],
    [
      "desktop WSL backend",
      REMOTE,
      null,
      bearer("local:wsl:Ubuntu", "http://172.24.66.27:3773"),
      true,
      true,
    ],
    [
      "WSL id outside desktop",
      REMOTE,
      null,
      bearer("local:wsl:Ubuntu", "http://172.24.66.27:3773"),
      false,
      false,
    ],
    [
      "web bearer on localhost",
      REMOTE,
      null,
      bearer("saved", "http://localhost:3773"),
      false,
      true,
    ],
    [
      "desktop bearer on localhost",
      REMOTE,
      null,
      bearer("saved", "http://127.0.0.1:3773"),
      true,
      true,
    ],
    ["LAN bearer", REMOTE, null, bearer("saved", "http://192.168.1.25:3773"), true, false],
    ["SSH forward", REMOTE, "service", ssh, true, false],
    ["relay", REMOTE, "service", relay, true, false],
  ] as const;
  for (const [name, environmentId, host, candidate, desktop, expected] of cases) {
    expect([name, isClientHostEnvironment(environmentId, host, candidate, desktop)]).toEqual([
      name,
      expected,
    ]);
  }

  const lan = bearer("lan", "http://192.168.1.25:3773");
  const loopback = bearer("loopback", "http://localhost:3773");
  const entry = { ...lan, alternateRoutes: [loopback, ssh], enabled: true };
  expect(activeConnectionRoute(entry, loopback.target)).toBe(loopback);
  expect(activeConnectionRoute(entry, ssh.target)).toBe(ssh);
  expect(activeConnectionRoute(entry, null).target).toBe(lan.target);
});
