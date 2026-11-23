import type { AssetResource, OrchestrationV2TurnItem } from "@t3tools/contracts";
import { commandItemOutput } from "@t3tools/shared/commandOutput";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import {
  mcpToolResultOutput,
  toolOutputImageBlocks,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

const MAX_TEXT_BLOCK_DEPTH = 4;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSummarizedValue(value: unknown): boolean {
  return isRecord(value) && value.truncated === true && typeof value.summary === "string";
}

function textFromBlocks(
  value: unknown,
  depth: number,
  imageBlocks: ReadonlyArray<unknown>,
): string | null {
  if (depth > MAX_TEXT_BLOCK_DEPTH) return null;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts = value.map((block) => textFromBlocks(block, depth + 1, imageBlocks));
    return parts.every((part) => part !== null)
      ? parts.filter((part) => part !== "").join("\n")
      : null;
  }
  if (!isRecord(value)) return null;
  if (value.type === "text" && typeof value.text === "string") return value.text;
  if (value.type === "image") return imageBlocks.includes(value) ? "" : "[image]";
  if (value.type === "resource_link" && typeof value.uri === "string") return value.uri;
  if (value.type === "resource" && isRecord(value.resource)) {
    const resource = value.resource;
    if (typeof resource.text === "string") return resource.text;
    if (typeof resource.uri === "string") return resource.uri;
  }
  const keys = Object.keys(value).filter((key) => key !== "isError" && key !== "is_error");
  if (keys.length === 1 && keys[0] === "content")
    return textFromBlocks(value.content, depth + 1, imageBlocks);
  if (keys.length === 2 && keys.includes("content") && keys.includes("structuredContent")) {
    const text = textFromBlocks(value.content, depth + 1, imageBlocks);
    const images = Array.isArray(value.content)
      ? value.content.filter((block) => isRecord(block) && block.type === "image")
      : [];
    const structured = formatJsonValue(value.structuredContent);
    if (structured !== null && (images.length > 0 || !text?.trim())) {
      const markers = textFromBlocks(images, depth + 1, imageBlocks);
      return [structured, markers].filter(Boolean).join("\n");
    }
    return text?.trim() ? text : null;
  }
  return null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function isJsonToolText(text: string): boolean {
  if (parseJson(text) !== undefined) return true;
  const documents = text.trim().split(/\n\s*\n/);
  return documents.length > 1 && documents.every((document) => parseJson(document) !== undefined);
}

// Strings match whole so numbers inside them are skipped. Scan only parsed JSON: every string closes.
const JSON_STRING_OR_NUMBER = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

/** JSON.parse rounds integers beyond 2^53 and overflows to Infinity, so reformatting would change the value. */
function hasLossyJsonNumber(json: string): boolean {
  for (const [token] of json.matchAll(JSON_STRING_OR_NUMBER)) {
    if (token.startsWith('"')) continue;
    const value = Number(token);
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
      return true;
    }
  }
  return false;
}

