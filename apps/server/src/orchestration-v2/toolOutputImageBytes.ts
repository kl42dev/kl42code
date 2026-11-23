import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderSession,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
  ProviderApprovalOption,
  UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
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
const MAX_BYTES = 16 * 1024 * 1024;
const BASE64_BODY = /^[A-Za-z0-9+/_-]+={0,2}$/;
const WRAPPED_BASE64_PREFIX_LINE = /^[A-Za-z0-9+/_-]{16,}$/;
const WRAPPED_BASE64_CHARS = /^[A-Za-z0-9+/_=\r\n-]+$/;
const PREVIEW_BASE64_BODY = /^[A-Za-z0-9+/_=\s-]*$/;
const RAW_SVG_DATA_URL_CLOSED =
  /(?:(?<=\\(?:[nrt]|u000[9aAdD]))|\b)data:image\/svg\+xml(?:;[^\s,;'"<>\x60()[\]{}\\]+)*,[ \t]*<(?:svg\b|\?xml\b)(?:[^<]|<(?!\/svg\b))*<\/svg>/gi;
const IMAGE_DATA_URL =
  /(?:(?<=\\(?:[nrt]|u000[9aAdD]))|\b)data:image\/(?:svg\+xml(?:;[^\s,;'"<>\x60()[\]{}\\]+)*,[ \t]*<(?:svg\b|\?xml\b)[^\r\n]*|[\w!#$&^.+-]+(?:;[^\s,;'"<>\x60()[\]{}\\]+)*,[^\s'"<>\x60()[\]{}\\]*[^\s.,;:!?'"<>\x60()[\]{}\\])/gi;

const IMAGE_OMITTED = "[image omitted]";
const DATA_OMITTED = "[data omitted]";
const DROP_IMAGE_BODY = Symbol("drop image body");

type UnknownRecord = Record<string, unknown>;

interface InspectionBudget {
  remainingNodes: number;
  remainingBytes: number;
}

function inspectionBudget(): InspectionBudget {
  return { remainingNodes: MAX_NODES, remainingBytes: MAX_BYTES };
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasImageMime(record: UnknownRecord): boolean {
  return IMAGE_MIME_KEYS.some((key) => {
    const mime = record[key];
    return typeof mime === "string" && mime.slice(0, "image/".length).toLowerCase() === "image/";
  });
}

function compactBase64BodySize(compact: string, requireStrictPadding: boolean): number | undefined {
  const length = compact.length - (compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0);
  const remainder = length % 4;
  // Short URL-safe identifiers can look like a body but fail the final sextet's padding bits.
  if (
    (requireStrictPadding || compact.length < 64) &&
    (length < 2 ||
      remainder === 1 ||
      (length < compact.length && compact.length % 4 !== 0) ||
      (remainder === 2 && !"AQgw".includes(compact.charAt(length - 1))) ||
      (remainder === 3 && !"AEIMQUYcgkosw048".includes(compact.charAt(length - 1))))
  ) {
    return undefined;
  }
  return BASE64_BODY.test(compact) ? Math.floor((length * 3) / 4) : undefined;
}

function base64BodySize(value: string): number | undefined {
  if (!value.includes("\n") && !value.includes("\r")) {
    return compactBase64BodySize(value, false);
  }
  // Line-wrapped base64 contains only base64 characters and line breaks, never spaces or punctuation.
  if (!WRAPPED_BASE64_CHARS.test(value)) return undefined;
  const trimmed = value.replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, "");
  if (trimmed.length === 0) return undefined;
  const lines = trimmed.split(/\r?\n/);
  if (lines.length === 1) {
    return compactBase64BodySize(lines[0]!, false);
  }
  for (let index = 0; index < lines.length - 1; index += 1) {
    if (!WRAPPED_BASE64_PREFIX_LINE.test(lines[index]!)) return undefined;
  }
  if (!BASE64_BODY.test(lines[lines.length - 1]!)) return undefined;
  const compact = lines.join("");
  if (/[+/]/.test(compact) && /[-_]/.test(compact)) return undefined;
  return compactBase64BodySize(compact, true);
}

function spendText(value: string, budget: InspectionBudget): boolean {
  if (value.length > budget.remainingBytes) return false;
  const bytes = Buffer.byteLength(value);
  const fits = bytes <= budget.remainingBytes;
  budget.remainingBytes = Math.max(0, budget.remainingBytes - bytes);
  return fits;
}

function stripImageDataUrls(value: string): string {
  let result = value;
  if (/data:image\/svg\+xml/i.test(result)) {
    // Only scan up to the last closing </svg>, guaranteeing linear time on unclosed payloads.
    const lastClose = result.toLowerCase().lastIndexOf("</svg>");
    if (lastClose !== -1) {
      const end = lastClose + "</svg>".length;
      const prefix = result.slice(0, end);
      const replaced = prefix.replace(RAW_SVG_DATA_URL_CLOSED, IMAGE_OMITTED);
      if (replaced !== prefix) {
        result = replaced + result.slice(end);
      }
    }
  }
  return result.replace(IMAGE_DATA_URL, (url) =>
    url.length < IMAGE_OMITTED.length ? "[image]" : IMAGE_OMITTED,
  );
}

export function stripProviderMediaText(value: string): string {
  return value.length <= MAX_BYTES && Buffer.byteLength(value) <= MAX_BYTES
    ? stripImageDataUrls(value)
    : DATA_OMITTED;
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
    return spendText(value, budget) ? stripImageDataUrls(value) : DATA_OMITTED;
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

  const media = hasImageMime(value);
  const imageBody =
    media ||
    key === "image" ||
    value.type === "image" ||
    value.type === "input_image" ||
    value.type === "output_image";
  let edits: UnknownRecord | undefined;
  let sizeBytes: number | undefined;
  for (const entryKey in value) {
    if (!Object.hasOwn(value, entryKey)) continue;
    if (
      budget.remainingNodes <= 0 ||
      !spendText(entryKey, budget) ||
      stripImageDataUrls(entryKey) !== entryKey
    ) {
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
      entry !== null &&
      typeof entry === "object"
    ) {
      budget.remainingNodes -= 1;
      stripped = DROP_IMAGE_BODY;
    } else if (imageBody && IMAGE_BODY_KEYS.has(entryKey) && typeof entry === "string") {
      budget.remainingNodes -= 1;
      const inspected = spendText(entry, budget);
      const bytes = inspected ? base64BodySize(entry) : undefined;
      const svg = inspected && media && /^\s*(?:<svg\b|<\?xml\b)/i.test(entry);
      if (
        !inspected ||
        bytes !== undefined ||
        svg ||
        value.type === "base64" ||
        entryKey === "base64" ||
        (media && PREVIEW_BASE64_BODY.test(entry))
      ) {
        if (bytes !== undefined) sizeBytes = bytes;
        else if (svg) sizeBytes = Buffer.byteLength(entry);
        stripped = DROP_IMAGE_BODY;
      } else {
        stripped = stripImageDataUrls(entry);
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

function stripToolOutput(output: unknown): unknown {
  const budget = inspectionBudget();
  if (Array.isArray(output)) return stripPreviewBlocks(output, budget, 1);
  if (isRecord(output) && Array.isArray(output.content)) {
    // Reserve preview indices before inspecting possibly oversized structured output.
    const content = stripPreviewBlocks(output.content, budget, 2);
    return strip(output, budget, 0, undefined, { content });
  }
  const image = readPreviewImage(output);
  return image === null ? strip(output, budget, 0) : stripPreviewBlock(output, budget, 0, image);
}

export function stripProviderFailureImageBytes(
  failure: OrchestrationV2ProviderFailure,
): OrchestrationV2ProviderFailure {
  const message = stripProviderMediaText(failure.message);
  const code = failure.code === null ? null : stripProviderMediaText(failure.code);
  return message === failure.message && code === failure.code
    ? failure
    : { ...failure, message, code };
}

export function stripProviderSessionImageBytes(
  session: OrchestrationV2ProviderSession,
): OrchestrationV2ProviderSession {
  const lastError = stripNullableText(session.lastError);
  const extensionStatuses =
    session.extensionStatuses === undefined
      ? undefined
      : stripArray(session.extensionStatuses, (entry) => {
          const key = stripProviderMediaText(entry.key);
          const text = stripProviderMediaText(entry.text);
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
  const { responseCapability, feedback, answers } = request;
  let capability = responseCapability;
  if (responseCapability.type === "not_resumable") {
    const reason = stripProviderMediaText(responseCapability.reason);
    if (reason !== responseCapability.reason) capability = { ...responseCapability, reason };
  }
  const cleanFeedback = feedback === undefined ? undefined : stripProviderMediaText(feedback);
  const cleanAnswers = answers === undefined ? undefined : strip(answers, inspectionBudget(), 0);
  return capability === responseCapability && cleanFeedback === feedback && cleanAnswers === answers
    ? request
    : {
        ...request,
        responseCapability: capability,
        ...(cleanFeedback === undefined ? {} : { feedback: cleanFeedback }),
        ...(answers === undefined ? {} : { answers: isRecord(cleanAnswers) ? cleanAnswers : {} }),
      };
}

function stripNullableText(value: string | null): string | null {
  return value === null ? null : stripProviderMediaText(value);
}

function stripOptionalText(value: string | undefined): string | undefined {
  return value === undefined ? undefined : stripProviderMediaText(value);
}

function stripArray<T>(items: ReadonlyArray<T>, map: (item: T) => T): ReadonlyArray<T> {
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
): Readonly<Record<string, string>> {
  let next: Record<string, string> | undefined;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    const entry = record[key]!;
    const stripped = stripProviderMediaText(entry);
    if (stripped !== entry) {
      next ??= { ...record };
      next[key] = stripped;
    }
  }
  return next ?? record;
}

function stripApprovalOption(option: ProviderApprovalOption): ProviderApprovalOption {
  const label = stripProviderMediaText(option.label);
  const warning = stripOptionalText(option.warning);
  return label === option.label && warning === option.warning
    ? option
    : { ...option, label, ...(warning === undefined ? {} : { warning }) };
}

function stripUserInputQuestionOption(
  option: OrchestrationV2UserInputQuestion["options"][number],
): OrchestrationV2UserInputQuestion["options"][number] {
  const label = stripProviderMediaText(option.label);
  const description = stripProviderMediaText(option.description);
  const value = stripOptionalText(option.value);
  const preview = stripOptionalText(option.preview);
  return label === option.label &&
    description === option.description &&
    value === option.value &&
    preview === option.preview
    ? option
    : {
        ...option,
        label,
        description,
        ...(value === undefined ? {} : { value }),
        ...(preview === undefined ? {} : { preview }),
      };
}

function stripUserInputFormField(
  formField: NonNullable<OrchestrationV2UserInputQuestion["formField"]>,
): NonNullable<OrchestrationV2UserInputQuestion["formField"]> {
  const prompt = stripOptionalText(formField.prompt);
  if (formField.kind === "text") {
    return prompt === formField.prompt ? formField : { ...formField, prompt };
  }
  const initialOptionValues =
    formField.initialOptionValues === undefined
      ? undefined
      : stripArray(formField.initialOptionValues, stripProviderMediaText);
  const skipOptionValue = stripOptionalText(formField.skipOptionValue);
  const unlabelledOptionValues =
    formField.unlabelledOptionValues === undefined
      ? undefined
      : stripArray(formField.unlabelledOptionValues, stripProviderMediaText);
  const disabledOptionValues =
    formField.disabledOptionValues === undefined
      ? undefined
      : stripArray(formField.disabledOptionValues, stripProviderMediaText);
  return prompt === formField.prompt &&
    initialOptionValues === formField.initialOptionValues &&
    skipOptionValue === formField.skipOptionValue &&
    unlabelledOptionValues === formField.unlabelledOptionValues &&
    disabledOptionValues === formField.disabledOptionValues
    ? formField
    : {
        ...formField,
        ...(prompt === undefined ? {} : { prompt }),
        ...(initialOptionValues === undefined ? {} : { initialOptionValues }),
        ...(skipOptionValue === undefined ? {} : { skipOptionValue }),
        ...(unlabelledOptionValues === undefined ? {} : { unlabelledOptionValues }),
        ...(disabledOptionValues === undefined ? {} : { disabledOptionValues }),
      };
}

function stripUserInputQuestion(
  question: OrchestrationV2UserInputQuestion,
): OrchestrationV2UserInputQuestion {
  const header = stripProviderMediaText(question.header);
  const text = stripProviderMediaText(question.question);
  const initialAnswer = stripOptionalText(question.initialAnswer);
  const options = stripArray(question.options, stripUserInputQuestionOption);
  const formField =
    question.formField === undefined ? undefined : stripUserInputFormField(question.formField);
  return header === question.header &&
    text === question.question &&
    initialAnswer === question.initialAnswer &&
    options === question.options &&
    formField === question.formField
    ? question
    : {
        ...question,
        header,
        question: text,
        ...(initialAnswer === undefined ? {} : { initialAnswer }),
        options,
        ...(formField === undefined ? {} : { formField }),
      };
}

function stripUserInputQuestionAnswer(
  answer: UserInputAttachmentAnswerPayload,
): UserInputAttachmentAnswerPayload {
  const questionTextById =
    answer.questionTextById === undefined ? undefined : stripStringRecord(answer.questionTextById);
  const cleanAnswers = strip(answer.answers, inspectionBudget(), 0);
  return questionTextById === answer.questionTextById && cleanAnswers === answer.answers
    ? answer
    : {
        ...answer,
        ...(questionTextById === undefined ? {} : { questionTextById }),
        answers: isRecord(cleanAnswers) ? cleanAnswers : {},
      };
}

export function stripUnservedProviderTurnItemImageBytes(
  item: OrchestrationV2TurnItem,
): OrchestrationV2TurnItem {
  switch (item.type) {
    case "dynamic_tool": {
      const input = strip(item.input, inspectionBudget(), 0);
      const output = stripToolOutput(item.output);
      const title = stripNullableText(item.title);
      return input === item.input && output === item.output && title === item.title
        ? item
        : { ...item, input, output, title };
    }
    case "command_execution": {
      const input = stripProviderMediaText(item.input);
      const output = stripOptionalText(item.output);
      const title = stripNullableText(item.title);
      return input === item.input && output === item.output && title === item.title
        ? item
        : { ...item, input, output, title };
    }
    case "approval_request": {
      const title = stripNullableText(item.title);
      const prompt = stripOptionalText(item.prompt);
      const reason = stripOptionalText(item.reason);
      const appName = stripOptionalText(item.appName);
      const options =
        item.options === undefined ? undefined : stripArray(item.options, stripApprovalOption);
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
      const title = stripNullableText(item.title);
      const questions = stripArray(item.questions, stripUserInputQuestion);
      const questionAnswer =
        item.questionAnswer === undefined
          ? undefined
          : stripUserInputQuestionAnswer(item.questionAnswer);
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
      const title = stripNullableText(item.title);
      const failure = stripProviderFailureImageBytes(item.failure);
      return title === item.title && failure === item.failure ? item : { ...item, title, failure };
    }
    case "system_notice": {
      const title = stripNullableText(item.title);
      const message = stripProviderMediaText(item.message);
      const mcpSignIn =
        item.mcpSignIn === undefined
          ? undefined
          : (() => {
              const server = stripProviderMediaText(item.mcpSignIn.server);
              return server === item.mcpSignIn.server
                ? item.mcpSignIn
                : { ...item.mcpSignIn, server };
            })();
      return title === item.title && message === item.message && mcpSignIn === item.mcpSignIn
        ? item
        : {
            ...item,
            title,
            message,
            ...(mcpSignIn === undefined ? {} : { mcpSignIn }),
          };
    }
    case "compaction": {
      const title = stripNullableText(item.title);
      const summary = stripOptionalText(item.summary);
      return title === item.title && summary === item.summary
        ? item
        : { ...item, title, ...(summary === undefined ? {} : { summary }) };
    }
    case "notification": {
      const title = stripNullableText(item.title);
      const summary = stripProviderMediaText(item.summary);
      const detail = stripOptionalText(item.detail);
      return title === item.title && summary === item.summary && detail === item.detail
        ? item
        : { ...item, title, summary, ...(detail === undefined ? {} : { detail }) };
    }
    default:
      return item;
  }
}
