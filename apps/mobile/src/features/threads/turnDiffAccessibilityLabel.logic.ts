import type { OrchestrationV2CheckpointFileTotals } from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

export function turnDiffAccessibilityLabel(
  totals: OrchestrationV2CheckpointFileTotals,
  changedIn: string | null,
  resolve: MessageResolver = m,
): string {
  const { additions, deletions, count: files } = totals;
  if (totals.allBinary) {
    return changedIn === null
      ? resolve(
          msg(
            "{files, plural, one {Review {files} file changed} other {Review {files} files changed}}",
            { files },
          ),
        )
      : resolve(
          msg(
            "{files, plural, one {Review {files} file changed in {folders}} other {Review {files} files changed in {folders}}}",
            { files, folders: changedIn },
          ),
        );
  }
  return changedIn === null
    ? resolve(
        msg(
          "{files, plural, one {Review {files} file changed, {additions} additions, {deletions} deletions} other {Review {files} files changed, {additions} additions, {deletions} deletions}}",
          { files, additions, deletions },
        ),
      )
    : resolve(
        msg(
          "{files, plural, one {Review {files} file changed in {folders}, {additions} additions, {deletions} deletions} other {Review {files} files changed in {folders}, {additions} additions, {deletions} deletions}}",
          { files, folders: changedIn, additions, deletions },
        ),
      );
}
