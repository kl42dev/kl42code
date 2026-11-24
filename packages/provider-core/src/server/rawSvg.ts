const XML_SPACE = /(?:[\t\r\n \ufeff]|\\(?:[nrt]|u000[9ad]))*/iy;
const DOCTYPE_SVG = /<!doctype\s+svg(?=[\t\r\n >])/iy;
const TAG_NAME = /<(\\?\/)?([a-z_][\w:.-]*)(?=[\t\r\n /\\>])/iy;
const MAX_OPEN_TAGS = 512;

function crossesSourceBoundary(value: string, index: number, quote: string | undefined): boolean {
  return (
    value[index] === quote || ((quote === "`" || quote === "") && value.startsWith("${", index))
  );
}

function sectionEnd(
  value: string,
  start: number,
  limit: number,
  token: string,
  quote: string | undefined,
): number | undefined {
  for (let index = start; index < limit; index += 1) {
    const char = value[index];
    if (crossesSourceBoundary(value, index, quote)) return undefined;
    if (char === "\\" && quote !== undefined && quote !== "") {
      const next = value[index + 1];
      if (next === quote || next === "\\" || (quote === "`" && next === "$")) {
        index += 1;
        continue;
      }
    }
    if (index + token.length <= limit && value.startsWith(token, index)) {
      return index + token.length;
    }
  }
  return undefined;
}

function tagEnd(
  value: string,
  start: number,
  limit: number,
  quote: string | undefined,
): number | undefined {
  let attributeQuote: string | undefined;
  for (let index = start; index < limit; index += 1) {
    const char = value[index];
    if (crossesSourceBoundary(value, index, quote) || char === "<") return undefined;
    if (char === "\\" && quote !== undefined && quote !== "") {
      const next = value[index + 1];
      if (next === quote || next === "\\" || (quote === "`" && next === "$")) {
        if (next === quote && (quote === '"' || quote === "'")) {
          if (attributeQuote === quote) attributeQuote = undefined;
          else if (attributeQuote === undefined) attributeQuote = quote;
        }
        index += 1;
        continue;
      }
    }
    if (attributeQuote !== undefined) {
      if (char === attributeQuote) attributeQuote = undefined;
      else if ((quote === "" || quote === ")") && (char === '"' || char === "'")) return undefined;
    } else if (char === '"' || char === "'") {
      attributeQuote = char;
    } else if (char === ">") {
      return index + 1;
    }
  }
  return undefined;
}

export function rawSvgEnd(
  value: string,
  start: number,
  limit = value.length,
  quote?: string,
  nestedSvgEnds?: Map<number, number | undefined>,
): number | undefined {
  const svgStarts = nestedSvgEnds === undefined ? undefined : new Map<number, number>();
  const tags: string[] = [];
  let index = start;
  while (index < limit) {
    if (tags.length === 0) {
      XML_SPACE.lastIndex = index;
      XML_SPACE.exec(value);
      index = XML_SPACE.lastIndex;
    } else if (value[index] !== "<") {
      const markup = sectionEnd(value, index, limit, "<", quote);
      if (markup === undefined) return undefined;
      index = markup - 1;
    }
    if (index >= limit) return undefined;
    const section = value.startsWith("<!--", index)
      ? ["<!--", "-->"]
      : value.startsWith("<![CDATA[", index) && tags.length > 0
        ? ["<![CDATA[", "]]>"]
        : value.startsWith("<?", index)
          ? ["<?", "?>"]
          : undefined;
    if (section !== undefined) {
      const end = sectionEnd(value, index + section[0]!.length, limit, section[1]!, quote);
      if (end === undefined) return undefined;
      index = end;
      continue;
    }
    if (tags.length === 0) {
      DOCTYPE_SVG.lastIndex = index;
      if (DOCTYPE_SVG.test(value)) {
        const end = tagEnd(value, DOCTYPE_SVG.lastIndex, limit, quote);
        if (end === undefined) return undefined;
        index = end;
        continue;
      }
    }
    TAG_NAME.lastIndex = index;
    const tag = TAG_NAME.exec(value);
    if (tag === null) return undefined;
    const name = tag[2]!.toLowerCase();
    const nestedSvg = name === "svg" && tags.length > 0;
    const closing = tag[1] !== undefined;
    if (tags.length === 0 && (name !== "svg" || closing)) return undefined;
    if (closing) {
      if (tags.pop() !== name) return undefined;
      XML_SPACE.lastIndex = TAG_NAME.lastIndex;
      XML_SPACE.exec(value);
      if (XML_SPACE.lastIndex >= limit || value[XML_SPACE.lastIndex] !== ">") return undefined;
      index = XML_SPACE.lastIndex + 1;
      const nestedStart = svgStarts?.get(tags.length);
      if (nestedStart !== undefined) {
        nestedSvgEnds?.set(nestedStart, index);
        svgStarts?.delete(tags.length);
      }
    } else {
      const end = tagEnd(value, TAG_NAME.lastIndex, limit, quote);
      if (end === undefined) return undefined;
      if (nestedSvg && nestedSvgEnds !== undefined) {
        const selfClosing = value[end - 2] === "/";
        nestedSvgEnds.set(index, selfClosing ? end : undefined);
        if (!selfClosing) svgStarts?.set(tags.length, index);
      }
      if (value[end - 2] !== "/") {
        if (tags.length === MAX_OPEN_TAGS) return undefined;
        tags.push(name);
      }
      index = end;
    }
    if (tags.length === 0) return index;
  }
  return undefined;
}
