// @effect-diagnostics-next-line nodeBuiltinImport:off -- provider IDs are derived synchronously.
import * as NodeCrypto from "node:crypto";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

import { rawSvgEnd } from "./rawSvg.ts";

const MAX_TEXT_BYTES = 16 * 1024 * 1024;
const IMAGE_OMITTED = "[image omitted]";
export const PROVIDER_DATA_OMITTED = "[data omitted]";
const WEB_SNIPPET_MAX_CHARS = 8_000;
const WEB_SNIPPET_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const IMAGE_URL_PARAMETERS = /(?:;[a-z0-9!#$&^.+_=:%@*-]{1,127}){0,8},/.source;
const TEXT_TOKEN = new RegExp(
  /[\ud800-\udbff][\udc00-\udfff]|[^\x00-\x7f]|(?:(?<=\\(?:[nrt]|u000[9ad]))|\b)data:image\\?\/[a-z0-9!#$&^.+-]{1,127}/
    .source + IMAGE_URL_PARAMETERS,
  "gi",
);
const PAGE_TEXT_TOKEN = new RegExp(TEXT_TOKEN.source + /|<svg(?=[\s/>])/.source, "gi");
const PAGE_MARKUP = /\s*<(?:!doctype\s+(?:html|svg)|html|head|body|svg)\b/iy;
const PAGE_PREAMBLE = /\s*(<!--|<\?xml\b)/iy;

function isPageMarkup(value: string): boolean {
  let index = 0;
  for (;;) {
    PAGE_PREAMBLE.lastIndex = index;
    const prefix = PAGE_PREAMBLE.exec(value);
    if (prefix === null) break;
    const closer = prefix[1] === "<!--" ? "-->" : "?>";
    const end = value.indexOf(closer, PAGE_PREAMBLE.lastIndex);
    if (end === -1) return false;
    index = end + closer.length;
  }
  PAGE_MARKUP.lastIndex = index;
  return PAGE_MARKUP.test(value);
}
const RAW_SVG_HEADER = /^data:image\\?\/svg\+xml[;,]/i;
const SVG_START =
  /(?:[\t\r\n \ufeff]|\\(?:[nrt]|u000[9ad]))*(?=<(?:svg\b|\?xml\b|!--|!doctype\s+svg\b))/iy;
const NEXT_RAW_SVG_URL = new RegExp(
  /data:image\\?\/svg\+xml/.source + IMAGE_URL_PARAMETERS + SVG_START.source,
  "gi",
);
const IMAGE_URL_START = /data:image\\?\//iy;
const URL_BODY = /(?:[a-z0-9+/_=~&$#@*-]|%[0-9a-f]{2}|\.(?=[a-z0-9+/_=~&$#@*-]|%[0-9a-f]{2}))+/iy;

export interface ProviderMediaTextBudget {
  remainingBytes: number;
}

export function providerMediaTextBudget(): ProviderMediaTextBudget {
  return { remainingBytes: MAX_TEXT_BYTES };
}

function extraUtf8Bytes(codePoint: number): number {
  if (codePoint <= 0x7f) return 0;
  if (codePoint <= 0x7ff) return 1;
  return 2;
}

function rawSvgUrlDelimiter(value: string, urlStart: number): string {
  const before = urlStart > 0 ? value[urlStart - 1] : undefined;
  if (before === '"' || before === "'" || before === "`") return before;
  return before === "(" ? ")" : "";
}

function rawSvgUrlEnd(value: string, start: number, quote: string): number | undefined {
  // A newer raw URL can start after a truncated one. Keep the lookaheads disjoint.
  NEXT_RAW_SVG_URL.lastIndex = start;
  const limit = NEXT_RAW_SVG_URL.exec(value)?.index ?? value.length;
  return rawSvgEnd(value, start, limit, quote);
}

export function rawProviderSvgSize(value: string): number | undefined {
  SVG_START.lastIndex = 0;
  if (!SVG_START.test(value)) return undefined;
  const end = rawSvgEnd(value, SVG_START.lastIndex);
  return end !== undefined && value.slice(end).trim() === "" ? Buffer.byteLength(value) : undefined;
}

export function scanProviderMediaText(
  value: string,
  budget: ProviderMediaTextBudget,
  inspectedUntil = 0,
  webSnippet = false,
): string | undefined {
  // String length is the ASCII cost; the same token scan counts any extra UTF-8 bytes.
  if (value.length > budget.remainingBytes) return undefined;
  budget.remainingBytes -= value.length;
  const token = webSnippet ? PAGE_TEXT_TOKEN : TEXT_TOKEN;
  token.lastIndex = inspectedUntil;
  let segments: string[] | undefined;
  let copiedUntil = 0;
  let pageMarkup: boolean | undefined;
  let nestedSvgEnds: Map<number, number | undefined> | undefined;
  for (let match = token.exec(value); match !== null; match = token.exec(value)) {
    if (match[0].charCodeAt(0) > 0x7f) {
      budget.remainingBytes -= extraUtf8Bytes(match[0].codePointAt(0)!);
    } else {
      const bodyStart = token.lastIndex;
      const inlineMarkup = match[0].charCodeAt(0) === 60;
      let end: number | undefined;
      if (inlineMarkup) {
        pageMarkup ??= isPageMarkup(value);
        if (pageMarkup) {
          nestedSvgEnds ??= new Map();
          if (nestedSvgEnds.has(match.index)) {
            end = nestedSvgEnds.get(match.index);
            nestedSvgEnds.delete(match.index);
          } else {
            nestedSvgEnds.clear();
            end = rawSvgEnd(value, match.index, value.length, undefined, nestedSvgEnds);
          }
        }
      } else {
        if (webSnippet && RAW_SVG_HEADER.test(match[0])) {
          SVG_START.lastIndex = bodyStart;
          if (SVG_START.test(value)) {
            end = rawSvgUrlEnd(value, SVG_START.lastIndex, rawSvgUrlDelimiter(value, match.index));
          }
        }
        if (end === undefined) {
          IMAGE_URL_START.lastIndex = bodyStart;
          if (!IMAGE_URL_START.test(value)) {
            URL_BODY.lastIndex = bodyStart;
            if (URL_BODY.exec(value) !== null) end = URL_BODY.lastIndex;
          }
        }
      }
      if (end !== undefined) {
        if (inlineMarkup || (value.charCodeAt(end - 1) === 62 && end > bodyStart)) {
          const markup = value.slice(inlineMarkup ? match.index : bodyStart, end);
          budget.remainingBytes -= Buffer.byteLength(markup) - markup.length;
        }
        token.lastIndex = end;
        segments ??= [];
        segments.push(
          value.slice(copiedUntil, match.index),
          !inlineMarkup && end - match.index < IMAGE_OMITTED.length ? "[image]" : IMAGE_OMITTED,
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
  return scanProviderMediaText(value, budget) ?? PROVIDER_DATA_OMITTED;
}

export function providerMediaKey(value: string): string {
  return /data:image/i.test(value) &&
    scanProviderMediaText(value, providerMediaTextBudget()) !== value
    ? `sha256:${NodeCrypto.createHash("sha256").update(value).digest("hex")}`
    : value;
}

type WebDisplay = Pick<
  Extract<OrchestrationV2TurnItem, { type: "web_search" }>,
  "title" | "patterns" | "results"
>;

function isRegionalIndicator(text: string, index: number): boolean {
  if (index < 0 || index + 1 >= text.length) return false;
  const low = text.charCodeAt(index + 1);
  return text.charCodeAt(index) === 0xd83c && low >= 0xdde6 && low <= 0xddff;
}

function webSnippetGraphemeEnd(text: string, limit: number): number {
  let start = Math.max(0, limit - 64);
  const code = text.charCodeAt(start);
  if (start > 0 && code >= 0xdc00 && code <= 0xdfff) start -= 1;
  // Align to an even regional-indicator offset so a bounded window preserves flag pairing.
  if (isRegionalIndicator(text, start)) {
    let parity = 0;
    for (let index = start - 2; index >= 0 && isRegionalIndicator(text, index); index -= 2) {
      parity ^= 1;
    }
    if (parity === 1) start -= 2;
  }
  const window = text.slice(start, limit + 2);
  const cluster = WEB_SNIPPET_SEGMENTER.segment(window).containing(limit - start);
  return cluster === undefined ? limit : start + cluster.index;
}

export function boundProviderWebSnippet(value: string, budget = providerMediaTextBudget()): string {
  const availableBytes = budget.remainingBytes;
  const text = scanProviderMediaText(value, budget, 0, true);
  if (text === undefined) return `${PROVIDER_DATA_OMITTED} (at least ${value.length} bytes)`;
  if (text.length <= WEB_SNIPPET_MAX_CHARS) return text;
  // Clip after scrubbing, so the page limit never cuts through the original media body.
  const note = `\n${PROVIDER_DATA_OMITTED} (${availableBytes - budget.remainingBytes} bytes)`;
  const limit = WEB_SNIPPET_MAX_CHARS - note.length;
  const end = webSnippetGraphemeEnd(text, limit);
  return text.slice(0, end) + note;
}

export function stripProviderWebDisplay(
  display: WebDisplay,
  budget = providerMediaTextBudget(),
): WebDisplay {
  const cleanText = (value: string) => stripProviderMediaText(value, budget);
  const title = display.title === null ? null : cleanText(display.title);
  const patterns = display.patterns?.map(cleanText);
  const results = display.results?.flatMap((result) => {
    const url =
      result.url === undefined || scanProviderMediaText(result.url, budget) !== result.url
        ? undefined
        : result.url;
    const title = result.title === undefined ? undefined : cleanText(result.title);
    const snippet =
      result.snippet === undefined ? undefined : boundProviderWebSnippet(result.snippet, budget);
    return url === undefined && title === undefined && snippet === undefined
      ? []
      : [
          {
            ...(url === undefined ? {} : { url }),
            ...(title === undefined ? {} : { title }),
            ...(snippet === undefined ? {} : { snippet }),
          },
        ];
  });
  return {
    title,
    ...(patterns === undefined ? {} : { patterns }),
    ...(results === undefined || results.length === 0 ? {} : { results }),
  };
}
