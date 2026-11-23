import { isLocalLoopbackHost } from "./hostClassification.ts";

export function normalizeSecureRelayUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (
      url.protocol !== "https:" ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.search.length > 0 ||
      url.hash.length > 0 ||
      !/^\/+$/u.test(url.pathname)
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export function isSecureRelayUrl(value: string): boolean {
  return normalizeSecureRelayUrl(value) !== null;
}

export const WS_CONNECT_URL_MAX_LENGTH = 2_048;

export function normalizeWsConnectUrl(value: string): string | null {
  return parseWsConnectUrlInput(value) ?? null;
}

/** A blank address clears the override; undefined means the input is invalid. */
export function parseWsConnectUrlInput(value: string): string | null | undefined {
  if (value.length > WS_CONNECT_URL_MAX_LENGTH || /\p{Cc}/u.test(value)) return undefined;
  const raw = value.trim();
  if (raw === "") return null;
  // URL parsing can discard empty credentials and query markers, and resolve dot paths.
  if (!/^https?:\/\/[^/?#@\\\s]+\/*$/iu.test(raw)) return undefined;
  try {
    const url = new URL(raw);
    if (url.port === "0" || url.origin.length > WS_CONNECT_URL_MAX_LENGTH) return undefined;
    return url.protocol === "https:" || isLocalLoopbackHost(url.hostname) ? url.origin : undefined;
  } catch {
    return undefined;
  }
}
