import { GitCommandError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const isGitCommandError = Schema.is(GitCommandError);

/**
 * A Git failure's detail, or null for any other error. Toasts cut long text, and the `message`
 * opens with the operation and the full folder path.
 */
export function gitErrorDetail(error: unknown): string | null {
  if (!isGitCommandError(error)) return null;
  return error.reason === undefined ? error.detail : `${error.detail} (${error.reason})`;
}
