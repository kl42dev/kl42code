import { expect, it } from "@effect/vitest";
import { ompAskQuestions, ompAskResponse, ompDialogQuestion } from "./questions.ts";
it("preserves native ask order, multi selection, custom input and cancellation", () => {
  const questions = ompAskQuestions({
    questions: [
      {
        id: "scope",
        question: "Which scopes?",
        multi: true,
        options: [{ label: "Web" }, { label: "Mobile" }],
      },
      { id: "name", question: "Name?", options: [] },
    ],
  });
  expect(questions[0]?.multiSelect).toBe(true);
  expect(ompAskResponse(questions, { name: "Demo", scope: ["Web", "Mobile"] })).toEqual({
    answers: [
      { id: "scope", selectedOptions: ["Web", "Mobile"] },
      { id: "name", selectedOptions: [], customInput: "Demo" },
    ],
  });
  expect(ompAskResponse(questions, undefined)).toEqual({ cancelled: true });
});

it("marks checked rows of an ask checkbox select and keeps their raw values", () => {
  const question = ompDialogQuestion("select-1", "select", "Which scopes?", {
    options: ["Web", "Mobile", "", "Done selecting"],
    selectionMarker: "checkbox",
    checkedIndices: [1],
    markableCount: 3,
  });
  expect(question.options.map(({ label, value }) => [label, value])).toEqual([
    ["☐ Web", "Web"],
    ["☑ Mobile", "Mobile"],
    ["☐ Empty value", ""],
    ["Done selecting", "Done selecting"],
  ]);
  const radio = ompDialogQuestion("select-2", "select", "One?", {
    options: ["A", "B"],
    selectionMarker: "radio",
    checkedIndices: [0],
  });
  expect(radio.options.map((option) => option.label)).toEqual(["A", "B"]);
});
