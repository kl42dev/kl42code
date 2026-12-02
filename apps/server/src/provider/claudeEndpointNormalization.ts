export const CLAUDE_FIRST_PARTY_ENDPOINT = "https://api.anthropic.com";

const CLAUDE_MESSAGES_PATH = "/v1/messages";
const ASCII_CONTROL_PATTERN = /[\u0000-\u001F\u007F]/u;

function hasAuthorityAtSign(rawUrl: string): boolean {
  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd === -1) return false;
  const authorityStart = schemeEnd + 3;
  const pathStart = rawUrl.indexOf("/", authorityStart);
  const authority =
    pathStart === -1 ? rawUrl.slice(authorityStart) : rawUrl.slice(authorityStart, pathStart);
  return authority.includes("@");
}

/**
 * Joins a base URL with `/v1/messages` using the exact string arithmetic of
 * Claude Code 2.1.332's bundled Anthropic SDK `buildURL`:
 * `g + (g.endsWith("/") && n.startsWith("/") ? n.slice(1) : n)`.
 */
function joinClaudeAnthropicMessagesUrl(rawBase: string): URL | null {
  const joined = rawBase.endsWith("/")
    ? `${rawBase}${CLAUDE_MESSAGES_PATH.slice(1)}`
    : `${rawBase}${CLAUDE_MESSAGES_PATH}`;
  return URL.parse(joined);
}

/**
 * Request-equivalent normalization for `ANTHROPIC_BASE_URL` matching Claude Code 2.1.332's
 * `/v1/messages` join: host case, default port, and a single trailing slash match; extra
 * trailing slashes, `?`, `#`, `\`, userinfo, or non-equivalent paths return `null`.
 */
export function normalizeClaudeApiEndpoint(baseUrl: unknown): string | null {
  if (baseUrl === undefined) return CLAUDE_FIRST_PARTY_ENDPOINT;
  if (typeof baseUrl !== "string") return null;
  const trimmed = baseUrl.trim();
  if (trimmed.length === 0) return CLAUDE_FIRST_PARTY_ENDPOINT;
  if (
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes("\\") ||
    ASCII_CONTROL_PATTERN.test(trimmed) ||
    hasAuthorityAtSign(trimmed)
  ) {
    return null;
  }
  const url = URL.parse(trimmed);
  if (
    url === null ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.hostname.length === 0 ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0
  ) {
    return null;
  }
  const pathname = url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname;
  if (pathname.endsWith("/")) {
    return null;
  }
  const canonical = `${url.protocol}//${url.host}${pathname}`;
  const rawJoined = joinClaudeAnthropicMessagesUrl(trimmed);
  const canonicalJoined = joinClaudeAnthropicMessagesUrl(canonical);
  if (rawJoined === null || canonicalJoined === null || rawJoined.href !== canonicalJoined.href) {
    return null;
  }
  return canonical;
}
