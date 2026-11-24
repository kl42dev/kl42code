import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderSession,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
  ProviderApprovalOption,
  UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import {
  PROVIDER_DATA_OMITTED as DATA_OMITTED,
  providerMediaKey,
  providerMediaTextBudget,
  rawProviderSvgSize,
  scanProviderMediaText,
  stripProviderMediaText,
  type ProviderMediaTextBudget,
} from "@t3tools/provider-core/server/providerMediaText";
import {
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  MAX_TOOL_OUTPUT_IMAGES,
  readToolOutputImage,
} from "@t3tools/shared/toolOutput";

const IMAGE_MIME_KEYS = [
  "mimeType",
  "mime_type",
  "media_type",
  "mediaType",
  "mime",
  "type",
] as const;
const IMAGE_BODY_KEYS = new Set(["data", "blob", "base64"]);
const MAX_DEPTH = 32;
const MAX_NODES = 8_192;
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const MIN_IMAGE_SIGNATURE_BYTES = 12;
const IMAGE_HEADER_BYTES = 48;
const BMP_DIB_HEADER_BYTES = new Set([12, 16, 40, 52, 56, 64, 108, 124]);
const IMAGE_FILE_TYPE_BRANDS = new Set([
  "avif",
  "avis",
  "heic",
  "heix",
  "hevc",
  "hevx",
  "heim",
  "heis",
  "hevm",
  "hevs",
]);
const PREVIEW_BASE64_BODY = /^[A-Za-z0-9+/_=\s-]*$/;
const DROP_IMAGE_BODY = Symbol("drop image body");

type UnknownRecord = Record<string, unknown>;

interface InspectionBudget extends ProviderMediaTextBudget {
  remainingNodes: number;
}

