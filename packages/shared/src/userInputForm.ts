import type {
  OrchestrationV2RuntimeRequest,
  OrchestrationV2UserInputQuestion,
  ProviderUserInputAnswers,
} from "@t3tools/contracts";

export function canDismissUserInput(request: OrchestrationV2RuntimeRequest): boolean {
  const capability = request.responseCapability;
  return (
    request.kind === "user_input" &&
    (capability.type === "message" ||
      (capability.type === "live" && capability.supportsDismissal === true))
  );
}

export function isUserInputForm(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
): boolean {
  return questions.length > 0 && questions.every((question) => question.formField !== undefined);
}

export function userInputQuestionText(question: OrchestrationV2UserInputQuestion): string {
  if (!question.formField) return question.question;
  if (question.formField.prompt !== undefined) return question.formField.prompt;
  // The first WS bridge escaped punctuation before persisting form questions.
  return question.question.replace(/\\([!-/:-@[-`{-~])/g, "$1");
}

export function presentUserInputAnswers(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  answers: ProviderUserInputAnswers,
) {
  const display = new Map(Object.entries(answers));
  const text: Array<readonly [string, string]> = [];
  for (const question of questions) {
    const { formField } = question;
    if (formField?.kind === "choice") {
      const submitted = display.get(question.id);
      const label = (value: string) =>
        question.options.find((option) => (option.value ?? option.label) === value)?.label ?? value;
      if (Array.isArray(submitted)) {
        const values = submitted.filter(
          (value): value is string =>
            typeof value === "string" && value !== formField.skipOptionValue,
        );
        if (values.length === 0) display.delete(question.id);
        else display.set(question.id, values.map(label));
      } else if (typeof submitted === "string") {
        if (submitted === formField.skipOptionValue) display.delete(question.id);
        else display.set(question.id, label(submitted));
      }
    }
    if (!formField || display.has(question.id)) {
      text.push([question.id, userInputQuestionText(question)]);
    }
  }
  return { answers: Object.fromEntries(display), questionTextById: Object.fromEntries(text) };
}

type FormField = NonNullable<OrchestrationV2UserInputQuestion["formField"]>;
type TextField = Extract<FormField, { kind: "text" }>;
type ChoiceField = Extract<FormField, { kind: "choice" }>;
type FormValue = string | number | string[];
type FieldResult = { readonly value: FormValue | undefined } | { readonly error: string };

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

export function normalizeUserInputFormAnswers(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  answers: ProviderUserInputAnswers | undefined,
  firstPatternMismatch: (
    checks: ReadonlyArray<{ pattern: string; value: string }>,
  ) => number | undefined,
):
  | {
      readonly answers: Record<string, string | string[]>;
    }
  | { readonly error: string } {
  if (answers === undefined) return { error: "Submit answers or dismiss the form." };
  const questionIds = new Set(questions.map((question) => question.id));
  if (Object.keys(answers).some((id) => !questionIds.has(id))) {
    return { error: "The answer contains an unknown form field." };
  }
  const entries: Array<readonly [string, FormValue]> = [];
  const checks: Array<{ id: string; pattern: string; value: string }> = [];
  for (const question of questions) {
    const field = question.formField;
    if (field === undefined) return { error: "This form field cannot be answered in T3 Code." };
    const answer = Object.hasOwn(answers, question.id) ? answers[question.id] : undefined;
    const result =
      field.kind === "text"
        ? readTextValue(question, field, answer)
        : readChoiceValue(question, field, answer);
    if ("error" in result) return { error: `${question.id.slice(0, 120)}: ${result.error}` };
    if (result.value === undefined) continue;
    entries.push([question.id, result.value]);
    if (field.kind === "text" && field.pattern && String(result.value).trim()) {
      checks.push({ id: question.id, pattern: field.pattern, value: String(result.value) });
    }
  }
  if (checks.length > 0) {
    const mismatch = firstPatternMismatch(checks);
    if (mismatch === undefined) {
      return {
        error: "The requested format could not be checked. Shorten the answer or dismiss the form.",
      };
    }
    const failed = checks[mismatch];
    if (failed)
      return { error: `${failed.id.slice(0, 120)}: Enter a value matching the requested format.` };
  }
  return {
    answers: Object.fromEntries(
      entries.map(([id, value]) => [id, typeof value === "number" ? String(value) : value]),
    ),
  };
}
