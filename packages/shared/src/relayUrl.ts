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
export function normalizeWsConnectUrl(value: string): string | null {
  const raw = value.trim();
  // URL parsing can discard empty credentials and query markers, and resolve dot paths.
  if (!/^https?:\/\/[^/?#@\\\s]+\/*$/iu.test(raw)) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || isLocalLoopbackHost(url.hostname) ? url.origin : null;
  } catch {
    return null;
  }
}
