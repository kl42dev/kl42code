import { EnvironmentAuthorizationError } from "@t3tools/contracts";
import {
  CONNECT_REGISTRY_SPACE_HEADER,
  ConnectRegistryConflictError,
  ConnectRegistryDisabledError,
  ConnectRegistryInvalidRevisionError,
  ConnectRegistryInvalidSpaceError,
  ConnectRegistryLimitExceededError,
  ConnectRegistryNotFoundError,
  ConnectRegistrySkillQueryError,
  ConnectRegistrySpaceForbiddenError,
  type ConnectRegistryScope,
} from "@t3tools/contracts/connectRegistry";
import type { LibraryRevisionFile } from "@t3tools/contracts/library";
import { LibraryOperationError } from "@t3tools/contracts/libraryRpc";
import { RelayAuthInvalidError, RelayInternalError } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClientError from "effect/http/HttpClientError";

import type * as ManagedRelay from "../relay/managedRelay.ts";
import { ManagedRelaySessionError } from "../relay/managedRelayState.ts";
import { isWsConnectRequestError } from "../relay/wsConnectHttp.ts";
import type { ConnectRegistryFailure } from "./connectRegistry.ts";

export type RegistryApi = NonNullable<ManagedRelay.ManagedRelayClient["Service"]["registry"]>;
export interface RegistryHeaders {
  readonly authorization: string;
  readonly [CONNECT_REGISTRY_SPACE_HEADER]?: ConnectRegistryScope;
}

export const STALE = Symbol("connect-registry-stale");
export const ORIGIN_CHANGED = Symbol("connect-registry-origin-changed");
export const CANCELLED = Symbol("connect-registry-cancelled");
export const CLIENT_MISSING = Symbol("connect-registry-client-missing");

const isDisabled = Schema.is(ConnectRegistryDisabledError);
const isNotFound = Schema.is(ConnectRegistryNotFoundError);
const isSpaceForbidden = Schema.is(ConnectRegistrySpaceForbiddenError);
const isConflict = Schema.is(ConnectRegistryConflictError);
const isLimit = Schema.is(ConnectRegistryLimitExceededError);
const isInvalidRevision = Schema.is(ConnectRegistryInvalidRevisionError);
const isInvalidSpace = Schema.is(ConnectRegistryInvalidSpaceError);
const isSkillQueryError = Schema.is(ConnectRegistrySkillQueryError);
const isAuthInvalid = Schema.is(RelayAuthInvalidError);
const isRelayInternal = Schema.is(RelayInternalError);
const isLibraryError = Schema.is(LibraryOperationError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isSessionError = Schema.is(ManagedRelaySessionError);

type RequestFailure =
  | ConnectRegistryFailure
  | { readonly kind: "cursor-invalid" }
  | { readonly kind: "invalid-space" };

export class RegistryRequestError {
  readonly failure: RequestFailure;

  constructor(error: unknown) {
    this.failure = recognizeFailure(error);
  }
}

export function registryRequestError(error: unknown): unknown {
  return error === STALE ||
    error === CANCELLED ||
    error === ORIGIN_CHANGED ||
    error === CLIENT_MISSING ||
    error instanceof RegistryRequestError
    ? error
    : new RegistryRequestError(error);
}

export function registryFailure(error: unknown): RequestFailure {
  return error instanceof RegistryRequestError ? error.failure : recognizeFailure(error);
}

function recognizeFailure(error: unknown): RequestFailure {
  if (error === CLIENT_MISSING) return { kind: "unsupported" };
  if (isDisabled(error)) return { kind: "disabled" };
  if (isNotFound(error)) return { kind: "not-found", resource: error.resource };
  if (isSpaceForbidden(error)) return { kind: "space-forbidden" };
  if (isInvalidSpace(error)) return { kind: "invalid-space" };
  if (isSkillQueryError(error)) {
    return { kind: error.reason === "cursor-invalid" ? "cursor-invalid" : "incompatible" };
  }
  if (isConflict(error)) {
    return {
      kind: "conflict",
      reason: error.reason,
      currentRevision: error.currentRevision ?? null,
      referencedBy: error.referencedBy ?? [],
    };
  }
  if (isLimit(error)) return { kind: "limit", limit: error.limit };
  if (isInvalidRevision(error)) {
    return { kind: "invalid-revision", reason: error.reason, path: error.path ?? null };
  }
  if (isAuthInvalid(error)) return { kind: "unauthorized" };
  if (isRelayInternal(error) || isSessionError(error)) return { kind: "offline" };
  if (isLibraryError(error)) return { kind: "library", reason: error.reason };
  if (isAuthorizationError(error)) return { kind: "access-denied" };
  if (HttpClientError.isHttpClientError(error) || isWsConnectRequestError(error)) {
    const status = HttpClientError.isHttpClientError(error) ? error.response?.status : error.status;
    if (status === 404) return { kind: "unsupported" };
    if (status === 401) return { kind: "unauthorized" };
    if (status === 403) return { kind: "space-forbidden" };
    if (status === 413) return { kind: "limit", limit: "request_body" };
    if (typeof status === "number" && status >= 200 && status < 300)
      return { kind: "incompatible" };
    if (typeof status === "number" && status >= 400 && status < 500)
      return { kind: "request-failed" };
    return { kind: "offline" };
  }
  return { kind: Schema.isSchemaError(error) ? "incompatible" : "request-failed" };
}

export function headersForScope(
  bearer: { readonly authorization: string },
  scope?: ConnectRegistryScope,
): RegistryHeaders {
  // Older hosted relays omit this header from their CORS policy; missing header means private.
  return scope !== undefined && scope !== "private"
    ? { ...bearer, [CONNECT_REGISTRY_SPACE_HEADER]: scope }
    : bearer;
}

export function sameFiles(
  left: ReadonlyArray<LibraryRevisionFile>,
  right: ReadonlyArray<LibraryRevisionFile>,
): boolean {
  const key = (file: LibraryRevisionFile) =>
    JSON.stringify([file.path, file.size, file.executable, file.sha256]);
  const a = left.map(key).sort();
  const b = right.map(key).sort();
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}

export function deferredRegistryResult<A>() {
  let resolve!: (value: A) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<A>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

export const abortSignal = (signal: AbortSignal) =>
  Effect.callback<never, typeof CANCELLED>((resume) => {
    const abort = () => resume(Effect.fail(CANCELLED));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", abort));
  });
