import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, isIdentifier, unwrapExpression } from "../utils.ts";

const NODE_CHILD_PROCESS_MODULES = new Set(["node:child_process", "child_process"]);
const EFFECT_CHILD_PROCESS_MODULE = "effect/process/ChildProcess";
const EFFECT_PROCESS_MODULES = new Set(["effect/process", "effect/process/index"]);
const SHARED_SHELL_MODULE = "@t3tools/shared/shell";

const DIRECT_SPAWN_FUNCTIONS = new Set(["spawn", "spawnSync", "execFile", "execFileSync"]);
const SHELL_EXEC_FUNCTIONS = new Set(["exec", "execSync"]);
const SHELL_EXECUTABLES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
]);

const GIT_EXECUTABLE_PATTERN = /(?:^|[\\/])git(?:\.exe)?$/iu;
const GIT_SHELL_COMMAND_PATTERN =
  /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)*(?:["'])?(?:[^\s"'`]*[\\/])?git(?:\.exe)?(?:["'])?(?:\s|$)/iu;
const TEMPLATE_GIT_SUFFIX_PATTERN = /[\\/]git(?:\.exe)?$/iu;

const MESSAGE =
  "Route every Git process start through apps/server/src/vcs/GitProcess.ts (or a service/host method backed by GitProcess) with an explicit executionClass.";

const getStaticString = (node: unknown): Option.Option<string> =>
  Option.flatMap(unwrapExpression(node), (expression) => {
    if (expression.type === "Literal" && typeof expression.value === "string") {
      return Option.some(expression.value);
    }
    if (expression.type === "TemplateLiteral" && expression.expressions.length === 0) {
      return Option.fromNullishOr(expression.quasis[0]?.value.cooked);
    }
    return Option.none();
  });

const isShellExecutableString = (value: string): boolean => {
  const base = value.replace(/^.*[\\/]/u, "").toLowerCase();
  return SHELL_EXECUTABLES.has(base);
};

