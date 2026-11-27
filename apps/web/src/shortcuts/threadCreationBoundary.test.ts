// @effect-diagnostics nodeBuiltinImport:off - checks thread creation entry points in both client source trees.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { expect, it } from "vite-plus/test";

const apps = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));

it("keeps new threads behind the view-aware entry point on each client", () => {
  const bypasses: string[] = [];
  for (const client of ["web", "mobile", "desktop"] as const) {
    const root = NodePath.join(apps, client, "src");
    for (const file of NodeFS.readdirSync(root, { recursive: true })
      .map((entry) => String(entry).replaceAll("\\", "/"))
      .sort()) {
      if (!/\.tsx?$/.test(file) || /\.(?:test|gen)\.tsx?$/.test(file)) continue;
      if (
        (client === "web" &&
          (file === "hooks/useHandleNewThread.ts" || file === "composerDraftStore.ts")) ||
        (client === "mobile" &&
          (file === "features/threads/startMobileThread.ts" ||
            file === "state/use-composer-drafts.ts"))
      ) {
        continue;
      }
      const source = NodeFS.readFileSync(NodePath.join(root, file), "utf8");
      const directCreation =
        client === "mobile"
          ? /\b(?:createNewTaskDraft|requestMobileChatDraft)\b|\bdraft:\s*(?:\{\s*(?:\}|(?:requestId|draftId|environmentId|projectId|incomingShareId|branch|worktreePath|focusComposer)\b)|(?:params|draftParams)\b)|"Thread",\s*\{[^}]*\bdraft\b/g
          : /\b(?:useNewThreadHandler|handleNewThread|createNewThreadHandler|startScratchThread|newDraftId|setLogicalProjectDraftThreadId|setProjectDraftThreadId)\b|to:\s*["']\/draft\/\$draftId["']/g;
      for (const match of source.matchAll(directCreation)) {
        if (
          client === "mobile" &&
          file === "features/home/useChatMode.ts" &&
          match[0] === "requestMobileChatDraft"
        )
          continue;
        if (match[0].includes("// Existing draft:")) continue;
        const beforeMatch = source.slice(0, match.index);
        const line = beforeMatch.split("\n").length;
        if (/(?:^|\n)[ \t]*\/\/ Existing draft:[^\n]*\n(?:[^\n]*\n){0,2}[^\n]*$/.test(beforeMatch))
          continue;
        if (
          client === "web" &&
          match[0] === "setLogicalProjectDraftThreadId" &&
          /^\s*(?:[=,)]|,)/.test(source.slice(match.index + match[0].length))
        )
          continue;
        bypasses.push(`${client}/${file}:${line} (${match[0].trim()})`);
      }
    }
  }
  expect(bypasses).toEqual([]);
});