function inspectionBudget(): InspectionBudget {
  return { ...providerMediaTextBudget(), remainingNodes: MAX_NODES };
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function imageMime(record: UnknownRecord): string | undefined {
  for (const key of IMAGE_MIME_KEYS) {
    const mime = record[key];
    if (typeof mime === "string" && mime.slice(0, 6).toLowerCase() === "image/") return mime;
  }
  return undefined;
}

function base64Digit(code: number): number {
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return code - 71;
  if (code >= 48 && code <= 57) return code + 4;
  if (code === 43 || code === 45) return 62;
  if (code === 47 || code === 95) return 63;
  return -1;
}

function isBase64Space(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function imageMinimumBytes(bytes: Buffer): number | "more" | undefined {
  if (bytes.length < MIN_IMAGE_SIGNATURE_BYTES) return undefined;
  if (
    bytes.subarray(0, 8).equals(PNG_SIGNATURE) ||
    (bytes[0] === 0xff &&
      bytes[1] === 0xd8 &&
      bytes[2] === 0xff &&
      bytes[3]! >= 0xc0 &&
      bytes[3]! < 0xff) ||
    bytes.toString("latin1", 0, 6) === "GIF87a" ||
    bytes.toString("latin1", 0, 6) === "GIF89a" ||
    (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP")
  ) {
    return MIN_IMAGE_SIGNATURE_BYTES;
  }

  const magic = bytes.readUInt32BE(0);
  if (magic >>> 16 === 0x424d && bytes.readUInt32LE(6) === 0) {
    if (bytes.length < 18) return "more";
    const fileBytes = bytes.readUInt32LE(2);
    const pixelsAt = bytes.readUInt32LE(10);
    const dibBytes = bytes.readUInt32LE(14);
    return BMP_DIB_HEADER_BYTES.has(dibBytes) && pixelsAt >= 14 + dibBytes && pixelsAt < fileBytes
      ? fileBytes
      : undefined;
  }
  if (magic === 0x49492a00 || magic === 0x4d4d002a) {
    const directory = magic === 0x49492a00 ? bytes.readUInt32LE(4) : bytes.readUInt32BE(4);
    return directory >= 8 ? Math.max(MIN_IMAGE_SIGNATURE_BYTES, directory + 6) : undefined;
  }
  if (magic === 0x00000100) {
    if (bytes.length < 22) return "more";
    const directorySize = 6 + 16 * bytes.readUInt16LE(4);
    const imageBytes = bytes.readUInt32LE(14);
    const imageAt = bytes.readUInt32LE(18);
    return directorySize > 6 && imageBytes > 0 && imageAt >= directorySize
      ? imageAt + imageBytes
      : undefined;
  }
  if (bytes.readUInt32BE(4) === 0x66747970 && magic >= 16 && magic % 4 === 0) {
    if (IMAGE_FILE_TYPE_BRANDS.has(bytes.toString("latin1", 8, 12))) return magic;
    const end = Math.min(bytes.length, magic);
    for (let offset = 16; offset + 4 <= end; offset += 4) {
      if (IMAGE_FILE_TYPE_BRANDS.has(bytes.toString("latin1", offset, offset + 4))) return magic;
    }
    if (bytes.length < Math.min(magic, IMAGE_HEADER_BYTES)) return "more";
  }
  return undefined;
}

function isByte(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 255;
}

function hasImageArrayHeader(value: ReadonlyArray<unknown>): boolean {
  if (value.length < MIN_IMAGE_SIGNATURE_BYTES) return false;
  const prefix = value.slice(0, IMAGE_HEADER_BYTES);
  if (!prefix.every(isByte)) return false;
  const minimum = imageMinimumBytes(Buffer.from(prefix));
  return typeof minimum === "number" && value.length >= minimum;
}

type ImageBodyScan =
  | { readonly sizeBytes: number; readonly extraBytes?: number }
  | { readonly next: number };

function scanBase64ImageBody(value: string, mimeDeclared: boolean): ImageBodyScan {
  let digits = 0;
  let padding = 0;
  let lastDigit = 0;
  let prefix = mimeDeclared ? undefined : "";
  let minimumBytes = 0;
  let index = 0;
  for (; index < value.length; index += 1) {
    if (prefix !== undefined && index === 256) break;
    const code = value.charCodeAt(index);
    if (isBase64Space(code)) continue;
    if (code === 61 && padding < 2) {
      padding += 1;
      continue;
    }
    const digit = base64Digit(code);
    if (digit < 0 || padding !== 0) break;
    digits += 1;
    lastDigit = digit;
    if (prefix !== undefined) {
      prefix += value.charAt(index);
      if (
        prefix.length === (MIN_IMAGE_SIGNATURE_BYTES / 3) * 4 ||
        prefix.length === (IMAGE_HEADER_BYTES / 3) * 4
      ) {
        const minimum = imageMinimumBytes(Buffer.from(prefix, "base64"));
        if (minimum === undefined) break;
        if (minimum !== "more") {
          minimumBytes = minimum;
          prefix = undefined;
        }
      }
    }
  }
  // The first non-base64 character can be the colon in a data URL.
  if (index < value.length) return { next: Math.max(0, index - "data".length) };
  const remainder = digits % 4;
  const sizeBytes = Math.floor((digits * 3) / 4);
  const minimum =
    prefix === undefined ? minimumBytes : imageMinimumBytes(Buffer.from(prefix, "base64"));
  if (
    digits < 2 ||
    remainder === 1 ||
    (padding !== 0 && (digits + padding) % 4 !== 0) ||
    (remainder === 2 && (lastDigit & 15) !== 0) ||
    (remainder === 3 && (lastDigit & 3) !== 0) ||
    typeof minimum !== "number" ||
    sizeBytes < minimum
  )
    return { next: value.length };
  return { sizeBytes };
}

function scanImageBody(value: string, mime: string | undefined): ImageBodyScan {
  if (
    mime?.length === 13 &&
    mime.toLowerCase() === "image/svg+xml" &&
    value.trimStart().startsWith("<")
  ) {
    // An explicit SVG body field supplies the media boundary.
    const sizeBytes = Buffer.byteLength(value);
    return { sizeBytes, extraBytes: sizeBytes - value.length };
  }
  const first = value.charCodeAt(0);
  if (
    mime === undefined &&
    (first === 60 ||
      ((first === 0xfeff || isBase64Space(first)) &&
        value.slice(0, 256).trimStart().startsWith("<")))
  ) {
    const sizeBytes = rawProviderSvgSize(value);
    if (sizeBytes !== undefined) return { sizeBytes, extraBytes: sizeBytes - value.length };
  }
  return scanBase64ImageBody(value, mime !== undefined);
}

type ServedBody = "data" | "source";

interface RecordOptions {
  readonly servedBody?: ServedBody;
  readonly content?: ReadonlyArray<unknown>;
}

function strip(
  value: unknown,
  budget: InspectionBudget,
  depth: number,
  key?: string,
  options?: RecordOptions,
): unknown {
  budget.remainingNodes -= 1;
  if (depth > MAX_DEPTH || budget.remainingNodes < 0) {
    if (Array.isArray(value)) return [];
    if (isRecord(value)) return options?.content === undefined ? {} : { content: options.content };
    return DATA_OMITTED;
  }
  if (typeof value === "string") {
    return scanProviderMediaText(value, budget) ?? DATA_OMITTED;
  }
  if (Array.isArray(value)) {
    if (value.length > budget.remainingNodes) return [];
    let next: Array<unknown> | undefined;
    for (let index = 0; index < value.length; index += 1) {
      if (budget.remainingNodes <= 0) return [];
      const entry = value[index];
      const stripped = strip(entry, budget, depth + 1);
      if (stripped !== entry) {
        next ??= value.slice();
        next[index] = stripped;
      }
    }
    return next ?? value;
  }
  if (!isRecord(value)) return value;

  const mime =
    imageMime(value) ??
    (value.type === "image" && isRecord(value.source) ? imageMime(value.source) : undefined);
  const imageBody =
    mime !== undefined ||
    key === "image" ||
    value.type === "image" ||
    value.type === "input_image" ||
    value.type === "output_image";
  let edits: UnknownRecord | undefined;
  let sizeBytes: number | undefined;
  for (const entryKey in value) {
    if (!Object.hasOwn(value, entryKey)) continue;
    if (budget.remainingNodes <= 0) {
      return options?.content === undefined ? {} : { content: options.content };
    }
    const entry = value[entryKey];
    let stripped: unknown;
    if (entryKey === "content" && options?.content !== undefined) {
      stripped = options.content;
    } else if (entryKey === "data" && options?.servedBody === "data") {
      budget.remainingNodes -= 1;
      continue;
    } else if (
      imageBody &&
      IMAGE_BODY_KEYS.has(entryKey) &&
      Array.isArray(entry) &&
      entry.length > 0 &&
      entry.length <= budget.remainingBytes &&
      (mime !== undefined || hasImageArrayHeader(entry)) &&
      entry.every(isByte)
    ) {
      budget.remainingNodes -= 1;
      budget.remainingBytes -= entry.length;
      if (mime === undefined) sizeBytes = entry.length;
      stripped = DROP_IMAGE_BODY;
    } else if (imageBody && IMAGE_BODY_KEYS.has(entryKey) && typeof entry === "string") {
      budget.remainingNodes -= 1;
      if (entry.length > budget.remainingBytes) {
        stripped = DATA_OMITTED;
      } else {
        const body = scanImageBody(entry, mime);
        if ("sizeBytes" in body) {
          budget.remainingBytes = Math.max(
            0,
            budget.remainingBytes - entry.length - (body.extraBytes ?? 0),
          );
          sizeBytes = body.sizeBytes;
          stripped = DROP_IMAGE_BODY;
        } else {
          stripped = scanProviderMediaText(entry, budget, body.next) ?? DATA_OMITTED;
        }
      }
    } else {
      const childKey =
        imageBody && (entryKey === "source" || entryKey === "file") ? "image" : entryKey;
      const childOptions =
        entryKey === "source" && options?.servedBody === "source"
          ? { servedBody: "data" as const }
          : undefined;
      stripped = strip(entry, budget, depth + 1, childKey, childOptions);
    }
    if (stripped !== entry) {
      edits ??= Object.create(null) as UnknownRecord;
      edits[entryKey] = stripped;
    }
  }
  if (edits === undefined) return value;
  const next = { ...value, ...edits };
  for (const bodyKey of IMAGE_BODY_KEYS) {
    if (next[bodyKey] === DROP_IMAGE_BODY) delete next[bodyKey];
  }
  if (sizeBytes !== undefined) next.sizeBytes = sizeBytes;
  return next;
}

function readPreviewImage(block: unknown) {
  if (!isRecord(block) || block.type !== "image") return null;
  const mimeType = isRecord(block.source) ? block.source.media_type : block.mimeType;
  return typeof mimeType === "string" && mimeType.length <= 32 ? readToolOutputImage(block) : null;
}

function stripPreviewBlock(
  block: unknown,
  budget: InspectionBudget,
  depth: number,
  image: NonNullable<ReturnType<typeof readToolOutputImage>>,
) {
  const body = image.data;
  const data =
    body !== undefined &&
    body.length <= MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH &&
    PREVIEW_BASE64_BODY.test(body)
      ? body
      : undefined;
  const cleaned = strip(
    block,
    budget,
    depth,
    undefined,
    data === undefined
      ? undefined
      : { servedBody: isRecord(block) && isRecord(block.source) ? "source" : "data" },
  );
  const preview = readPreviewImage(cleaned);
  if (preview?.mimeType === image.mimeType && preview.data === data) return cleaned;
  return { type: "image", mimeType: image.mimeType, ...(data === undefined ? {} : { data }) };
}

function stripPreviewBlocks(
  blocks: ReadonlyArray<unknown>,
  budget: InspectionBudget,
  depth: number,
): ReadonlyArray<unknown> {
  const limit = Math.min(blocks.length, MAX_NODES);
  let next: Array<unknown> | undefined = blocks.length > limit ? blocks.slice(0, limit) : undefined;
  let slots = MAX_TOOL_OUTPUT_IMAGES;
  for (let index = 0; index < limit; index += 1) {
    const block = blocks[index];
    const image = slots > 0 ? readPreviewImage(block) : null;
    if (image !== null) slots -= 1;
    const cleaned =
      image === null ? strip(block, budget, depth) : stripPreviewBlock(block, budget, depth, image);
    if (cleaned !== block) {
      next ??= blocks.slice();
      next[index] = cleaned;
    }
  }
  if (blocks.length > limit) next?.push(DATA_OMITTED);
  return next ?? blocks;
}

function stripToolOutput(output: unknown, budget: InspectionBudget): unknown {
  if (Array.isArray(output)) return stripPreviewBlocks(output, budget, 1);
  if (isRecord(output) && Array.isArray(output.content)) {
    // Reserve preview indices before inspecting possibly oversized structured output.
    const content = stripPreviewBlocks(output.content, budget, 2);
    return strip(output, budget, 0, undefined, { content });
  }
  const image = readPreviewImage(output);
  return image === null ? strip(output, budget, 0) : stripPreviewBlock(output, budget, 0, image);
}

export function stripUnservedProviderToolPayload(value: unknown): unknown {
  return strip(value, inspectionBudget(), 0);
}

export function stripProviderFailureImageBytes(
  failure: OrchestrationV2ProviderFailure,
  budget = providerMediaTextBudget(),
): OrchestrationV2ProviderFailure {
  const message = stripProviderMediaText(failure.message, budget);
  const code = stripNullableText(failure.code, budget);
  return message === failure.message && code === failure.code
    ? failure
    : { ...failure, message, code };
}

export function stripProviderSessionImageBytes(
  session: OrchestrationV2ProviderSession,
): OrchestrationV2ProviderSession {
  const budget = inspectionBudget();
  const lastError = stripNullableText(session.lastError, budget);
  const extensionStatuses =
    session.extensionStatuses === undefined
      ? undefined
      : stripArray(session.extensionStatuses, budget, (entry) => {
          const key = providerMediaKey(entry.key);
          const text = stripProviderMediaText(entry.text, budget);
          return key === entry.key && text === entry.text ? entry : { ...entry, key, text };
        });
  return lastError === session.lastError && extensionStatuses === session.extensionStatuses
    ? session
    : {
        ...session,
        lastError,
        ...(extensionStatuses === undefined ? {} : { extensionStatuses }),
      };
}

export function stripRuntimeRequestImageBytes(
  request: OrchestrationV2RuntimeRequest,
): OrchestrationV2RuntimeRequest {
  // The provider supplies the capability reason, while feedback and answers echo the user response.
  const { responseCapability } = request;
  if (responseCapability.type !== "not_resumable") return request;
  const reason = stripProviderMediaText(responseCapability.reason);
  return reason === responseCapability.reason
    ? request
    : { ...request, responseCapability: { ...responseCapability, reason } };
}

export function stripProviderSubagentProgress<
  T extends Pick<OrchestrationV2Subagent, "origin" | "progress">,
>(subagent: T): T {
  if (subagent.origin !== "provider_native" || subagent.progress === undefined) return subagent;
  const progress = stripProviderMediaText(subagent.progress);
  return progress === subagent.progress ? subagent : { ...subagent, progress };
}

function stripNullableText(value: string | null, budget: ProviderMediaTextBudget): string | null {
  return value === null ? null : stripProviderMediaText(value, budget);
}

function stripOptionalText(
  value: string | undefined,
  budget: ProviderMediaTextBudget,
): string | undefined {
  return value === undefined ? undefined : stripProviderMediaText(value, budget);
}

function stripArray<T>(
  items: ReadonlyArray<T>,
  budget: InspectionBudget,
  map: (item: T) => T,
): ReadonlyArray<T> {
  // The entries themselves can be live choices, so only inspect lists that fit.
  if (items.length > budget.remainingNodes) return items;
  budget.remainingNodes -= items.length;
  let next: Array<T> | undefined;
  for (let index = 0; index < items.length; index += 1) {
    const entry = items[index]!;
    const stripped = map(entry);
    if (stripped !== entry) {
      next ??= items.slice();
      next[index] = stripped;
    }
  }
  return next ?? items;
}

function stripStringRecord(
  record: Readonly<Record<string, string>>,
  budget: InspectionBudget,
): Readonly<Record<string, string>> {
  const entries: Array<[string, string]> = [];
  let changed = false;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    if (budget.remainingNodes === 0) return record;
    budget.remainingNodes -= 1;
    const entry = record[key]!;
    const stripped = stripProviderMediaText(entry, budget);
    entries.push([key, stripped]);
    changed ||= stripped !== entry;
  }
  return changed ? Object.fromEntries(entries) : record;
}

function stripApprovalOption(
  option: ProviderApprovalOption,
  budget: InspectionBudget,
): ProviderApprovalOption {
  const label = stripProviderMediaText(option.label, budget);
  const warning = stripOptionalText(option.warning, budget);
  return label === option.label && warning === option.warning
    ? option
    : { ...option, label, ...(warning === undefined ? {} : { warning }) };
}

function stripUserInputQuestionOption(
  option: OrchestrationV2UserInputQuestion["options"][number],
  budget: InspectionBudget,
): OrchestrationV2UserInputQuestion["options"][number] {
  // Without an explicit value, both clients submit the visible label.
  const label =
    option.value === undefined ? option.label : stripProviderMediaText(option.label, budget);
  const description = stripProviderMediaText(option.description, budget);
  const preview = stripOptionalText(option.preview, budget);
  return label === option.label && description === option.description && preview === option.preview
    ? option
    : { ...option, label, description, ...(preview === undefined ? {} : { preview }) };
}

function stripUserInputQuestion(
  question: OrchestrationV2UserInputQuestion,
  budget: InspectionBudget,
): OrchestrationV2UserInputQuestion {
  const header = stripProviderMediaText(question.header, budget);
  const text = stripProviderMediaText(question.question, budget);
  const options = stripArray(question.options, budget, (option) =>
    stripUserInputQuestionOption(option, budget),
  );
  const prompt = stripOptionalText(question.formField?.prompt, budget);
  const formField =
    question.formField === undefined || prompt === question.formField.prompt
      ? question.formField
      : { ...question.formField, prompt };
  return header === question.header &&
    text === question.question &&
    options === question.options &&
    formField === question.formField
    ? question
    : {
        ...question,
        header,
        question: text,
        options,
        ...(formField === undefined ? {} : { formField }),
      };
}

function stripUserInputQuestionAnswer(
  answer: UserInputAttachmentAnswerPayload,
  budget: InspectionBudget,
): UserInputAttachmentAnswerPayload {
  // OMP's resolved card echoes the person's answer and repeats the provider's question text.
  if (answer.questionTextById === undefined) return answer;
  const questionTextById = stripStringRecord(answer.questionTextById, budget);
  return questionTextById === answer.questionTextById ? answer : { ...answer, questionTextById };
}

export function stripUnservedProviderTurnItemImageBytes(
  item: OrchestrationV2TurnItem,
  toolNameMirrorsTitle = false,
): OrchestrationV2TurnItem {
  if (item.toolSource !== undefined) {
    const key = providerMediaKey(item.toolSource.key);
    if (key !== item.toolSource.key) item = { ...item, toolSource: { ...item.toolSource, key } };
  }
  switch (item.type) {
    case "dynamic_tool": {
      const budget = inspectionBudget();
      const input = strip(item.input, budget, 0);
      const output = stripToolOutput(item.output, budget);
      const title = stripNullableText(item.title, budget);
      const toolName = toolNameMirrorsTitle && item.toolName === item.title ? title : item.toolName;
      return input === item.input && output === item.output && title === item.title
        ? item
        : { ...item, input, output, title, toolName };
    }
    case "command_execution": {
      const budget = inspectionBudget();
      const input = scanProviderMediaText(item.input, budget) ?? DATA_OMITTED;
      const output =
        item.output === undefined
          ? undefined
          : (scanProviderMediaText(item.output, budget) ?? DATA_OMITTED);
      const title = stripNullableText(item.title, budget);
      return input === item.input && output === item.output && title === item.title
        ? item
        : { ...item, input, output, title };
    }
    case "approval_request": {
      const budget = inspectionBudget();
      const title = stripNullableText(item.title, budget);
      const prompt = stripOptionalText(item.prompt, budget);
      const reason = stripOptionalText(item.reason, budget);
      const appName = stripOptionalText(item.appName, budget);
      const options =
        item.options === undefined
          ? undefined
          : stripArray(item.options, budget, (option) => stripApprovalOption(option, budget));
      return title === item.title &&
        prompt === item.prompt &&
        reason === item.reason &&
        appName === item.appName &&
        options === item.options
        ? item
        : {
            ...item,
            title,
            ...(prompt === undefined ? {} : { prompt }),
            ...(reason === undefined ? {} : { reason }),
            ...(appName === undefined ? {} : { appName }),
            ...(options === undefined ? {} : { options }),
          };
    }
    case "user_input_request": {
      const budget = inspectionBudget();
      const title = stripNullableText(item.title, budget);
      const questions = stripArray(item.questions, budget, (question) =>
        stripUserInputQuestion(question, budget),
      );
      const questionAnswer =
        item.questionAnswer === undefined
          ? undefined
          : stripUserInputQuestionAnswer(item.questionAnswer, budget);
      return title === item.title &&
        questions === item.questions &&
        questionAnswer === item.questionAnswer
        ? item
        : {
            ...item,
            title,
            questions,
            ...(questionAnswer === undefined ? {} : { questionAnswer }),
          };
    }
    case "error": {
      const budget = inspectionBudget();
      const title = stripNullableText(item.title, budget);
      const failure = stripProviderFailureImageBytes(item.failure, budget);
      return title === item.title && failure === item.failure ? item : { ...item, title, failure };
    }
    case "system_notice": {
      const budget = inspectionBudget();
      const title = stripNullableText(item.title, budget);
      const message = stripProviderMediaText(item.message, budget);
      return title === item.title && message === item.message ? item : { ...item, title, message };
    }
    case "compaction": {
      const budget = inspectionBudget();
      const title = stripNullableText(item.title, budget);
      const summary = stripOptionalText(item.summary, budget);
      return title === item.title && summary === item.summary
        ? item
        : { ...item, title, ...(summary === undefined ? {} : { summary }) };
    }
    case "notification": {
      const budget = inspectionBudget();
      const title = stripNullableText(item.title, budget);
      const summary = stripProviderMediaText(item.summary, budget);
      const detail = stripOptionalText(item.detail, budget);
      return title === item.title && summary === item.summary && detail === item.detail
        ? item
        : { ...item, title, summary, ...(detail === undefined ? {} : { detail }) };
    }
    case "subagent":
      return stripProviderSubagentProgress(item);
    case "user_message":
    case "assistant_message":
    case "reasoning":
    case "proposed_plan":
    case "todo_list":
    case "file_change":
    case "file_search":
    case "web_search":
    case "checkpoint":
    case "run_interrupt_request":
    case "run_interrupt_result":
    case "handoff":
    case "fork":
    case "thread_created":
    case "secret_request":
    case "link_request":
      return item;
    default:
      return item satisfies never;
  }
}
