import { ProjectSetupError, type ProjectScript } from "@t3tools/contracts";

export function suggestSetupCommand(
  packageManager: string | undefined,
  lockfiles: readonly string[],
) {
  const managers = new Set<string>(
    lockfiles.map((file) =>
      file === "package-lock.json" || file === "npm-shrinkwrap.json"
        ? "npm"
        : file === "pnpm-lock.yaml"
          ? "pnpm"
          : file === "yarn.lock"
            ? "yarn"
            : file === "bun.lock" || file === "bun.lockb"
              ? "bun"
              : "unknown",
    ),
  );
  const declared = packageManager?.split("@")[0];
  if (managers.size !== 1 || (declared && !managers.has(declared))) return null;
  const manager = [...managers][0];
  if (manager === "npm") return "npm ci";
  if (manager === "pnpm") return "pnpm install --frozen-lockfile";
  if (manager === "bun") return "bun install --frozen-lockfile";
  if (manager === "yarn" && packageManager?.startsWith("yarn@1."))
    return "yarn install --frozen-lockfile";
  if (manager === "yarn" && /^yarn@[2-9]\d*\./.test(packageManager ?? ""))
    return "yarn install --immutable";
  return null;
}

export function appendSetupConfig(
  before: string | null,
  script: Omit<ProjectScript, "id">,
  worktreesDirectory?: string,
): string {
  if (worktreesDirectory !== undefined) {
    const original = before === null ? {} : JSON.parse(before);
    if (
      original.worktreesDirectory !== undefined &&
      original.worktreesDirectory !== worktreesDirectory
    )
      throw new ProjectSetupError({
        reason: "conflict",
        message: "t3.json already sets worktreesDirectory. Edit it manually to change it.",
      });
    const after = appendSetupConfig(before, script);
    if (original.worktreesDirectory !== undefined) return after;
    const end = after.lastIndexOf("}");
    return (
      after.slice(0, end) +
      ',\n  "worktreesDirectory": ' +
      JSON.stringify(worktreesDirectory) +
      "\n" +
      after.slice(end)
    );
  }
  if (before === null) return JSON.stringify({ scripts: [script] }, null, 2) + "\n";
  let parsed: unknown;
  try {
    parsed = JSON.parse(before);
  } catch {
    throw new ProjectSetupError({
      reason: "invalid",
      message:
        "t3.json uses comments or invalid JSON. Edit it manually to preserve its formatting, then inspect again.",
    });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    throw new ProjectSetupError({ reason: "invalid", message: "t3.json must contain an object." });
  if ("scripts" in parsed) {
    if (!Array.isArray(parsed.scripts))
      throw new ProjectSetupError({
        reason: "invalid",
        message: "t3.json scripts must be an array.",
      });
    if (
      parsed.scripts.some(
        (s: unknown) =>
          s !== null &&
          typeof s === "object" &&
          "runOnWorktreeCreate" in s &&
          s.runOnWorktreeCreate === true,
      )
    )
      throw new ProjectSetupError({
        reason: "conflict",
        message:
          "t3.json already defines setup. Integrate the proposed command into that setup manually; existing setup is never replaced automatically.",
      });
    // JSON strings are masked so nested braces and property-like text cannot select another field.
    const masked = before.replace(/"(?:[^"\\]|\\.)*"/g, (value) => " ".repeat(value.length));
    let depth = 0;
    for (let i = 0; i < before.length; i++) {
      if (masked[i] === "{") depth++;
      if (masked[i] === "}") depth--;
      if (depth !== 1 || before[i] !== '"' || masked[i] !== " ") continue;
      const match = /^"(?:[^"\\]|\\.)*"\s*:\s*\[/.exec(before.slice(i));
      if (!match || JSON.parse(match[0].slice(0, match[0].lastIndexOf(":"))) !== "scripts")
        continue;
      const start = i + match[0].length;
      let arrayDepth = 1;
      for (let j = start; j < masked.length; j++) {
        if (masked[j] === "[") arrayDepth++;
        if (masked[j] === "]") arrayDepth--;
        if (arrayDepth === 0)
          return (
            before.slice(0, j) +
            (parsed.scripts.length ? "," : "") +
            "\n    " +
            JSON.stringify(script) +
            "\n  " +
            before.slice(j)
          );
      }
    }
    throw new ProjectSetupError({
      reason: "invalid",
      message: "Cannot safely edit t3.json. Add the setup action manually.",
    });
  }
  const end = before.lastIndexOf("}");
  return (
    before.slice(0, end) +
    (Object.keys(parsed).length ? "," : "") +
    '\n  "scripts": [' +
    JSON.stringify(script) +
    "]\n" +
    before.slice(end)
  );
}
