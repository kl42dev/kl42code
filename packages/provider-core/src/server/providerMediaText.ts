import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

const MAX_TEXT_BYTES = 16 * 1024 * 1024;
const IMAGE_OMITTED = "[image omitted]";
export const PROVIDER_DATA_OMITTED = "[data omitted]";
const WEB_SNIPPET_MAX_CHARS = 8_000;

const TEXT_TOKEN =
  /[\ud800-\udbff][\udc00-\udfff]|[^\x00-\x7f]|(?:(?<=\\(?:[nrt]|u000[9ad]))|\b)data:image\/[a-z0-9!#$&^.+-]{1,127}(?:;[a-z0-9!#$&^.+_=:%@*-]{1,127}){0,8},/gi;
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

export function scanProviderMediaText(
  value: string,
  budget: ProviderMediaTextBudget,
  inspectedUntil = 0,
): string | undefined {
  // String length is the ASCII cost; the same token scan counts any extra UTF-8 bytes.
  if (value.length > budget.remainingBytes) return undefined;
  budget.remainingBytes -= value.length;
  TEXT_TOKEN.lastIndex = inspectedUntil;
  let segments: string[] | undefined;
  let copiedUntil = 0;
  for (let match = TEXT_TOKEN.exec(value); match !== null; match = TEXT_TOKEN.exec(value)) {
    if (match[0].charCodeAt(0) > 0x7f) {
      budget.remainingBytes -= extraUtf8Bytes(match[0].codePointAt(0)!);
    } else {
      URL_BODY.lastIndex = TEXT_TOKEN.lastIndex;
      if (URL_BODY.exec(value) !== null) {
        const end = URL_BODY.lastIndex;
        TEXT_TOKEN.lastIndex = end;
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

type WebDisplay = Pick<
  Extract<OrchestrationV2TurnItem, { type: "web_search" }>,
  "title" | "patterns" | "results"
>;

export function boundProviderWebSnippet(value: string, budget = providerMediaTextBudget()): string {
  const availableBytes = budget.remainingBytes;
  const text = scanProviderMediaText(value, budget);
  if (text === undefined) return `${PROVIDER_DATA_OMITTED} (at least ${value.length} bytes)`;
  if (text.length <= WEB_SNIPPET_MAX_CHARS) return text;
  // Clip after scrubbing, so a media URL or a Unicode pair cannot be cut in the raw page.
  const note = `\n${PROVIDER_DATA_OMITTED} (${availableBytes - budget.remainingBytes} bytes)`;
  const limit = WEB_SNIPPET_MAX_CHARS - note.length;
  const last = text.charCodeAt(limit - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit;
  return text.slice(0, end) + note;
}

export function stripProviderWebDisplay(
  display: WebDisplay,
  budget = providerMediaTextBudget(),
): WebDisplay {
  const cleanText = (value: string) =>
    scanProviderMediaText(value, budget) ?? PROVIDER_DATA_OMITTED;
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
