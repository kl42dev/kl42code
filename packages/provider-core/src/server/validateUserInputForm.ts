// @effect-diagnostics nodeBuiltinImport:off - the VM bounds untrusted form pattern validation.
import * as NodeVM from "node:vm";

import { normalizeUserInputFormAnswers } from "@t3tools/shared/userInputForm";

const matchPattern = new NodeVM.Script(`
  checks.findIndex(({ pattern, value }) => {
    let regex;
    try { regex = new RegExp("^(?:" + pattern + ")$", "v"); } catch {}
    return regex !== undefined && !regex.test(value);
  });
`);

export function validateUserInputForm(
  questions: Parameters<typeof normalizeUserInputFormAnswers>[0],
  answers: Parameters<typeof normalizeUserInputFormAnswers>[1],
) {
  return normalizeUserInputFormAnswers(questions, answers, (checks) => {
    try {
      return matchPattern.runInNewContext({ checks }, { timeout: 25 }) as number;
    } catch {
      return undefined;
    }
  });
}
