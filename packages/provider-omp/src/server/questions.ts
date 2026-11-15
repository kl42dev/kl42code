import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts";
import {
  ompRecordField as field,
  ompRecordNumber as number,
  ompRecordString as string,
} from "./rpc.ts";

export function ompAskQuestions(event: unknown): ReadonlyArray<OrchestrationV2UserInputQuestion> {
  const questions = field(event, "questions");
  if (!Array.isArray(questions)) return [];
  return questions.flatMap((question) => {
    const id = string(question, "id");
    const text = string(question, "question");
    if (!id || !text) return [];
    const options = field(question, "options");
    return [
      {
        id,
        header: string(question, "header") ?? "Question",
        question: text,
        multiSelect: field(question, "multi") === true,
        allowCustomAnswer: true,
        options: Array.isArray(options)
          ? options.flatMap((option) => {
              const label = string(option, "label");
              return label
                ? [{ label, value: label, description: string(option, "description") ?? label }]
                : [];
            })
          : [],
      },
    ];
  });
}

export function ompAskResponse(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  answers: Record<string, unknown> | undefined,
) {
  if (answers === undefined) return { cancelled: true };
  return {
    answers: questions.map((question) => {
      const answer = answers[question.id];
      const values = Array.isArray(answer)
        ? answer.filter((value): value is string => typeof value === "string")
        : typeof answer === "string"
          ? [answer]
          : [];
      const labels = new Set(question.options.map((option) => option.label));
      const selectedOptions = values.filter((value) => labels.has(value));
      const customInput = values.filter((value) => !labels.has(value)).join("\n");
      return { id: question.id, selectedOptions, ...(customInput ? { customInput } : {}) };
    }),
  };
}

/** One `select`, `input` or `editor` extension dialog as a single question. */
export function ompDialogQuestion(
  questionId: string,
  method: "select" | "input" | "editor",
  title: string,
  event: unknown,
): OrchestrationV2UserInputQuestion {
  const rawOptions = field(event, "options");
  const options =
    method === "select" && Array.isArray(rawOptions)
      ? selectOptions(rawOptions, event)
      : method === "editor"
        ? []
        : [
            {
              label: "Submit empty value",
              description: "Send an empty string to the extension.",
              value: "",
            },
          ];
  // Omp's select and editor dialogs carry only a title, so show it once, as the question.
  // Extensions may send a blank placeholder, which is not a valid question.
  const detail = [string(event, "message"), string(event, "placeholder")].find(
    (text) => text !== undefined && text.trim().length > 0,
  );
  return {
    id: questionId,
    header: detail === undefined ? "Question" : title,
    question: detail ?? title,
    ...(method === "editor" ? { initialAnswer: string(event, "prefill") ?? "" } : {}),
    options,
  };
}

// An `ask` checkbox group re-sends its select after every toggle; the marker shows what is checked.
function selectOptions(rawOptions: ReadonlyArray<unknown>, event: unknown) {
  const checkbox = string(event, "selectionMarker") === "checkbox";
  const markable = number(event, "markableCount") ?? rawOptions.length;
  const checkedField = field(event, "checkedIndices");
  const checked = new Set(Array.isArray(checkedField) ? checkedField : []);
  return rawOptions.flatMap((option, index) => {
    if (typeof option !== "string") return [];
    const text = option || "Empty value";
    const marker = checkbox && index < markable ? (checked.has(index) ? "☑ " : "☐ ") : "";
    return [{ label: `${marker}${text}`, description: text, value: option }];
  });
}
