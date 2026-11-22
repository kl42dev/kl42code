import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts";
import { parseHtmlFragment } from "@t3tools/shared/markdownPipeline";

type HtmlRoot = ReturnType<typeof parseHtmlFragment>;
type HtmlElement = Extract<HtmlRoot["children"][number], { type: "element" }>;
type HtmlNode = HtmlRoot["children"][number] | HtmlElement["children"][number];
type FormField = NonNullable<OrchestrationV2UserInputQuestion["formField"]>;
type TextField = Extract<FormField, { kind: "text" }>;

interface Choice {
  value: string;
  label: string;
  checked: boolean;
  disabled: boolean;
}

interface FieldText {
  name: string;
  label: string;
  section: string;
  context: string;
  required: boolean;
}

type Control = FieldText &
  (
    | { kind: "text"; value: string; placeholder: string; field: TextField }
    | { kind: "radio" | "checkbox" | "select"; multiple: boolean; choices: Choice[] }
  );

export interface OmpForm {
  readonly title: string;
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  readonly namesById: ReadonlyMap<string, string>;
}

const inert = new Set([
  "button",
  "head",
  "iframe",
  "link",
  "meta",
  "noscript",
  "script",
  "style",
  "template",
  "title",
]);
const block = new Set(["p", "div", "li", "td", "th", "tr", "section", "article", "br", "hr"]);
const ignoredInputs = new Set(["button", "hidden", "image", "reset", "submit"]);
const controls = new Set(["input", "select", "textarea"]);
const labelBlocks = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "figure",
  "figcaption",
  "footer",
  "header",
  "li",
  "main",
  "nav",
  "p",
  "section",
  "summary",
]);

function attr(node: HtmlElement, key: string): string | undefined {
  const value = node.properties[key];
  return typeof value === "string" ? value : undefined;
}

function labelTarget(node: HtmlElement): string | undefined {
  const target = node.properties.htmlFor;
  if (typeof target === "string") return target;
  return Array.isArray(target) && target.length === 1 && typeof target[0] === "string"
    ? target[0]
    : undefined;
}