const getRequireModuleSpecifier = (node: unknown): Option.Option<string> =>
  Option.flatMap(unwrapExpression(node), (expression) => {
    if (expression.type !== "CallExpression") return Option.none();
    if (!isIdentifier(unwrapExpression(expression.callee), "require")) return Option.none();
    if (expression.arguments.length !== 1) return Option.none();
    return getStaticString(expression.arguments[0]);
  });

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow starting Git OS processes outside apps/server/src/vcs/GitProcess.ts so every Git invocation flows through the single owner.",
    },
  },
  createOnce(context) {
    const nodeCpNamespaces = new Set<string>();
    const nodeCpFunctions = new Map<string, string>();
    const effectCpNamespaces = new Set<string>();
    const effectMakeFunctions = new Set<string>();
    const shellNamespaces = new Set<string>();
    const resolveSpawnFunctions = new Set<string>();
    const gitExecutableBindings = new Set<string>();
    const gitShellBindings = new Set<string>();

    const reset = () => {
      nodeCpNamespaces.clear();
      nodeCpFunctions.clear();
      effectCpNamespaces.clear();
      effectMakeFunctions.clear();
      shellNamespaces.clear();
      resolveSpawnFunctions.clear();
      gitExecutableBindings.clear();
      gitShellBindings.clear();
    };

    const isGitExecutableExpr = (node: unknown): boolean => {
      const expr = unwrapExpression(node);
      if (Option.isNone(expr)) return false;

      if (expr.value.type === "Identifier") {
        return gitExecutableBindings.has(expr.value.name);
      }

      const staticValue = getStaticString(expr.value);
      if (Option.isSome(staticValue)) {
        return GIT_EXECUTABLE_PATTERN.test(staticValue.value);
      }

      if (expr.value.type === "TemplateLiteral") {
        const lastQuasi = expr.value.quasis[expr.value.quasis.length - 1]?.value.cooked ?? "";
        return TEMPLATE_GIT_SUFFIX_PATTERN.test(lastQuasi);
      }

      return false;
    };

    const isGitShellCommandExpr = (node: unknown): boolean => {
      const expr = unwrapExpression(node);
      if (Option.isNone(expr)) return false;

      if (expr.value.type === "Identifier") {
        return gitShellBindings.has(expr.value.name) || gitExecutableBindings.has(expr.value.name);
      }

      const staticValue = getStaticString(expr.value);
      if (Option.isSome(staticValue)) {
        return GIT_SHELL_COMMAND_PATTERN.test(staticValue.value);
      }

      if (expr.value.type === "TemplateLiteral") {
        const firstQuasi = expr.value.quasis[0]?.value.cooked ?? "";
        return GIT_SHELL_COMMAND_PATTERN.test(firstQuasi);
      }

      return false;
    };

    const isShellLauncherWithGitCommand = (commandNode: unknown, argsNode: unknown): boolean => {
      const commandString = getStaticString(commandNode);
      if (Option.isNone(commandString) || !isShellExecutableString(commandString.value)) {
        return false;
      }

      const argsExpr = unwrapExpression(argsNode);
      if (Option.isNone(argsExpr) || argsExpr.value.type !== "ArrayExpression") return false;

      const elements = argsExpr.value.elements;
      for (let index = 0; index < elements.length - 1; index += 1) {
        const flag = getStaticString(elements[index]);
        if (Option.isNone(flag)) continue;
        const normalizedFlag = flag.value.toLowerCase();
        if (normalizedFlag === "-c" || normalizedFlag === "/c" || normalizedFlag === "-command") {
          if (isGitShellCommandExpr(elements[index + 1])) return true;
        }
      }

      return false;
    };

    const isEffectChildProcessMake = (callee: unknown): boolean => {
      const expr = unwrapExpression(callee);
      if (Option.isNone(expr)) return false;

      if (expr.value.type === "Identifier") {
        return effectMakeFunctions.has(expr.value.name);
      }

      if (expr.value.type !== "MemberExpression") return false;
      const property = getPropertyName(expr.value.property);
      if (Option.isNone(property) || property.value !== "make") return false;

      const object = unwrapExpression(expr.value.object);
      if (Option.isNone(object) || object.value.type !== "Identifier") return false;
      return effectCpNamespaces.has(object.value.name) || object.value.name === "ChildProcess";
    };

    const getNodeChildProcessFunction = (callee: unknown): Option.Option<string> => {
      const expr = unwrapExpression(callee);
      if (Option.isNone(expr)) return Option.none();

      if (expr.value.type === "Identifier") {
        const imported = nodeCpFunctions.get(expr.value.name);
        return imported === undefined ? Option.none() : Option.some(imported);
      }

      if (expr.value.type !== "MemberExpression") return Option.none();
      const object = unwrapExpression(expr.value.object);
      if (Option.isNone(object) || object.value.type !== "Identifier") return Option.none();
      if (!nodeCpNamespaces.has(object.value.name)) return Option.none();

      const property = getPropertyName(expr.value.property);
      if (Option.isNone(property)) return Option.none();
      if (DIRECT_SPAWN_FUNCTIONS.has(property.value) || SHELL_EXEC_FUNCTIONS.has(property.value)) {
        return property;
      }
      return Option.none();
    };

    const isResolveSpawnCommandCall = (callee: unknown): boolean => {
      const expr = unwrapExpression(callee);
      if (Option.isNone(expr)) return false;

      if (expr.value.type === "Identifier") {
        return resolveSpawnFunctions.has(expr.value.name);
      }

      if (expr.value.type !== "MemberExpression") return false;
      const property = getPropertyName(expr.value.property);
      if (Option.isNone(property) || property.value !== "resolveSpawnCommand") return false;

      const object = unwrapExpression(expr.value.object);
      if (Option.isNone(object) || object.value.type !== "Identifier") return false;
      return shellNamespaces.has(object.value.name);
    };

    const isRunnerObjectWithGitCommand = (node: ESTree.CallExpression): boolean => {
      const callee = unwrapExpression(node.callee);
      if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return false;
      const method = getPropertyName(callee.value.property);
      if (Option.isNone(method) || method.value !== "run") return false;

      const firstArg = unwrapExpression(node.arguments[0]);
      if (Option.isNone(firstArg) || firstArg.value.type !== "ObjectExpression") return false;

      for (const prop of firstArg.value.properties) {
        if (prop.type !== "Property") continue;
        const key = getPropertyName(prop.key);
        if (Option.isSome(key) && key.value === "command") {
          return isGitExecutableExpr(prop.value);
        }
      }

      return false;
    };

    const trackImportDeclaration = (node: ESTree.ImportDeclaration) => {
      if (node.importKind === "type") return;
      const source = getStaticString(node.source);
      if (Option.isNone(source)) return;

      for (const specifier of node.specifiers) {
        const localName = specifier.local.name;

        if (NODE_CHILD_PROCESS_MODULES.has(source.value)) {
          if (
            specifier.type === "ImportNamespaceSpecifier" ||
            specifier.type === "ImportDefaultSpecifier"
          ) {
            nodeCpNamespaces.add(localName);
          } else if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
            const imported = getPropertyName(specifier.imported);
            if (
              Option.isSome(imported) &&
              (DIRECT_SPAWN_FUNCTIONS.has(imported.value) ||
                SHELL_EXEC_FUNCTIONS.has(imported.value))
            ) {
              nodeCpFunctions.set(localName, imported.value);
            }
          }
          continue;
        }

        if (source.value === EFFECT_CHILD_PROCESS_MODULE) {
          if (
            specifier.type === "ImportNamespaceSpecifier" ||
            specifier.type === "ImportDefaultSpecifier"
          ) {
            effectCpNamespaces.add(localName);
          } else if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
            const imported = getPropertyName(specifier.imported);
            if (Option.isSome(imported) && imported.value === "make") {
              effectMakeFunctions.add(localName);
            }
          }
          continue;
        }

        if (EFFECT_PROCESS_MODULES.has(source.value)) {
          if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
            const imported = getPropertyName(specifier.imported);
            if (Option.isSome(imported) && imported.value === "ChildProcess") {
              effectCpNamespaces.add(localName);
            }
          }
          continue;
        }

        if (source.value === SHARED_SHELL_MODULE) {
          if (
            specifier.type === "ImportNamespaceSpecifier" ||
            specifier.type === "ImportDefaultSpecifier"
          ) {
            shellNamespaces.add(localName);
          } else if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
            const imported = getPropertyName(specifier.imported);
            if (Option.isSome(imported) && imported.value === "resolveSpawnCommand") {
              resolveSpawnFunctions.add(localName);
            }
          }
        }
      }
    };

    const trackVariableDeclarator = (node: ESTree.VariableDeclarator) => {
      if (node.init === null) return;

      const requiredModule = getRequireModuleSpecifier(node.init);
      if (Option.isSome(requiredModule) && NODE_CHILD_PROCESS_MODULES.has(requiredModule.value)) {
        if (node.id.type === "Identifier") {
          nodeCpNamespaces.add(node.id.name);
        } else if (node.id.type === "ObjectPattern") {
          for (const property of node.id.properties) {
            if (property.type !== "Property") continue;
            const imported = getPropertyName(property.key);
            if (
              Option.isNone(imported) ||
              (!DIRECT_SPAWN_FUNCTIONS.has(imported.value) &&
                !SHELL_EXEC_FUNCTIONS.has(imported.value))
            ) {
              continue;
            }
            if (property.value.type === "Identifier") {
              nodeCpFunctions.set(property.value.name, imported.value);
            }
          }
        }
        return;
      }

      if (node.parent.type === "VariableDeclaration" && node.parent.kind === "const") {
        if (node.id.type !== "Identifier") return;
        const staticValue = getStaticString(node.init);
        if (Option.isNone(staticValue)) return;
        if (GIT_EXECUTABLE_PATTERN.test(staticValue.value)) {
          gitExecutableBindings.add(node.id.name);
        } else if (GIT_SHELL_COMMAND_PATTERN.test(staticValue.value)) {
          gitShellBindings.add(node.id.name);
        }
      }
    };

    return {
      before: reset,
      ImportDeclaration: trackImportDeclaration,
      VariableDeclarator: trackVariableDeclarator,
      TaggedTemplateExpression(node) {
        if (isEffectChildProcessMake(node.tag) && isGitShellCommandExpr(node.quasi)) {
          context.report({ node, message: MESSAGE });
        }
      },
      CallExpression(node) {
        const firstArg = node.arguments[0];
        const secondArg = node.arguments[1];

        if (isEffectChildProcessMake(node.callee)) {
          if (
            isGitExecutableExpr(firstArg) ||
            isGitShellCommandExpr(firstArg) ||
            isShellLauncherWithGitCommand(firstArg, secondArg)
          ) {
            context.report({ node, message: MESSAGE });
          }
          return;
        }

        const nodeCpFn = getNodeChildProcessFunction(node.callee);
        if (Option.isSome(nodeCpFn)) {
          if (SHELL_EXEC_FUNCTIONS.has(nodeCpFn.value)) {
            if (isGitShellCommandExpr(firstArg)) {
              context.report({ node, message: MESSAGE });
            }
          } else if (
            isGitExecutableExpr(firstArg) ||
            isGitShellCommandExpr(firstArg) ||
            isShellLauncherWithGitCommand(firstArg, secondArg)
          ) {
            context.report({ node, message: MESSAGE });
          }
          return;
        }

        if (isResolveSpawnCommandCall(node.callee)) {
          if (isGitExecutableExpr(firstArg)) {
            context.report({ node, message: MESSAGE });
          }
          return;
        }

        if (isRunnerObjectWithGitCommand(node)) {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
});
