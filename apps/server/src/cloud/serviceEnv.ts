import * as NodeUtil from "node:util";

import { applyBrandEnvironment, canonicalEnvName } from "@t3tools/shared/brand";

const SERVICE_ENV_KEY = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/u;

export function localServiceDefaults(entries: Readonly<Record<string, string | undefined>>) {
  return entries.T3CODE_LAN === undefined && entries.T3CODE_HOST === undefined
    ? { T3CODE_LAN: "false" }
    : undefined;
}

export function defaultNewServiceEnv(contents: string) {
  const defaults = localServiceDefaults(applyBrandEnvironment(NodeUtil.parseEnv(contents)));
  return defaults === undefined ? contents : upsertServiceEnv(contents, defaults);
}

/**
 * Sets or removes (`undefined`) entries in `service.env` text and keeps every
 * other line, including comments, as the user wrote it.
 */
export const upsertServiceEnv = (
  contents: string,
  entries: Readonly<Record<string, string | undefined>>,
): string => {
  const written = new Set<string>();
  const source = contents.split("\n");
  const lines: string[] = [];
  for (let index = 0, offset = 0; index < source.length;) {
    const line = source[index]!;
    const match = SERVICE_ENV_KEY.exec(line);
    let end = index + 1;
    if (match !== null) {
      // util.parseEnv lets a quoted value run to its closing quote across lines,
      // skipping only spaces, tabs and CRs before the opening quote.
      const rest = line.slice(match[0].length).replace(/^[ \t\r]+/u, "");
      const quote = rest[0];
      if ((quote === '"' || quote === "'" || quote === "`") && !rest.includes(quote, 1)) {
        const closing = contents.indexOf(quote, offset + line.length);
        if (closing !== -1) {
          end += contents.slice(offset + line.length, closing).split("\n").length - 1;
        }
      }
    }
    const span = source.slice(index, end);
    offset += span.reduce((length, part) => length + part.length + 1, 0);
    index = end;
    // A `KL42CODE_*` line wins over `T3CODE_*` when read, so replacing one must replace both.
    const key = match?.[1] === undefined ? undefined : canonicalEnvName(match[1]);
    if (key === undefined || !Object.hasOwn(entries, key)) {
      lines.push(span.join("\n"));
      continue;
    }
    const value = entries[key];
    if (value === undefined || written.has(key)) continue;
    written.add(key);
    lines.push(`${key}=${value}`);
  }
  while (lines.at(-1) === "") lines.pop();
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined && !written.has(key)) lines.push(`${key}=${value}`);
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
};

const cloneCredentialKeys: ReadonlySet<string> = new Set([
  "T3CODE_DEV_AUTH_TOKEN",
  "TUNNEL_TOKEN",
  "TUNNEL_TOKEN_FILE",
]);

const isCloneCredential = (key: string) => cloneCredentialKeys.has(key.toUpperCase());

export function clearCloneServiceCredentials(contents: string): string | undefined {
  const keys = Object.keys(NodeUtil.parseEnv(contents)).filter(isCloneCredential);
  if (keys.length === 0) return contents;
  const scrubbed = upsertServiceEnv(
    contents,
    Object.fromEntries(keys.map((key) => [key, undefined] as const)),
  );
  return Object.keys(NodeUtil.parseEnv(scrubbed)).some(isCloneCredential) ? undefined : scrubbed;
}