function prettyJsonText(text: string): string {
  const trimmed = text.trim();
  if (!/^[[{]/.test(trimmed)) return text;
  const whole = parseJson(trimmed);
  if (whole !== undefined) {
    return hasLossyJsonNumber(trimmed) ? text : JSON.stringify(whole, null, 2);
  }
  const lines = trimmed.split("\n").filter((line) => line.trim());
  const documents = lines.map((line) => parseJson(line.trim()));
  if (documents.some((document) => document === undefined) || hasLossyJsonNumber(trimmed)) {
    return text;
  }
  return documents.map((document) => JSON.stringify(document, null, 2)).join("\n\n");
}

function formatJsonValue(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" && !value.trim()) return null;
  let json: string | undefined;
  try {
    json = JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
  if (json === undefined || json === "{}" || json === "[]") return null;
  return json;
}

function formatToolValue(
  value: unknown,
  hasImagePreview = false,
  previewedImageBlocks = toolOutputImageBlocks(value),
): string | null {
  if (value === undefined || value === null) return null;
  if (hasImagePreview && isRecord(value) && value.type === "image") return null;
  const text = textFromBlocks(value, 0, previewedImageBlocks);
  if (text !== null) return text.trim() ? prettyJsonText(text) : null;
  return formatJsonValue(value);
}

export function toolCallLines(input: {
  readonly command?: string | undefined;
  readonly args?: unknown;
}): {
  readonly command: string | null;
  readonly args: ReadonlyArray<readonly [string, string]> | null;
  readonly argsText: string | null;
} {
  if (input.command !== undefined) {
    const command = input.command.trim();
    return { command: command || null, args: null, argsText: null };
  }
  const args = input.args;
  if (isRecord(args) && !isSummarizedValue(args)) {
    const entries = Object.entries(args).flatMap(
      ([key, value]): Array<readonly [string, string]> => {
        if (value === undefined) return [];
        // An empty string or null can be the point of a call (a clear or reset), so show it.
        return [
          [
            key,
            typeof value === "string" && value !== ""
              ? value
              : (JSON.stringify(value) ?? String(value)),
          ],
        ];
      },
    );
    return { command: null, args: entries.length > 0 ? entries : null, argsText: null };
  }
  return { command: null, args: null, argsText: formatToolValue(args) };
}

function toolCallHasLines(lines: ReturnType<typeof toolCallLines>): boolean {
  return lines.command !== null || lines.args !== null || lines.argsText !== null;
}

const LIVE_TURN_ITEM_STATUSES: ReadonlySet<OrchestrationV2TurnItem["status"]> = new Set([
  "idle",
  "pending",
  "running",
  "waiting",
]);

/**
 * A running item keeps one key, so an open row fetches once while it streams and
 * again when it finishes, not on every update.
 */
export function turnItemDetailRevision(item: OrchestrationV2TurnItem): string {
  return LIVE_TURN_ITEM_STATUSES.has(item.status) ? "live" : DateTime.formatIso(item.updatedAt);
}

export function turnItemNeedsDetailFetch(item: OrchestrationV2TurnItem): boolean {
  switch (item.type) {
    case "command_execution":
      return item.outputOmitted === true;
    case "dynamic_tool":
      return item.outputOmitted === true || isSummarizedValue(item.input);
    default:
      return false;
  }
}

// App calls store the provider result beside the app reference; its images get no preview.
function dynamicToolOutputText(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>,
): string | null {
  const output = item.output;
  if (
    isRecord(output) &&
    Array.isArray(output.imageStagingFailures) &&
    typeof output.text === "string"
  ) {
    const { imageStagingFailures: _failures, ...result } = output;
    return Object.keys(result).length === 1
      ? formatToolValue(result.text)
      : formatToolValue(result);
  }
  if (!isRecord(output) || !(MCP_APP_OUTPUT_KEY in output) || !("result" in output)) {
    return formatToolValue(output, item.viewedImagePath !== undefined);
  }
  const result = output.result;
  return formatToolValue(isRecord(result) ? mcpToolResultOutput(result) : result, false, []);
}

export function turnItemOutputText(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "command_execution": {
      const output = commandItemOutput(item);
      return output?.trim() ? output : null;
    }
    case "dynamic_tool":
      return item.outputOmitted === true ? null : dynamicToolOutputText(item);
    case "file_search":
      return item.results?.length
        ? item.results
            .map((result) =>
              [
                `${result.fileName}${result.line === undefined ? "" : `:${result.line}`}`,
                result.preview?.trim(),
              ]
                .filter(Boolean)
                .join("\n"),
            )
            .join("\n")
        : null;
    case "web_search":
      return item.results?.length
        ? item.results
            .map((result) =>
              [
                result.title?.trim() || result.url,
                result.title ? result.url : undefined,
                result.snippet?.trim(),
              ]
                .filter(Boolean)
                .join("\n"),
            )
            .join("\n\n")
        : null;
    default:
      return null;
  }
}

export function turnItemOutputImages(
  item: OrchestrationV2TurnItem,
): ReadonlyArray<Extract<AssetResource, { readonly _tag: "tool-output-image" }>> {
  if (item.type !== "dynamic_tool" || item.outputOmitted === true) return [];
  return toolOutputImages(item.output).map((_, index) => ({
    _tag: "tool-output-image",
    threadId: item.threadId,
    itemId: item.id,
    index,
  }));
}

const imageStagingMessages: Readonly<Record<string, string>> = {
  "attachment-missing": msg("The tool's image could not be found."),
  "attachment-unsupported": msg("The tool returned an unsupported image format."),
  "attachment-too-large": msg("The tool's image exceeded the size limit."),
  "image-runtime-unavailable": msg("Image processing is unavailable in this environment."),
  "unsafe-path": msg("The tool's image could not be saved safely."),
  "invalid-frame": msg("The host returned an invalid image response."),
  "binding-missing": msg("The tool's original session could not be found."),
  "frame-limit": msg("The host's image response exceeded the size limit."),
  unreachable: msg("The tool's host could not be reached to read the image."),
  closed: msg("The tool's host closed before the image could be read."),
  timeout: msg("The tool's host did not return the image in time."),
  stopping: msg("The tool's host stopped before the image could be saved."),
};

export function turnItemImageStagingFailures(
  item: OrchestrationV2TurnItem,
  resolve: MFunctionType = mFallback,
) {
  if (
    item.type !== "dynamic_tool" ||
    !isRecord(item.output) ||
    !Array.isArray(item.output.imageStagingFailures)
  )
    return [];
  const labels = new Map<number, string>();
  for (const failure of item.output.imageStagingFailures) {
    if (
      !isRecord(failure) ||
      typeof failure.imageIndex !== "number" ||
      !Number.isSafeInteger(failure.imageIndex) ||
      failure.imageIndex < 0 ||
      typeof failure.code !== "string"
    )
      continue;
    const message = Object.hasOwn(imageStagingMessages, failure.code)
      ? imageStagingMessages[failure.code]
      : undefined;
    labels.set(failure.imageIndex, resolve(message ?? msg("The tool's image could not be saved.")));
  }
  return Array.from(labels, ([imageIndex, message]) => ({ imageIndex, message }));
}

export function turnItemHasDetail(item: OrchestrationV2TurnItem): boolean {
  switch (item.type) {
    case "reasoning":
      return item.text.trim().length > 0;
    case "command_execution":
      return (
        toolCallLines({ command: item.input }).command !== null ||
        item.outputOmitted === true ||
        Boolean(item.output?.trim()) ||
        (item.exitCode !== undefined && item.exitCode !== 0)
      );
    case "file_change":
    case "checkpoint":
    case "fork":
    case "handoff":
      return true;
    case "file_search":
      return (item.results?.length ?? 0) > 0 || Boolean(item.pattern?.trim());
    case "web_search":
      return (item.results?.length ?? 0) > 0 || (item.patterns?.length ?? 0) > 0;
    case "dynamic_tool":
      return (
        item.outputOmitted === true ||
        (isRecord(item.output) &&
          Array.isArray(item.output.imageStagingFailures) &&
          item.output.imageStagingFailures.length > 0) ||
        toolCallHasLines(toolCallLines({ args: item.input }))
      );
    case "approval_request":
      return Boolean(item.prompt?.trim());
    case "user_input_request":
      return item.questions.length > 0;
    case "notification":
      return Boolean(item.detail?.trim());
    case "system_notice":
      return item.message.trim().length > 0;
    case "error":
      return item.failure.message.trim().length > 0;
    case "proposed_plan":
      return item.markdown.trim().length > 0;
    case "todo_list":
      return item.steps.length > 0;
    case "subagent":
      return item.childThreadId !== null;
    default:
      return false;
  }
}
