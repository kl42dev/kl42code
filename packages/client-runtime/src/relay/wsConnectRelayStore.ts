import type {
  WsConnectCapabilities,
  WsConnectListMyTeamsResponse,
} from "@t3tools/contracts/wsConnectAuth";
import { Atom, type AtomRegistry } from "effect/reactivity";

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
  readonly listMyTeams: (refresh?: boolean) => Promise<WsConnectListMyTeamsResponse>;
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
  let teamsValid = false;
  let teamsRequest:
    | {
        readonly token: string;
        readonly promise: Promise<WsConnectListMyTeamsResponse>;
        readonly abort: AbortController;
      }
    | undefined;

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

  function loadTeams(token: string, refresh = false): Promise<WsConnectListMyTeamsResponse> {
    const client = readClient();
    const scope = session;
    const current = () => session === scope && readClient() === client && readToken() === token;
    if (!client || !current()) return Promise.reject(unavailable());
    if (!refresh && teamsRequest?.token === token) return teamsRequest.promise;
    if (teamsRequest) invalidateTeams();
    const previous = registry.get(wsConnectMyTeamsAtom);
    if (!refresh && teamsValid && previous.value) return Promise.resolve(previous.value);

    const superseded = () => {
      const latest = registry.get(wsConnectMyTeamsAtom);
      return (
        teamsRequest?.promise ??
        (teamsValid && latest.value ? latest.value : Promise.reject(unavailable()))
      );
    };
    const abort = new AbortController();
    const promise: Promise<WsConnectListMyTeamsResponse> = client
      .listMyTeams(token, abort.signal)
      .then(
        (value) => {
          if (!current()) throw unavailable();
          if (teamsRequest?.promise !== promise) return superseded();
          teamsValid = true;
          registry.set(wsConnectMyTeamsAtom, { value, issue: null });
          return value;
        },
        async (error: unknown) => {
          if (!current()) throw unavailable();
          if (teamsRequest?.promise !== promise) return superseded();
          if (isWsConnectRequestError(error) && error.status === 401) {
            await onUnauthorized();
          } else {
            teamsValid = false;
            registry.set(wsConnectMyTeamsAtom, {
              value: previous.value,
              issue: wsConnectSettingsIssue(error),
            });
          }
          throw error;
        },
      )
      .finally(() => {
        if (teamsRequest?.promise === promise) teamsRequest = undefined;
      });
    teamsRequest = { token, promise, abort };
    return promise;
  }

  function invalidateTeams() {
    teamsValid = false;
    const obsolete = teamsRequest;
    teamsRequest = undefined;
    obsolete?.abort.abort();
  }

  return {
    loadCapabilities,
    pendingCapabilities: () => capabilitiesRequest,
    loadTeams,
    invalidateTeams,
    invalidateDiscovery() {
      capabilitiesValid = false;
      teamsValid = false;
    },
    reset(originChanged: boolean) {
      session = {};
      capabilitiesValid = false;
      capabilitiesRequest = undefined;
      invalidateTeams();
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
