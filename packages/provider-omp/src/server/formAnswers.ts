// @effect-diagnostics nodeBuiltinImport:off - the VM bounds provider-supplied pattern validation.
import * as NodeVM from "node:vm";
import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts";

type FormField = NonNullable<OrchestrationV2UserInputQuestion["formField"]>;
type TextField = Extract<FormField, { kind: "text" }>;
type ChoiceField = Extract<FormField, { kind: "choice" }>;
type FormValue = string | number | string[];
type FieldResult = { readonly value: FormValue | undefined } | { readonly error: string };

const matchPattern = new NodeVM.Script(`
  let regex;
  try { regex = new RegExp("^(?:" + pattern + ")$", "v"); } catch {}
  regex === undefined || regex.test(value);
`);

function readTextValue(
  question: OrchestrationV2UserInputQuestion,
  field: TextField,
  answer: unknown,
): FieldResult {
  const numeric = field.inputType === "number";
  if (
    answer !== undefined &&
    typeof answer !== "string" &&
    !(numeric && typeof answer === "number" && Number.isFinite(answer))
  ) {
    return { error: numeric ? "Enter a number." : "Enter text." };
  }
  const original = String(answer ?? "");
  if (original.trim() === "") {
    return question.required ? { error: "Enter an answer." } : { value: original || undefined };
  }
  const value = numeric ? Number(original) : original;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return { error: "Enter a number." };
    if (field.min !== undefined && value < field.min) return { error: `Minimum ${field.min}.` };
    if (field.max !== undefined && value > field.max) return { error: `Maximum ${field.max}.` };
  }
  const text = String(value);
  if (field.minLength !== undefined && text.length < field.minLength) {
    return { error: `Enter at least ${field.minLength} characters.` };
  }
  if (field.maxLength !== undefined && text.length > field.maxLength) {
    return { error: `Enter at most ${field.maxLength} characters.` };
  }
  if (field.inputType === "email" && !/^[^\s@]+@[^\s@]+$/.test(text)) {
    return { error: "Enter an email address." };
  }
  if (field.inputType === "url" && !URL.canParse(text)) return { error: "Enter a full URL." };
  if (field.pattern) {
    try {
      if (
        matchPattern.runInNewContext({ pattern: field.pattern, value: text }, { timeout: 25 }) !==
        true
      ) {
        return { error: "Enter a value matching the requested format." };
      }
    } catch {
      return {
        error: "The requested format could not be checked. Shorten the answer or dismiss the form.",
      };
    }
  }
  return { value };
}

function readChoiceValue(
  question: OrchestrationV2UserInputQuestion,
  field: ChoiceField,
  answer: unknown,
): FieldResult {
  const available = new Set(question.options.map((option) => option.value ?? option.label));
  const omitted =
    answer === undefined || (answer === "" && !question.required && !available.has(""));
  const choices = Array.isArray(answer) ? answer : omitted ? [] : [answer];
  // Older clients send a single string when they use the free-text option of a multi-select.
  if (
    (question.multiSelect
      ? !omitted &&
        typeof answer === "string" &&
        (!question.allowCustomAnswer || available.has(answer))
      : Array.isArray(answer)) ||
    choices.some((choice) => typeof choice !== "string")
  ) {
    return { error: "Use the offered choices." };
  }
  if (field.skipOptionValue !== undefined && choices.includes(field.skipOptionValue)) {
    return choices.length === 1
      ? { value: undefined }
      : { error: "Leave the field blank or choose an answer." };
  }
  const selected = new Set<string>();
  let other: string | undefined;
  for (const choice of choices) {
    if (available.has(choice)) {
      if (selected.has(choice)) return { error: "Select each option once." };
      selected.add(choice);
    } else if (
      question.allowCustomAnswer &&
      other === undefined &&
      !field.disabledOptionValues?.includes(choice) &&
      choice.trim() !== ""
    ) {
      const text = choice.trim();
      if (available.has(text) || field.disabledOptionValues?.includes(text)) {
        return { error: "Select an available option or enter a different answer." };
      }
      other = text;
    } else {
      return { error: "Use the offered choices." };
    }
  }
  if (other !== undefined) selected.add(other);
  if (selected.size === 0) {
    return question.required ? { error: "Choose an answer." } : { value: undefined };
  }
  return { value: question.multiSelect ? [...selected] : selected.values().next().value };
}

export function encodeOmpFormAnswers(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  answers: Record<string, unknown> | undefined,
):
  | {
      readonly entries: ReadonlyArray<readonly [string, FormValue]>;
      readonly answers: Record<string, string | string[]>;
    }
  | { readonly error: string } {
  if (answers === undefined) return { error: "Submit answers or dismiss the form." };
  const questionIds = new Set(questions.map((question) => question.id));
  if (Object.keys(answers).some((id) => !questionIds.has(id))) {
    return { error: "The answer contains an unknown form field." };
  }
  const entries: Array<readonly [string, FormValue]> = [];
  for (const question of questions) {
    const field = question.formField;
    if (field === undefined) return { error: "This form field cannot be answered in T3 Code." };
    const answer = Object.hasOwn(answers, question.id) ? answers[question.id] : undefined;
    const result =
      field.kind === "text"
        ? readTextValue(question, field, answer)
        : readChoiceValue(question, field, answer);
    if ("error" in result) return { error: `${question.id.slice(0, 120)}: ${result.error}` };
    if (result.value !== undefined) entries.push([question.id, result.value]);
  }
  return {
    entries,
    answers: Object.fromEntries(
      entries.map(([id, value]) => [id, typeof value === "number" ? String(value) : value]),
    ),
  };
}
