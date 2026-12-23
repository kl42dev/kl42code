const MAX_UNAMBIGUOUS_JSON_DEPTH = 32;

export type UnambiguousJsonResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: "syntax" | "duplicate-key" | "depth" };

/**
 * Pure RFC 8259 JSON parser (no Effect or Node dependencies) that rejects duplicate object keys
 * (including escaped spellings of the same key), leading BOM / trailing non-whitespace, and
 * nesting beyond 32 levels, and defines own properties safely so `__proto__` stays a normal key.
 */
export function parseUnambiguousJson(text: string): UnambiguousJsonResult {
  let index = 0;
  const length = text.length;
  const skipWs = () => {
    while (index < length) {
      const code = text.charCodeAt(index);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) index += 1;
      else break;
    }
  };
  const parseString = (): string | null => {
    if (text.charCodeAt(index) !== 0x22) return null;
    const start = index;
    index += 1;
    while (index < length) {
      const code = text.charCodeAt(index);
      if (code === 0x22) {
        index += 1;
        try {
          return JSON.parse(text.slice(start, index)) as string;
        } catch {
          return null;
        }
      }
      if (code === 0x5c) {
        index += 2;
        if (index > length) return null;
        continue;
      }
      if (code < 0x20) return null;
      index += 1;
    }
    return null;
  };
  const parseValue = (depth: number): UnambiguousJsonResult => {
    if (depth > MAX_UNAMBIGUOUS_JSON_DEPTH) return { ok: false, reason: "depth" };
    skipWs();
    if (index >= length) return { ok: false, reason: "syntax" };
    const code = text.charCodeAt(index);
    if (code === 0x22) {
      const parsed = parseString();
      return parsed === null ? { ok: false, reason: "syntax" } : { ok: true, value: parsed };
    }
    if (code === 0x7b) {
      index += 1;
      skipWs();
      const result: Record<string, unknown> = {};
      const seen = new Set<string>();
      if (index < length && text.charCodeAt(index) === 0x7d) {
        index += 1;
        return { ok: true, value: result };
      }
      while (index < length) {
        skipWs();
        const key = parseString();
        if (key === null) return { ok: false, reason: "syntax" };
        if (seen.has(key)) return { ok: false, reason: "duplicate-key" };
        seen.add(key);
        skipWs();
        if (index >= length || text.charCodeAt(index) !== 0x3a) {
          return { ok: false, reason: "syntax" };
        }
        index += 1;
        const entry = parseValue(depth + 1);
        if (!entry.ok) return entry;
        Object.defineProperty(result, key, {
          value: entry.value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        skipWs();
        if (index >= length) return { ok: false, reason: "syntax" };
        const next = text.charCodeAt(index);
        if (next === 0x7d) {
          index += 1;
          return { ok: true, value: result };
        }
        if (next !== 0x2c) return { ok: false, reason: "syntax" };
        index += 1;
      }
      return { ok: false, reason: "syntax" };
    }
    if (code === 0x5b) {
      index += 1;
      skipWs();
      const result: Array<unknown> = [];
      if (index < length && text.charCodeAt(index) === 0x5d) {
        index += 1;
        return { ok: true, value: result };
      }
      while (index < length) {
        const entry = parseValue(depth + 1);
        if (!entry.ok) return entry;
        result.push(entry.value);
        skipWs();
        if (index >= length) return { ok: false, reason: "syntax" };
        const next = text.charCodeAt(index);
        if (next === 0x5d) {
          index += 1;
          return { ok: true, value: result };
        }
        if (next !== 0x2c) return { ok: false, reason: "syntax" };
        index += 1;
      }
      return { ok: false, reason: "syntax" };
    }
    if (text.startsWith("true", index)) {
      index += 4;
      return { ok: true, value: true };
    }
    if (text.startsWith("false", index)) {
      index += 5;
      return { ok: true, value: false };
    }
    if (text.startsWith("null", index)) {
      index += 4;
      return { ok: true, value: null };
    }
    const numberMatch = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(
      text.slice(index),
    );
    if (numberMatch !== null) {
      const token = numberMatch[0];
      index += token.length;
      const parsed = JSON.parse(token) as number;
      if (!Number.isFinite(parsed)) return { ok: false, reason: "syntax" };
      return { ok: true, value: parsed };
    }
    return { ok: false, reason: "syntax" };
  };
  const root = parseValue(0);
  if (!root.ok) return root;
  skipWs();
  return index === length ? root : { ok: false, reason: "syntax" };
}
