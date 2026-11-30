import type {
  WsConnectCapabilities,
  WsConnectListMyTeamsResponse,
} from "@t3tools/contracts/wsConnectAuth";
import { Atom, type AtomRegistry } from "effect/reactivity";

import {
  getConnectRegistryAuthority,
  type DirectoryAdmission,
} from "../state/connectRegistryAuthority.ts";
import { CANCELLED, STALE } from "../state/connectRegistryRequest.ts";
import type { createWsConnectAuthClient } from "./wsConnectAuthClient.ts";
import { isWsConnectRequestError, WsConnectRequestError } from "./wsConnectHttp.ts";
import { wsConnectSettingsIssue, type WsConnectSettingsIssue } from "./wsConnectSettings.ts";

const emptyWsConnectCapabilities = {
  value: null,
  pending: false,
  issue: null,
  legacyWriteBlocked: false,
};

export const wsConnectSettingsCapabilitiesAtom = Atom.make<{
  readonly value: WsConnectCapabilities | null;
  readonly pending: boolean;
  readonly issue: WsConnectSettingsIssue | null;
  readonly legacyWriteBlocked: boolean;
}>(emptyWsConnectCapabilities).pipe(
  Atom.keepAlive,
  Atom.withLabel("ws-connect:settings-capabilities"),
);

export const emptyWsConnectMyTeams = { value: null, issue: null };
export const wsConnectMyTeamsAtom = Atom.make<{
  readonly value: WsConnectListMyTeamsResponse | null;
  readonly issue: WsConnectSettingsIssue | null;
}>(emptyWsConnectMyTeams).pipe(Atom.keepAlive, Atom.withLabel("ws-connect:my-teams"));

type RelayClient = Pick<ReturnType<typeof createWsConnectAuthClient>, "discover" | "listMyTeams">;

export interface WsConnectRelayData {
  readonly capabilities: (refresh?: boolean) => Promise<WsConnectCapabilities>;
  readonly listMyTeams: (
    refresh?: boolean,
    signal?: AbortSignal,
    admit?: DirectoryAdmission,
  ) => Promise<WsConnectListMyTeamsResponse>;
  readonly invalidateDiscovery: () => void;
  readonly refreshTeamAccess: () => Promise<WsConnectListMyTeamsResponse | null>;
}

export function createWsConnectRelayStore(
  registry: AtomRegistry.AtomRegistry,
  readClient: () => RelayClient | undefined,
  readToken: () => string | undefined,
  onUnauthorized: () => void | Promise<void>,
) {
  let session = {};
  let capabilitiesValid = false;
  let capabilitiesRequest: Promise<WsConnectCapabilities> | undefined;
  const authority = getConnectRegistryAuthority(registry);

  const unavailable = () => new WsConnectRequestError({ status: "unavailable" });

  function loadCapabilities(refresh = false, preserveInvitations = false) {
    const previous = registry.get(wsConnectSettingsCapabilitiesAtom);
    if (capabilitiesRequest) return capabilitiesRequest;
    if (!refresh && capabilitiesValid && previous.value) return Promise.resolve(previous.value);
    const client = readClient();
    if (!client) return Promise.reject(unavailable());

    const request = client
      .discover()
      .then(
        (discovered) => {
          if (capabilitiesRequest !== request) throw unavailable();
          const latest = registry.get(wsConnectSettingsCapabilitiesAtom);
          const value =
            latest.legacyWriteBlocked && (preserveInvitations || latest.value !== previous.value)
              ? { ...discovered, accountAdminV2: true }
              : discovered;
          capabilitiesValid = true;
          registry.set(wsConnectSettingsCapabilitiesAtom, {
            value,
            pending: false,
            issue: null,
            legacyWriteBlocked: value.accountAdminV2 === true && latest.legacyWriteBlocked,
          });
          return value;
        },
        (error: unknown) => {
          if (capabilitiesRequest === request) {
            capabilitiesValid = false;
            registry.set(wsConnectSettingsCapabilitiesAtom, {
              ...registry.get(wsConnectSettingsCapabilitiesAtom),
              pending: false,
              issue: wsConnectSettingsIssue(error),
            });
          }
          throw error;
        },
      )
      .finally(() => {
        if (capabilitiesRequest === request) capabilitiesRequest = undefined;
      });
    capabilitiesRequest = request;
    registry.set(wsConnectSettingsCapabilitiesAtom, { ...previous, pending: true, issue: null });
    return request;
  }

  function loadTeams(
    token: string,
    refresh = false,
    signal?: AbortSignal,
    admit?: DirectoryAdmission,
  ): Promise<WsConnectListMyTeamsResponse> {
    const client = readClient();
    const scope = session;
    const current = () => session === scope && readClient() === client && readToken() === token;
    if (!client || !current()) return Promise.reject(unavailable());
    return authority
      .readDirectory(
        {
          ...(admit ? { admit } : {}),
          current,
          request: (transportSignal, start) => {
            if (!current() || !start() || !current()) return Promise.reject(STALE);
            return client.listMyTeams(token, transportSignal);
          },
          publish: (result) => {
            if (!current()) return;
            if (result.ok) {
              registry.set(wsConnectMyTeamsAtom, { value: result.value, issue: null });
            } else if (isWsConnectRequestError(result.error) && result.error.status === 401) {
              void onUnauthorized();
            } else {
              registry.set(wsConnectMyTeamsAtom, {
                value: registry.get(wsConnectMyTeamsAtom).value,
                issue: wsConnectSettingsIssue(result.error),
              });
            }
          },
        },
        refresh,
        signal,
      )
      .catch((error: unknown) => {
        throw error === CANCELLED || error === STALE ? unavailable() : error;
      });
  }

  return {
    loadCapabilities,
    pendingCapabilities: () => capabilitiesRequest,
    loadTeams,
    invalidateTeams: () => authority.invalidateDirectory(),
    invalidateDiscovery() {
      capabilitiesValid = false;
      authority.expireDirectoryCache();
    },
    reset(originChanged: boolean) {
      session = {};
      capabilitiesValid = false;
      capabilitiesRequest = undefined;
      authority.resetDirectory();
      registry.set(wsConnectMyTeamsAtom, emptyWsConnectMyTeams);
      registry.set(
        wsConnectSettingsCapabilitiesAtom,
        originChanged
          ? emptyWsConnectCapabilities
          : {
              ...registry.get(wsConnectSettingsCapabilitiesAtom),
              pending: false,
              issue: null,
              legacyWriteBlocked: false,
            },
      );
    },
  };
}
