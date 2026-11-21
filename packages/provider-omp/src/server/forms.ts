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

const inert = new Set(["button", "head", "iframe", "noscript", "script", "style", "template"]);
const block = new Set(["p", "div", "li", "td", "th", "tr", "section", "article", "br", "hr"]);
const ignoredInputs = new Set(["button", "hidden", "image", "reset", "submit"]);
const controls = new Set(["input", "select", "textarea"]);

function attr(node: HtmlElement, key: string): string | undefined {
  const value = node.properties[key];
  return typeof value === "string" ? value : undefined;
}

function numberAttr(node: HtmlElement, key: string): number | undefined {
  const value = node.properties[key];
  if (typeof value !== "number" && (typeof value !== "string" || value.trim() === "")) {
    return undefined;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function* elements(root: HtmlRoot | HtmlElement): IteratorObject<HtmlElement, void, unknown> {
  for (const node of root.children) {
    if (node.type !== "element" || inert.has(node.tagName)) continue;
    yield node;
    yield* elements(node);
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
const plainMarkdown = (text: string) => text.replace(/[!-/:-@[-`{-~]/g, "\\$&");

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

function choiceQuestion(control: Extract<Control, { choices: Choice[] }>) {
  const { kind, choices } = control;
  const enabled = new Map<string, Choice>();
  for (const choice of choices) {
    if (!choice.disabled && !enabled.has(choice.value)) enabled.set(choice.value, choice);
  }
  const other =
    kind !== "select" &&
    choices.length > 1 &&
    !choices.some((choice) => /^other\b/i.test(choice.label));
  const multiSelect = control.multiple && choices.length > 1;
  const initialOptionValues = Array.from(
    new Set(
      choices.filter((choice) => choice.checked && !choice.disabled).map(({ value }) => value),
    ),
  ).slice(0, multiSelect ? undefined : 1);
  const options = Array.from(enabled.values(), ({ value, label: rawLabel }) => {
    const label = rawLabel || oneLine(value) || "Empty value";
    return {
      label,
      value,
      description: initialOptionValues.includes(value) ? "Selected by default" : label,
    };
  });
  if (enabled.size === 0 && !other) return null;
  let skipOptionValue: string | undefined;
  if (!control.required && options.length > 0) {
    // Older clients need an explicit way to leave a choice blank.
    skipOptionValue = "t3:omp:skip";
    const values = new Set(choices.map(({ value }) => value));
    while (values.has(skipOptionValue)) skipOptionValue += ":";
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
    options,
    multiSelect,
    allowCustomAnswer: other,
    formField: {
      kind: "choice" as const,
      ...(initialOptionValues.length > 0 ? { initialOptionValues } : {}),
      ...(skipOptionValue === undefined ? {} : { skipOptionValue }),
      ...(disabledOptionValues.length > 0 ? { disabledOptionValues } : {}),
    },
  };
}

function textQuestion(control: Extract<Control, { kind: "text" }>) {
  const { inputType, min, max, minLength, maxLength, pattern } = control.field;
  const hints = [
    control.placeholder,
    inputType === "number"
      ? "Number"
      : inputType === "email"
        ? "Email address"
        : inputType === "url"
          ? "Full URL"
          : "",
    min === undefined ? "" : `Minimum ${min}`,
    max === undefined ? "" : `Maximum ${max}`,
    minLength === undefined ? "" : `At least ${minLength} characters`,
    maxLength === undefined ? "" : `At most ${maxLength} characters`,
    pattern ? `Format ${pattern}` : "",
  ].filter(Boolean);
  return {
    details: hints.join(" · "),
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
  const labels = new Map<string, string>();
  for (const node of elements(root)) {
    const target = node.tagName === "label" ? attr(node, "htmlFor") : undefined;
    if (target && !labels.has(target)) labels.set(target, oneLine(textOf(node)));
  }
  const fields = new Map<string, Control>();
  let title = "";
  let context = "";
  const collect = (parent: HtmlRoot | HtmlElement, section = "", wrappingLabel = "") => {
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
        if (tag === "input" && ignoredInputs.has(type)) continue;
        const label =
          wrappingLabel ||
          labels.get(attr(node, "id") ?? "") ||
          oneLine(attr(node, "ariaLabel") ?? attr(node, "title") ?? "");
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
        } else if (
          previous !== undefined ||
          node.properties.disabled === true ||
          node.properties.readOnly === true ||
          type === "file" ||
          sensitiveControl(node, type)
        ) {
          throw new Error("Unsupported OMP form control");
        } else if (tag === "select") {
          if (
            elements(node).some(
              (element) => element.tagName === "optgroup" && element.properties.disabled === true,
            )
          ) {
            throw new Error("Unsupported OMP form optgroup");
          }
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
        collect(node, section, oneLine(textOf(node)));
      } else if (tag === "fieldset") {
        if (node.properties.disabled === true) throw new Error("Unsupported OMP form fieldset");
        const legend = node.children.find(
          (child) => child.type === "element" && child.tagName === "legend",
        );
        collect(node, (legend && oneLine(textOf(legend))) || section, wrappingLabel);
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
        collect(node, section, wrappingLabel);
        context += boundary;
      }
    }
  };
  collect(root);
  const questions: OrchestrationV2UserInputQuestion[] = [];
  const namesById = new Map<string, string>();
  const lastField = Array.from(fields.values()).at(-1);
  for (const field of fields.values()) {
    const presentation = field.kind === "text" ? textQuestion(field) : choiceQuestion(field);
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
    const question = label || section || field.context || oneLine(name) || "Answer";
    const { details: hints, ...input } = presentation;
    const details = [field.context, question, hints, field === lastField ? context.trim() : ""]
      .filter((part, index, parts) => part && parts.indexOf(part) === index)
      .join("\n\n");
    questions.push({
      id,
      header: section || title || "Form",
      question: plainMarkdown(details),
      required,
      ...input,
    });
    namesById.set(id, name);
  }
  return questions.length === 0 ? null : { title: title || "Form", questions, namesById };
}
