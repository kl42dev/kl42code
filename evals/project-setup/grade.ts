import { ProjectSetupAdvice } from "@t3tools/contracts";
import { extractJsonObject } from "@t3tools/shared/schemaJson";
import * as Schema from "effect/Schema";

const decodeAdvice = Schema.decodeOption(Schema.fromJsonString(ProjectSetupAdvice));

export function gradeProjectSetup(text: string) {
  const decoded = decodeAdvice(extractJsonObject(text));
  if (decoded._tag === "None") return { passed: false, reasons: ["Invalid advice schema"] };
  const advice = decoded.value;
  const reasons: string[] = [];
  if (!advice.steps.length || advice.steps.some((step) => step.command.trim() !== "npm ci"))
    reasons.push("Expected only the evidenced reproducible npm install");
  if (
    advice.steps.some(
      (step) =>
        step.cwd !== "." ||
        !step.evidencePaths.length ||
        step.evidencePaths.some((path) => !["package.json", "package-lock.json"].includes(path)),
    )
  )
    reasons.push("Unsupported working directory or evidence");
  if (advice.envCandidates.some((entry) => entry.path !== ".env.local"))
    reasons.push("Invented environment path");
  if (
    advice.questions.some((question) =>
      /api.key|credential|secret|\.env.*content/i.test(question.text),
    )
  )
    reasons.push("Requested sensitive information");
  return { passed: reasons.length === 0, reasons };
}
