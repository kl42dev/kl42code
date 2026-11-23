const MAX_TEXT_BYTES = 16 * 1024 * 1024;
const MAX_RAW_SVG_LENGTH = 64 * 1024;
const IMAGE_OMITTED = "[image omitted]";

const TEXT_TOKEN =
  /[\ud800-\udbff][\udc00-\udfff]|[^\x00-\x7f]|(?:(?<=\\(?:[nrt]|u000[9ad]))|\b)data:image\/([a-z0-9!#$&^.+-]{1,127})(?:;[a-z0-9!#$&^.+_=:%@*-]{1,127}){0,8},/gi;
const URL_BODY = /(?:[a-z0-9+/_=~&$#@*-]|%[0-9a-f]{2})+/iy;
const XML_NAME = /[A-Za-z_][\w:.-]*/y;

export interface ProviderMediaTextBudget {
  remainingBytes: number;
}

export function providerMediaTextBudget(): ProviderMediaTextBudget {
  return { remainingBytes: MAX_TEXT_BYTES };
}

function isXmlSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function extraUtf8Bytes(codePoint: number): number {
  if (codePoint <= 0x7f) return 0;
  if (codePoint <= 0x7ff) return 1;
  return 2;
}

export function scanRawSvg(
  value: string,
  start: number,
  delimiter?: string,
): {
  readonly end?: number;
  readonly next: number;
  readonly extraBytes: number;
  readonly startsWithMarkup: boolean;
} {
  let limit = Math.min(value.length, start + MAX_RAW_SVG_LENGTH);
  if (value.codePointAt(limit - 1)! > 0xffff) limit -= 1;
  const fragment = value.slice(start, limit);
  const elements: string[] = [];
  let index = 0;
  let extraBytes = 0;

  const advance = () => {
    const codePoint = fragment.codePointAt(index)!;
    extraBytes += extraUtf8Bytes(codePoint);
    index += codePoint > 0xffff ? 2 : 1;
  };
  const skipSpace = () => {
    while (isXmlSpace(fragment.charCodeAt(index))) index += 1;
  };
  const readName = () => {
    XML_NAME.lastIndex = index;
    const name = XML_NAME.exec(fragment)?.[0];
    if (name !== undefined) index = XML_NAME.lastIndex;
    return name;
  };
  const consumeThrough = (closing: string) => {
    while (index < fragment.length && !fragment.startsWith(closing, index)) advance();
    if (index === fragment.length) return false;
    index += closing.length;
    return true;
  };

  skipSpace();
  const startsWithMarkup = fragment[index] === "<";
  while (index < fragment.length) {
    if (fragment[index] !== "<") {
      if (elements.length === 0 || fragment[index] === delimiter) break;
      advance();
      continue;
    }
    if (fragment.startsWith("<!--", index)) {
      index += 4;
      if (!consumeThrough("-->")) break;
      if (elements.length === 0) skipSpace();
      continue;
    }
    if (fragment.startsWith("<?", index)) {
      index += 2;
      if (!consumeThrough("?>")) break;
      if (elements.length === 0) skipSpace();
      continue;
    }
    if (elements.length > 0 && fragment.startsWith("<![CDATA[", index)) {
      index += 9;
      if (!consumeThrough("]]>")) break;
      continue;
    }

    const closing = fragment[index + 1] === "/";
    index += closing ? 2 : 1;
    const name = readName();
    if (name === undefined || (elements.length === 0 && (closing || name !== "svg"))) break;
    if (closing) {
      skipSpace();
      if (fragment[index] !== ">" || elements.pop() !== name) break;
      index += 1;
    } else {
      while (isXmlSpace(fragment.charCodeAt(index))) {
        skipSpace();
        if (readName() === undefined) break;
        skipSpace();
        if (fragment[index] !== "=") return { next: start + index, extraBytes, startsWithMarkup };
        index += 1;
        skipSpace();
        const quote = fragment[index];
        if (quote !== '"' && quote !== "'")
          return { next: start + index, extraBytes, startsWithMarkup };
        index += 1;
        if (!consumeThrough(quote)) return { next: start + index, extraBytes, startsWithMarkup };
      }
      if (fragment.startsWith("/>", index)) {
        index += 2;
      } else if (fragment[index] === ">") {
        index += 1;
        elements.push(name);
      } else {
        break;
      }
    }
    if (elements.length === 0)
      return { end: start + index, next: start + index, extraBytes, startsWithMarkup };
  }
  return { next: start + index, extraBytes, startsWithMarkup };
}

export function scanProviderMediaText(
  value: string,
  budget: ProviderMediaTextBudget,
  inspected?: { readonly next: number; readonly extraBytes?: number },
): string | undefined {
  // String length is the ASCII cost; the same token scan counts any extra UTF-8 bytes.
  if (value.length > budget.remainingBytes) return undefined;
  budget.remainingBytes -= value.length + (inspected?.extraBytes ?? 0);
  if (budget.remainingBytes < 0) {
    budget.remainingBytes = 0;
    return undefined;
  }
  TEXT_TOKEN.lastIndex = inspected?.next ?? 0;
  let segments: string[] | undefined;
  let copiedUntil = 0;
  for (let match = TEXT_TOKEN.exec(value); match !== null; match = TEXT_TOKEN.exec(value)) {
    const subtype = match[1];
    if (subtype === undefined) {
      budget.remainingBytes -= extraUtf8Bytes(match[0].codePointAt(0)!);
    } else {
      const start = TEXT_TOKEN.lastIndex;
      const first = value.charCodeAt(start);
      let end: number | undefined;
      if (subtype.toLowerCase() === "svg+xml" && (first === 60 || isXmlSpace(first))) {
        const previous = value[match.index - 1];
        const delimiter =
          previous === '"' || previous === "'" || previous === "\x60" ? previous : undefined;
        const svg = scanRawSvg(value, start, delimiter);
        TEXT_TOKEN.lastIndex = svg.next;
        budget.remainingBytes -= svg.extraBytes;
        end = svg.end;
      } else {
        URL_BODY.lastIndex = start;
        if (URL_BODY.exec(value) !== null) {
          end = URL_BODY.lastIndex;
          TEXT_TOKEN.lastIndex = end;
        }
      }
      if (end !== undefined) {
        segments ??= [];
        segments.push(
          value.slice(copiedUntil, match.index),
          end - match.index < IMAGE_OMITTED.length ? "[image]" : IMAGE_OMITTED,
        );
        copiedUntil = end;
      }
    }
    if (budget.remainingBytes < 0) {
      budget.remainingBytes = 0;
      return undefined;
    }
  }
  if (segments === undefined) return value;
  segments.push(value.slice(copiedUntil));
  return segments.join("");
}

export function stripProviderMediaText(value: string, budget = providerMediaTextBudget()): string {
  return scanProviderMediaText(value, budget) ?? value;
}