function numberAttr(node: HtmlElement, key: string): number | undefined {
  const value = node.properties[key];
  if (typeof value !== "number" && (typeof value !== "string" || value.trim() === "")) {
    return undefined;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function* elements(
  root: HtmlRoot | HtmlElement,
  stopAt?: string,
): IteratorObject<HtmlElement, void, unknown> {
  for (const node of root.children) {
    if (node.type !== "element" || inert.has(node.tagName)) continue;
    yield node;
    if (node.tagName !== stopAt) yield* elements(node, stopAt);
  }
}

function textOf(node: HtmlNode): string {
  if (node.type === "text") return node.value;
  if (node.type !== "element" || inert.has(node.tagName) || controls.has(node.tagName)) return "";
  if (node.tagName === "img") return attr(node, "alt") ?? "";
  if (node.tagName === "br") return "\n";
  return node.children.map(textOf).join("");
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

function labelText(element: HtmlElement): string {
  const read = (node: HtmlNode): string => {
    if (node.type === "text") return node.value;
    if (
      node.type !== "element" ||
      inert.has(node.tagName) ||
      controls.has(node.tagName) ||
      node.tagName === "svg"
    )
      return "";
    if (node.tagName === "img") return attr(node, "alt") ?? "";
    if (node.tagName === "br") return "\n";
    const space = labelBlocks.has(node.tagName) || /^h[1-6]$/.test(node.tagName) ? " " : "";
    return space + node.children.map(read).join("");
  };
  return oneLine(element.children.map(read).join(""));
}

function tableControlLabels(root: HtmlRoot | HtmlElement): ReadonlyMap<HtmlElement, string> {
  const labels = new Map<HtmlElement, string>();
  for (const table of elements(root)) {
    if (table.tagName !== "table") continue;
    let headings: string[] = [];
    for (const row of elements(table, "table")) {
      if (row.tagName !== "tr") continue;
      const cells = row.children.filter(
        (node): node is HtmlElement =>
          node.type === "element" && (node.tagName === "td" || node.tagName === "th"),
      );
      if (
        cells.every((cell) => cell.tagName === "th") &&
        !elements(row).some((node) => controls.has(node.tagName))
      ) {
        headings = cells.map(labelText);
        continue;
      }
      for (const [column, cell] of cells.entries()) {
        const cellText = labelText(cell);
        const wrapped = new Map<HtmlElement, string>();
        for (const node of elements(cell)) {
          if (node.tagName !== "label") continue;
          const label = labelText(node);
          for (const control of elements(node)) {
            if (controls.has(control.tagName)) wrapped.set(control, label);
          }
        }
        for (const node of elements(cell)) {
          if (controls.has(node.tagName)) {
            const label = (wrapped.get(node) ?? cellText) || headings[column];
            if (label) labels.set(node, label);
          }
        }
      }
    }
  }
  return labels;
}

function readSelect(node: HtmlElement): Choice[] {
  const choices: Choice[] = [];
  for (const child of elements(node)) {
    if (child.tagName !== "option") continue;
    const label = oneLine(textOf(child));
    choices.push({
      value: attr(child, "value") ?? label,
      label,
      checked: child.properties.selected === true,
      disabled: child.properties.disabled === true,
    });
  }
  if (node.properties.multiple !== true && !choices.some((choice) => choice.checked)) {
    const first = choices.find((choice) => !choice.disabled);
    if (first !== undefined) first.checked = true;
  }
  return choices;
}

function sensitiveControl(node: HtmlElement, type: string): boolean {
  const autocomplete = node.properties.autoComplete;
  return (
    type === "password" ||
    (Array.isArray(autocomplete) &&
      autocomplete.some(
        (value) =>
          typeof value === "string" &&
          /^(?:current-password|new-password|one-time-code|cc-.+)$/i.test(value),
      ))
  );
}

function choiceQuestion(
  control: Extract<Control, { choices: Choice[] }>,
  hiddenValue: string | undefined,
) {
  const { kind, choices } = control;
  const enabled = new Map<string, Choice>();
  for (const choice of choices) {
    if (!choice.disabled && !enabled.has(choice.value)) enabled.set(choice.value, choice);
  }
  const multiSelect = control.multiple && choices.length > 1;
  // OMP removes a same-name hidden value from array answers as a hidden-input echo.
  const echoesHiddenValue =
    multiSelect &&
    hiddenValue !== undefined &&
    hiddenValue !== "" &&
    hiddenValue === hiddenValue.trim() &&
    !choices.some((choice) => choice.value === hiddenValue);
  const other =
    kind !== "select" &&
    choices.length > 1 &&
    !echoesHiddenValue &&
    !choices.some((choice) => /^other\b/i.test(choice.label));
  const initialOptionValues = Array.from(
    new Set(
      choices.filter((choice) => choice.checked && !choice.disabled).map(({ value }) => value),
    ),
  ).slice(0, multiSelect ? undefined : 1);
  const unlabelledOptionValues: string[] = [];
  const options = Array.from(enabled.values(), ({ value, label: rawLabel }) => {
    const text = rawLabel || oneLine(value);
    if (!text) unlabelledOptionValues.push(value);
    const label = text || "Empty value";
    return {
      label,
      value,
      description: initialOptionValues.includes(value) ? "Selected by default" : label,
    };
  });
  if (enabled.size === 0 && !other) return null;
  let skipOptionValue: string | undefined;
  if (!control.required && options.length > 0) {
    // Downgraded servers already omit blank optional answers from recovered messages.
    skipOptionValue = "";
    const values = new Set(choices.map(({ value }) => value));
    while (values.has(skipOptionValue)) skipOptionValue += " ";
    options.push({
      label: "Leave blank",
      value: skipOptionValue,
      description: "Leave blank",
    });
  }
  const disabledOptionValues = other
    ? choices
        .filter(({ disabled, value }) => disabled && !enabled.has(value))
        .map(({ value }) => value)
    : [];
  return {
    details: "",
    hints: "",
    options,
    multiSelect,
    allowCustomAnswer: other,
    formField: {
      kind: "choice" as const,
      ...(initialOptionValues.length > 0 ? { initialOptionValues } : {}),
      ...(unlabelledOptionValues.length > 0 ? { unlabelledOptionValues } : {}),
      ...(skipOptionValue === undefined ? {} : { skipOptionValue }),
      ...(disabledOptionValues.length > 0 ? { disabledOptionValues } : {}),
    },
  };
}

function textQuestion(control: Extract<Control, { kind: "text" }>) {
  const { inputType, min, max, minLength, maxLength, pattern } = control.field;
  const hints = [
    inputType === "number"
      ? "Number"
      : inputType === "email"
        ? "Email address"
        : inputType === "url"
          ? "Full URL"
          : "",
    min === undefined ? "" : `Minimum ${min}`,
    max === undefined ? "" : `Maximum ${max}`,
    minLength === undefined ? "" : `Minimum length ${minLength}`,
    maxLength === undefined ? "" : `Maximum length ${maxLength}`,
    pattern ? `Format ${pattern}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    hints,
    details: control.placeholder,
    options: [],
    initialAnswer: control.value,
    formField: control.field,
  };
}

export function readOmpForm(html: string): OmpForm | null {
  try {
    return projectForm(parseHtmlFragment(html));
  } catch {
    return null;
  }
}

function projectForm(document: HtmlRoot): OmpForm | null {
  const root = elements(document).find((element) => element.tagName === "form") ?? document;
  const controlIds = new Set(
    elements(root)
      .filter((node) => controls.has(node.tagName))
      .map((node) => attr(node, "id")),
  );
  const detachedLabels = new Map<string, HtmlElement>();
  for (const node of elements(root)) {
    const target = node.tagName === "label" ? labelTarget(node) : undefined;
    if (target && controlIds.has(target) && !detachedLabels.has(target)) {
      detachedLabels.set(target, node);
    }
  }
  const labelsFromTables = tableControlLabels(root);
  const hiddenValues = new Map<string, string>();
  const fields = new Map<string, Control>();
  let title = "";
  let context = "";
  const collect = (
    parent: HtmlRoot | HtmlElement,
    section = "",
    wrappingLabel = "",
    inTable = false,
  ) => {
    for (const node of parent.children) {
      if (node.type === "text") {
        if (!wrappingLabel) context += node.value.replace(/\s+/g, " ");
        continue;
      }
      if (node.type !== "element" || inert.has(node.tagName)) continue;
      const tag = node.tagName;
      if (controls.has(tag)) {
        const name = attr(node, "name");
        if (!name) continue;
        const type = tag === "input" ? (attr(node, "type") ?? "text").toLowerCase() : "text";
        if (tag === "input" && ignoredInputs.has(type)) {
          if (type === "hidden") hiddenValues.set(name, attr(node, "value") ?? "");
          continue;
        }
        const detachedLabel = detachedLabels.get(attr(node, "id") ?? "");
        const label =
          labelsFromTables.get(node) ||
          wrappingLabel ||
          (detachedLabel
            ? labelText(detachedLabel)
            : oneLine(attr(node, "ariaLabel") ?? attr(node, "title") ?? ""));
        const required = node.properties.required === true;
        const fieldText = { name, label, section, context: context.trim(), required };
        const previous = fields.get(name);
        if (tag === "input" && (type === "radio" || type === "checkbox")) {
          const choice = {
            value: attr(node, "value") ?? "on",
            label: label || oneLine(attr(node, "value") ?? name),
            checked: node.properties.checked === true,
            disabled: node.properties.disabled === true,
          };
          if (previous?.kind === type) {
            previous.choices.push(choice);
            previous.required ||= required;
            continue;
          }
          if (previous !== undefined) throw new Error("Independent controls share a form name");
          fields.set(name, {
            ...fieldText,
            label: "",
            kind: type,
            multiple: type === "checkbox",
            choices: [choice],
          });
        } else if (previous !== undefined || type === "file" || sensitiveControl(node, type)) {
          throw new Error("Unsupported OMP form control");
        } else if (tag === "select") {
          fields.set(name, {
            ...fieldText,
            kind: "select",
            multiple: node.properties.multiple === true,
            choices: readSelect(node),
          });
        } else {
          const inputType =
            type === "number" || type === "range"
              ? "number"
              : type === "email" || type === "url"
                ? type
                : undefined;
          const min = numberAttr(node, "min");
          const max = numberAttr(node, "max");
          const minLength = numberAttr(node, "minLength");
          const maxLength = numberAttr(node, "maxLength");
          const pattern = tag === "input" ? attr(node, "pattern") : undefined;
          fields.set(name, {
            ...fieldText,
            kind: "text",
            value:
              tag === "textarea" ? node.children.map(textOf).join("") : (attr(node, "value") ?? ""),
            placeholder: attr(node, "placeholder") ?? "",
            field: {
              kind: "text",
              ...(inputType === undefined ? {} : { inputType }),
              ...(min === undefined ? {} : { min }),
              ...(max === undefined ? {} : { max }),
              ...(minLength === undefined ? {} : { minLength }),
              ...(maxLength === undefined ? {} : { maxLength }),
              ...(pattern === undefined ? {} : { pattern }),
            },
          });
        }
        context = "";
      } else if (tag === "label") {
        const target = labelTarget(node);
        // OMP's normal traversal consumes associated labels separately from their controls.
        if (!inTable && target && detachedLabels.get(target) === node) continue;
        collect(node, section, labelText(node), inTable);
      } else if (tag === "fieldset") {
        const legend = node.children.find(
          (child) => child.type === "element" && child.tagName === "legend",
        );
        collect(node, (legend && oneLine(textOf(legend))) || section, wrappingLabel, inTable);
      } else if (/^h[1-6]$/.test(tag)) {
        const heading = oneLine(textOf(node));
        title ||= heading;
        context += `\n${heading}\n`;
      } else if (tag === "img" || tag === "svg") {
        const svgTitle =
          tag === "svg"
            ? node.children.find((child) => child.type === "element" && child.tagName === "title")
            : undefined;
        context += `\n${attr(node, "alt") ?? attr(node, "ariaLabel") ?? (svgTitle ? textOf(svgTitle) : "")}\n`;
      } else if (tag === "pre") {
        context += `\n\n${textOf(node)}\n\n`;
      } else if (tag !== "legend") {
        const boundary = block.has(tag) ? "\n" : "";
        context += boundary;
        collect(node, section, wrappingLabel, inTable || tag === "table");
        context += boundary;
      }
    }
  };
  collect(root);
  const questions: OrchestrationV2UserInputQuestion[] = [];
  const namesById = new Map<string, string>();
  const lastField = Array.from(fields.values()).at(-1);
  for (const field of fields.values()) {
    const presentation =
      field.kind === "text"
        ? textQuestion(field)
        : choiceQuestion(field, hiddenValues.get(field.name));
    if (presentation === null) {
      if (field.required) return null;
      continue;
    }
    const { name, label, section, required } = field;
    let id = name;
    if (id.trim() !== id || Object.hasOwn(Object.prototype, id)) {
      id = `field-${questions.length + 1}`;
      while (fields.has(id) || namesById.has(id)) id += "-";
    }
    const question = label || section || field.context || oneLine(name);
    const { details: placeholder, hints, formField, ...input } = presentation;
    const details = [
      field.context,
      question,
      placeholder,
      field === lastField ? context.trim() : "",
    ]
      .filter((part, index, parts) => part && parts.indexOf(part) === index)
      .join("\n\n");
    questions.push({
      id,
      header: section || title || "Form",
      question: hints ? `${details || "Answer"}\n\n${hints}` : details || "Answer",
      required,
      ...input,
      formField: {
        ...formField,
        prompt: details || "Answer",
        ...(!section && !title ? { defaultHeader: true } : {}),
        ...(!details ? { defaultPrompt: true } : {}),
      },
    });
    namesById.set(id, name);
  }
  return questions.length === 0 ? null : { title: title || "Form", questions, namesById };
}
