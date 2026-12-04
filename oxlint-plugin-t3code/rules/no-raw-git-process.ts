import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, isIdentifier, unwrapExpression } from "../utils.ts";

// Frozen slice 0 scope: tracks same-file spawn aliases, promisify, .bind(), immutable object
// bindings/properties, computed/interpolated strings, local helpers, and leading-git shell text.
// Out of scope: cross-file values, shell syntax beyond the leading-git pattern, external scripts.

const NODE_CHILD_PROCESS_MODULES = new Set(["node:child_process", "child_process"]);
const NODE_UTIL_MODULES = new Set(["node:util", "util"]);
const NODE_PATH_MODULES = new Set(["node:path", "path", "node:path/posix", "node:path/win32"]);
const EFFECT_CHILD_PROCESS_MODULE = "effect/process/ChildProcess";
const EFFECT_PROCESS_MODULES = new Set(["effect/process", "effect/process/index"]);
const SHARED_SHELL_MODULE = "@t3tools/shared/shell";

const DIRECT_SPAWN_FUNCTIONS = new Set(["spawn", "spawnSync", "execFile", "execFileSync"]);
const SHELL_EXEC_FUNCTIONS = new Set(["exec", "execSync"]);
const PATH_JOIN_FUNCTIONS = new Set(["join", "resolve"]);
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
  "Route every Git process start through GitProcess (packages/shared/src/GitProcess.ts, or a service/host method backed by GitProcess) with an explicit executionClass.";

type NodeCpKind = "direct" | "shell";

type FunctionNode = ESTree.Function | ESTree.ArrowFunctionExpression;

type ParamRef =
  | { readonly type: "positional"; readonly index: number }
  | { readonly type: "objectProperty"; readonly index: number; readonly property: string };

interface BoundCallable<K> {
  readonly kind: K;
  readonly boundArgs: ReadonlyArray<ESTree.Node>;
  readonly sourceBindCalls: ReadonlyArray<ESTree.CallExpression>;
}

interface HelperSink {
  readonly kind: "direct" | "shell" | "resolve";
  readonly param: ParamRef;
  readonly argsParam?: ParamRef;
}

type ScopeTable<T> = Map<ESTree.Node, Map<string, T>>;

const getParent = (node: ESTree.Node): ESTree.Node | null =>
  "parent" in node && node.parent !== undefined && node.parent !== null
    ? (node.parent as ESTree.Node)
    : null;

const isFunctionNode = (node: ESTree.Node): node is FunctionNode =>
  node.type === "FunctionDeclaration" ||
  node.type === "FunctionExpression" ||
  node.type === "ArrowFunctionExpression";

const isBlockScopeBoundary = (node: ESTree.Node): boolean =>
  node.type === "Program" ||
  node.type === "BlockStatement" ||
  node.type === "ForStatement" ||
  node.type === "ForInStatement" ||
  node.type === "ForOfStatement" ||
  node.type === "SwitchStatement" ||
  node.type === "CatchClause" ||
  isFunctionNode(node);

const getScopeForDeclaration = (node: ESTree.Node, kind: "block" | "function"): ESTree.Node => {
  let current = getParent(node);
  let last: ESTree.Node = node;
  while (current !== null) {
    last = current;
    if (kind === "block" && isBlockScopeBoundary(current)) {
      return current;
    }
    if (kind === "function" && (current.type === "Program" || isFunctionNode(current))) {
      return current;
    }
    current = getParent(current);
  }
  return last;
};

const getEnclosingFunctions = (node: ESTree.Node): ReadonlyArray<FunctionNode> => {
  const result: Array<FunctionNode> = [];
  let current = getParent(node);
  while (current !== null) {
    if (isFunctionNode(current)) result.push(current);
    current = getParent(current);
  }
  return result;
};

const getScopeMap = <T>(table: ScopeTable<T>, scope: ESTree.Node): Map<string, T> => {
  let map = table.get(scope);
  if (map === undefined) {
    map = new Map<string, T>();
    table.set(scope, map);
  }
  return map;
};

const setScoped = <T>(
  table: ScopeTable<T>,
  scope: ESTree.Node,
  name: string,
  value: T,
): boolean => {
  const map = getScopeMap(table, scope);
  if (map.get(name) === value) return false;
  map.set(name, value);
  return true;
};

const sameBoundCallable = <K>(
  left: BoundCallable<K> | undefined,
  right: BoundCallable<K>,
): boolean =>
  left !== undefined &&
  left.kind === right.kind &&
  left.boundArgs.length === right.boundArgs.length &&
  left.boundArgs.every((arg, index) => arg === right.boundArgs[index]) &&
  left.sourceBindCalls.length === right.sourceBindCalls.length &&
  left.sourceBindCalls.every((call, index) => call === right.sourceBindCalls[index]);

const setScopedCallable = <K>(
  table: ScopeTable<BoundCallable<K>>,
  scope: ESTree.Node,
  name: string,
  value: BoundCallable<K>,
): boolean => {
  const map = getScopeMap(table, scope);
  if (sameBoundCallable(map.get(name), value)) return false;
  map.set(name, value);
  return true;
};

const lookupScoped = <T>(
  table: ScopeTable<T>,
  fromNode: ESTree.Node,
  name: string,
): T | undefined => {
  let current: ESTree.Node | null = fromNode;
  while (current !== null) {
    const map = table.get(current);
    if (map !== undefined && map.has(name)) {
      return map.get(name);
    }
    current = getParent(current);
  }
  return undefined;
};

const getLiteralString = (node: unknown): Option.Option<string> =>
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
    return getLiteralString(expression.arguments[0]);
  });

const extractWrappedFunction = (node: unknown): FunctionNode | null => {
  const expr = unwrapExpression(node);
  if (Option.isNone(expr)) return null;
  if (expr.value.type === "ArrowFunctionExpression" || expr.value.type === "FunctionExpression") {
    return expr.value;
  }
  // Support Effect.fn("name")(function* (...) { ... }) and Effect.fnUntraced(function* (...) { ... }).
  if (expr.value.type === "CallExpression" && expr.value.arguments.length >= 1) {
    const firstArg = unwrapExpression(expr.value.arguments[0]);
    if (
      Option.isSome(firstArg) &&
      (firstArg.value.type === "FunctionExpression" ||
        firstArg.value.type === "ArrowFunctionExpression")
    ) {
      const callee = unwrapExpression(expr.value.callee);
      if (Option.isSome(callee)) {
        if (
          callee.value.type === "MemberExpression" &&
          Option.getOrUndefined(getPropertyName(callee.value.property)) === "fnUntraced"
        ) {
          return firstArg.value;
        }
        if (callee.value.type === "CallExpression") {
          const innerCallee = unwrapExpression(callee.value.callee);
          if (
            Option.isSome(innerCallee) &&
            innerCallee.value.type === "MemberExpression" &&
            Option.getOrUndefined(getPropertyName(innerCallee.value.property)) === "fn"
          ) {
            return firstArg.value;
          }
        }
      }
    }
  }
  return null;
};

const unwrapParamPattern = (param: ESTree.Node): ESTree.Node =>
  param.type === "AssignmentPattern" ? param.left : param;

const extractParamRefs = (
  fn: FunctionNode,
): {
  readonly directParams: Map<string, ParamRef>;
  readonly positionalParamNames: Map<string, number>;
} => {
  const directParams = new Map<string, ParamRef>();
  const positionalParamNames = new Map<string, number>();

  for (let index = 0; index < fn.params.length; index += 1) {
    const rawParam = fn.params[index];
    if (rawParam === undefined) continue;
    const param = unwrapParamPattern(rawParam);
    if (param.type === "Identifier") {
      directParams.set(param.name, { type: "positional", index });
      positionalParamNames.set(param.name, index);
    } else if (param.type === "ObjectPattern") {
      for (const property of param.properties) {
        if (property.type !== "Property") continue;
        const propName = getPropertyName(property.key);
        if (Option.isNone(propName)) continue;
        const target = unwrapParamPattern(property.value);
        if (target.type === "Identifier") {
          directParams.set(target.name, {
            type: "objectProperty",
            index,
            property: propName.value,
          });
        }
      }
    }
  }

  return { directParams, positionalParamNames };
};

const sinkKey = (sink: HelperSink): string => {
  const p =
    sink.param.type === "positional"
      ? `p:${sink.param.index}`
      : `o:${sink.param.index}:${sink.param.property}`;
  const a =
    sink.argsParam === undefined
      ? ""
      : sink.argsParam.type === "positional"
        ? `|p:${sink.argsParam.index}`
        : `|o:${sink.argsParam.index}:${sink.argsParam.property}`;
  return `${sink.kind}|${p}${a}`;
};

const getRootMemberIdentifier = (node: ESTree.Node): string | null => {
  let current: ESTree.Node = node;
  while (current.type === "MemberExpression") {
    const next = unwrapExpression(current.object);
    if (Option.isNone(next)) return null;
    current = next.value;
  }
  return current.type === "Identifier" ? current.name : null;
};

const extractBindCall = (
  node: ESTree.CallExpression,
): { readonly target: ESTree.Node; readonly boundArgs: ReadonlyArray<ESTree.Node> } | null => {
  const callee = unwrapExpression(node.callee);
  if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return null;
  const method = getPropertyName(callee.value.property);
  if (Option.isNone(method) || method.value !== "bind") return null;
  const boundArgs: Array<ESTree.Node> = [];
  for (let index = 1; index < node.arguments.length; index += 1) {
    const arg = node.arguments[index];
    if (arg === undefined || arg.type === "SpreadElement") return null;
    boundArgs.push(arg);
  }
  return { target: callee.value.object, boundArgs };
};

const plainCallable = <K>(kind: K): BoundCallable<K> => ({
  kind,
  boundArgs: [],
  sourceBindCalls: [],
});

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow starting Git OS processes outside packages/shared/src/GitProcess.ts. Frozen slice 0 scope: checks direct, aliased, util.promisify, and .bind()-bound node:child_process spawns, effect/process/ChildProcess.make (calls and tagged templates), @t3tools/shared/shell resolveSpawnCommand, runner .run({ command }) calls (inline or via immutable same-file object bindings and spreads), same-file constant/computed/interpolated executables and immutable object properties/destructurings, leading-git shell strings (exec/execSync and shell -c launchers), and same-file local helper functions (including bound helpers). Out of scope: values or functions crossing a file boundary, arbitrary shell syntax beyond the single leading-git pattern, external script files invoked by path, and child git calls inside third-party CLIs.",
    },
  },
  createOnce(context) {
    let programNode: ESTree.Program | null = null;
    const imports: Array<ESTree.ImportDeclaration> = [];
    const declarators: Array<ESTree.VariableDeclarator> = [];
    const functionDecls: Array<ESTree.Function> = [];
    const callExpressions: Array<ESTree.CallExpression> = [];
    const taggedTemplates: Array<ESTree.TaggedTemplateExpression> = [];
    const reassignedNames = new Set<string>();
    const mutatedObjectNames = new Set<string>();

    const reset = () => {
      programNode = null;
      imports.length = 0;
      declarators.length = 0;
      functionDecls.length = 0;
      callExpressions.length = 0;
      taggedTemplates.length = 0;
      reassignedNames.clear();
      mutatedObjectNames.clear();
    };

    const recordReassignedPattern = (node: ESTree.Node) => {
      if (node.type === "Identifier") {
        reassignedNames.add(node.name);
      } else if (node.type === "MemberExpression") {
        const rootName = getRootMemberIdentifier(node);
        if (rootName !== null) mutatedObjectNames.add(rootName);
      } else if (node.type === "ObjectPattern") {
        for (const prop of node.properties) {
          if (prop.type === "Property") {
            recordReassignedPattern(prop.value);
          } else if (prop.type === "RestElement") {
            recordReassignedPattern(prop.argument);
          }
        }
      } else if (node.type === "ArrayPattern") {
        for (const el of node.elements) {
          if (el !== null) recordReassignedPattern(el);
        }
      }
    };

    const analyzeProgram = () => {
      if (programNode === null) return;
      const rootScope = programNode;

      const nodeCpNamespaces: ScopeTable<true> = new Map();
      const nodeCpFunctions: ScopeTable<BoundCallable<NodeCpKind>> = new Map();
      const utilNamespaces: ScopeTable<true> = new Map();
      const promisifyFunctions: ScopeTable<true> = new Map();
      const pathNamespaces: ScopeTable<true> = new Map();
      const pathJoinFunctions: ScopeTable<true> = new Map();
      const effectCpNamespaces: ScopeTable<true> = new Map();
      const effectMakeFunctions: ScopeTable<BoundCallable<"effectMake">> = new Map();
      const shellNamespaces: ScopeTable<true> = new Map();
      const resolveSpawnFunctions: ScopeTable<BoundCallable<"resolve">> = new Map();

      const stringValues: ScopeTable<string> = new Map();
      const stringArrayValues: ScopeTable<ReadonlyArray<string>> = new Map();
      const gitExecutableBindings: ScopeTable<true> = new Map();
      const gitShellBindings: ScopeTable<true> = new Map();
      const objectBindings: ScopeTable<ESTree.ObjectExpression> = new Map();

      const helperFunctions: ScopeTable<FunctionNode> = new Map();
      const helperSinks = new Map<FunctionNode, Map<string, HelperSink>>();
      const helperBindings: ScopeTable<BoundCallable<FunctionNode>> = new Map();
      const functionParamAliases = new Map<FunctionNode, Map<string, ParamRef>>();

      const isImmutableDeclarator = (decl: ESTree.VariableDeclarator): boolean => {
        if (decl.parent.type !== "VariableDeclaration") return false;
        if (decl.parent.kind === "const") return true;
        return decl.id.type === "Identifier" && !reassignedNames.has(decl.id.name);
      };

      const declScope = (decl: ESTree.VariableDeclarator): ESTree.Node =>
        getScopeForDeclaration(
          decl,
          decl.parent.type === "VariableDeclaration" && decl.parent.kind === "var"
            ? "function"
            : "block",
        );

      // 1. Seed bindings from ES imports.
      for (const node of imports) {
        if (node.importKind === "type") continue;
        const source = getLiteralString(node.source);
        if (Option.isNone(source)) continue;

        for (const specifier of node.specifiers) {
          const localName = specifier.local.name;

          if (NODE_CHILD_PROCESS_MODULES.has(source.value)) {
            if (
              specifier.type === "ImportNamespaceSpecifier" ||
              specifier.type === "ImportDefaultSpecifier"
            ) {
              setScoped(nodeCpNamespaces, rootScope, localName, true);
            } else if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
              const imported = getPropertyName(specifier.imported);
              if (Option.isSome(imported)) {
                if (DIRECT_SPAWN_FUNCTIONS.has(imported.value)) {
                  setScopedCallable(nodeCpFunctions, rootScope, localName, plainCallable("direct"));
                } else if (SHELL_EXEC_FUNCTIONS.has(imported.value)) {
                  setScopedCallable(nodeCpFunctions, rootScope, localName, plainCallable("shell"));
                }
              }
            }
            continue;
          }

          if (NODE_UTIL_MODULES.has(source.value)) {
            if (
              specifier.type === "ImportNamespaceSpecifier" ||
              specifier.type === "ImportDefaultSpecifier"
            ) {
              setScoped(utilNamespaces, rootScope, localName, true);
            } else if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
              const imported = getPropertyName(specifier.imported);
              if (Option.isSome(imported) && imported.value === "promisify") {
                setScoped(promisifyFunctions, rootScope, localName, true);
              }
            }
            continue;
          }

          if (NODE_PATH_MODULES.has(source.value)) {
            if (
              specifier.type === "ImportNamespaceSpecifier" ||
              specifier.type === "ImportDefaultSpecifier"
            ) {
              setScoped(pathNamespaces, rootScope, localName, true);
            } else if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
              const imported = getPropertyName(specifier.imported);
              if (Option.isSome(imported) && PATH_JOIN_FUNCTIONS.has(imported.value)) {
                setScoped(pathJoinFunctions, rootScope, localName, true);
              }
            }
            continue;
          }

          if (source.value === EFFECT_CHILD_PROCESS_MODULE) {
            if (
              specifier.type === "ImportNamespaceSpecifier" ||
              specifier.type === "ImportDefaultSpecifier"
            ) {
              setScoped(effectCpNamespaces, rootScope, localName, true);
            } else if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
              const imported = getPropertyName(specifier.imported);
              if (Option.isSome(imported) && imported.value === "make") {
                setScopedCallable(
                  effectMakeFunctions,
                  rootScope,
                  localName,
                  plainCallable("effectMake"),
                );
              }
            }
            continue;
          }

          if (EFFECT_PROCESS_MODULES.has(source.value)) {
            if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
              const imported = getPropertyName(specifier.imported);
              if (Option.isSome(imported) && imported.value === "ChildProcess") {
                setScoped(effectCpNamespaces, rootScope, localName, true);
              }
            }
            continue;
          }

          if (source.value === SHARED_SHELL_MODULE) {
            if (
              specifier.type === "ImportNamespaceSpecifier" ||
              specifier.type === "ImportDefaultSpecifier"
            ) {
              setScoped(shellNamespaces, rootScope, localName, true);
            } else if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
              const imported = getPropertyName(specifier.imported);
              if (Option.isSome(imported) && imported.value === "resolveSpawnCommand") {
                setScopedCallable(
                  resolveSpawnFunctions,
                  rootScope,
                  localName,
                  plainCallable("resolve"),
                );
              }
            }
          }
        }
      }

      // 2. Register named function declarations and variable-bound function expressions.
      for (const fnDecl of functionDecls) {
        if (fnDecl.id !== null) {
          const scope = getScopeForDeclaration(fnDecl, "block");
          setScoped(helperFunctions, scope, fnDecl.id.name, fnDecl);
          setScopedCallable(helperBindings, scope, fnDecl.id.name, plainCallable(fnDecl));
        }
      }

      for (const decl of declarators) {
        if (decl.init === null || decl.id.type !== "Identifier") continue;
        const fn = extractWrappedFunction(decl.init);
        if (fn !== null) {
          const scope = declScope(decl);
          setScoped(helperFunctions, scope, decl.id.name, fn);
          setScopedCallable(helperBindings, scope, decl.id.name, plainCallable(fn));
        }
      }

      // Seed CommonJS require(...) bindings.
      for (const decl of declarators) {
        if (decl.init === null) continue;
        const required = getRequireModuleSpecifier(decl.init);
        if (Option.isNone(required)) continue;
        const scope = declScope(decl);

        const bindObjectPattern = (
          pattern: ESTree.ObjectPattern,
          onProp: (imported: string, local: string) => void,
        ) => {
          for (const property of pattern.properties) {
            if (property.type !== "Property") continue;
            const imported = getPropertyName(property.key);
            if (Option.isNone(imported)) continue;
            if (property.value.type === "Identifier") {
              onProp(imported.value, property.value.name);
            }
          }
        };

        if (NODE_CHILD_PROCESS_MODULES.has(required.value)) {
          if (decl.id.type === "Identifier") {
            setScoped(nodeCpNamespaces, scope, decl.id.name, true);
          } else if (decl.id.type === "ObjectPattern") {
            bindObjectPattern(decl.id, (imported, local) => {
              if (DIRECT_SPAWN_FUNCTIONS.has(imported)) {
                setScopedCallable(nodeCpFunctions, scope, local, plainCallable("direct"));
              } else if (SHELL_EXEC_FUNCTIONS.has(imported)) {
                setScopedCallable(nodeCpFunctions, scope, local, plainCallable("shell"));
              }
            });
          }
        } else if (NODE_UTIL_MODULES.has(required.value)) {
          if (decl.id.type === "Identifier") {
            setScoped(utilNamespaces, scope, decl.id.name, true);
          } else if (decl.id.type === "ObjectPattern") {
            bindObjectPattern(decl.id, (imported, local) => {
              if (imported === "promisify") {
                setScoped(promisifyFunctions, scope, local, true);
              }
            });
          }
        } else if (NODE_PATH_MODULES.has(required.value)) {
          if (decl.id.type === "Identifier") {
            setScoped(pathNamespaces, scope, decl.id.name, true);
          } else if (decl.id.type === "ObjectPattern") {
            bindObjectPattern(decl.id, (imported, local) => {
              if (PATH_JOIN_FUNCTIONS.has(imported)) {
                setScoped(pathJoinFunctions, scope, local, true);
              }
            });
          }
        }
      }

      const resolveObjectExpression = (
        node: unknown,
        depth = 0,
      ): Option.Option<ESTree.ObjectExpression> => {
        if (depth > 8) return Option.none();
        const expr = unwrapExpression(node);
        if (Option.isNone(expr)) return Option.none();
        if (expr.value.type === "ObjectExpression") return Option.some(expr.value);
        if (expr.value.type === "Identifier") {
          const found = lookupScoped(objectBindings, expr.value, expr.value.name);
          return found === undefined ? Option.none() : Option.some(found);
        }
        if (expr.value.type === "MemberExpression") {
          const propertyValue = resolveObjectPropertyNode(expr.value, depth + 1);
          if (Option.isSome(propertyValue)) {
            return resolveObjectExpression(propertyValue.value, depth + 1);
          }
        }
        return Option.none();
      };

      const getObjectPropertyFromObject = (
        obj: ESTree.ObjectExpression,
        propName: string,
        depth = 0,
      ): Option.Option<ESTree.Node> => {
        if (depth > 8) return Option.none();
        for (let index = obj.properties.length - 1; index >= 0; index -= 1) {
          const prop = obj.properties[index];
          if (prop === undefined) continue;
          if (prop.type === "Property") {
            const key = getPropertyName(prop.key);
            if (Option.isSome(key) && key.value === propName) {
              return Option.some(prop.value);
            }
          } else if (prop.type === "SpreadElement") {
            const spreadObj = resolveObjectExpression(prop.argument, depth + 1);
            if (Option.isSome(spreadObj)) {
              const fromSpread = getObjectPropertyFromObject(spreadObj.value, propName, depth + 1);
              if (Option.isSome(fromSpread)) return fromSpread;
            }
          }
        }
        return Option.none();
      };

      const resolveObjectPropertyNode = (
        member: ESTree.MemberExpression,
        depth = 0,
      ): Option.Option<ESTree.Node> => {
        if (depth > 8) return Option.none();
        const propName = member.computed
          ? evaluateStaticString(member.property, depth + 1)
          : getPropertyName(member.property);
        if (Option.isNone(propName)) return Option.none();
        const obj = resolveObjectExpression(member.object, depth + 1);
        if (Option.isNone(obj)) return Option.none();
        return getObjectPropertyFromObject(obj.value, propName.value, depth + 1);
      };

      const isPromisifyCallee = (callee: unknown, depth = 0): boolean => {
        if (depth > 8) return false;
        const expr = unwrapExpression(callee);
        if (Option.isNone(expr)) return false;
        if (expr.value.type === "Identifier") {
          return lookupScoped(promisifyFunctions, expr.value, expr.value.name) === true;
        }
        if (expr.value.type === "MemberExpression") {
          const property = getPropertyName(expr.value.property);
          if (Option.isSome(property) && property.value === "promisify") {
            const object = unwrapExpression(expr.value.object);
            if (
              Option.isSome(object) &&
              object.value.type === "Identifier" &&
              lookupScoped(utilNamespaces, object.value, object.value.name) === true
            ) {
              return true;
            }
          }
          const propVal = resolveObjectPropertyNode(expr.value, depth + 1);
          if (Option.isSome(propVal)) {
            return isPromisifyCallee(propVal.value, depth + 1);
          }
        }
        return false;
      };

      const isPathJoinCallee = (callee: unknown, depth = 0): boolean => {
        if (depth > 8) return false;
        const expr = unwrapExpression(callee);
        if (Option.isNone(expr)) return false;
        if (expr.value.type === "Identifier") {
          return lookupScoped(pathJoinFunctions, expr.value, expr.value.name) === true;
        }
        if (expr.value.type === "MemberExpression") {
          const property = getPropertyName(expr.value.property);
          if (Option.isSome(property) && PATH_JOIN_FUNCTIONS.has(property.value)) {
            const object = unwrapExpression(expr.value.object);
            if (
              Option.isSome(object) &&
              object.value.type === "Identifier" &&
              lookupScoped(pathNamespaces, object.value, object.value.name) === true
            ) {
              return true;
            }
          }
          const propVal = resolveObjectPropertyNode(expr.value, depth + 1);
          if (Option.isSome(propVal)) {
            return isPathJoinCallee(propVal.value, depth + 1);
          }
        }
        return false;
      };

      const resolveNodeCpCallable = (
        callee: unknown,
        depth = 0,
      ): Option.Option<BoundCallable<NodeCpKind>> => {
        if (depth > 8) return Option.none();
        const expr = unwrapExpression(callee);
        if (Option.isNone(expr)) return Option.none();

        if (expr.value.type === "Identifier") {
          const found = lookupScoped(nodeCpFunctions, expr.value, expr.value.name);
          return found === undefined ? Option.none() : Option.some(found);
        }

        if (expr.value.type === "MemberExpression") {
          const object = unwrapExpression(expr.value.object);
          if (
            Option.isSome(object) &&
            object.value.type === "Identifier" &&
            lookupScoped(nodeCpNamespaces, object.value, object.value.name) === true
          ) {
            const property = getPropertyName(expr.value.property);
            if (Option.isSome(property)) {
              if (DIRECT_SPAWN_FUNCTIONS.has(property.value)) {
                return Option.some(plainCallable("direct"));
              }
              if (SHELL_EXEC_FUNCTIONS.has(property.value)) {
                return Option.some(plainCallable("shell"));
              }
            }
          }
          const propVal = resolveObjectPropertyNode(expr.value, depth + 1);
          if (Option.isSome(propVal)) {
            return resolveNodeCpCallable(propVal.value, depth + 1);
          }
          return Option.none();
        }

        if (expr.value.type === "CallExpression") {
          if (expr.value.arguments.length >= 1 && isPromisifyCallee(expr.value.callee, depth + 1)) {
            return resolveNodeCpCallable(expr.value.arguments[0], depth + 1);
          }
          const bind = extractBindCall(expr.value);
          if (bind !== null) {
            const target = resolveNodeCpCallable(bind.target, depth + 1);
            if (Option.isSome(target)) {
              return Option.some({
                kind: target.value.kind,
                boundArgs: [...target.value.boundArgs, ...bind.boundArgs],
                sourceBindCalls: [...target.value.sourceBindCalls, expr.value],
              });
            }
          }
        }

        return Option.none();
      };

      const resolveEffectChildProcessMake = (
        callee: unknown,
        depth = 0,
      ): Option.Option<BoundCallable<"effectMake">> => {
        if (depth > 8) return Option.none();
        const expr = unwrapExpression(callee);
        if (Option.isNone(expr)) return Option.none();

        if (expr.value.type === "Identifier") {
          const found = lookupScoped(effectMakeFunctions, expr.value, expr.value.name);
          return found === undefined ? Option.none() : Option.some(found);
        }

        if (expr.value.type === "MemberExpression") {
          const property = getPropertyName(expr.value.property);
          if (Option.isSome(property) && property.value === "make") {
            const object = unwrapExpression(expr.value.object);
            if (
              Option.isSome(object) &&
              object.value.type === "Identifier" &&
              (lookupScoped(effectCpNamespaces, object.value, object.value.name) === true ||
                object.value.name === "ChildProcess")
            ) {
              return Option.some(plainCallable("effectMake"));
            }
          }
          const propVal = resolveObjectPropertyNode(expr.value, depth + 1);
          if (Option.isSome(propVal)) {
            return resolveEffectChildProcessMake(propVal.value, depth + 1);
          }
          return Option.none();
        }

        if (expr.value.type === "CallExpression") {
          const bind = extractBindCall(expr.value);
          if (bind !== null) {
            const target = resolveEffectChildProcessMake(bind.target, depth + 1);
            if (Option.isSome(target)) {
              return Option.some({
                kind: "effectMake",
                boundArgs: [...target.value.boundArgs, ...bind.boundArgs],
                sourceBindCalls: [...target.value.sourceBindCalls, expr.value],
              });
            }
          }
        }

        return Option.none();
      };

      const resolveShellResolveSpawn = (
        callee: unknown,
        depth = 0,
      ): Option.Option<BoundCallable<"resolve">> => {
        if (depth > 8) return Option.none();
        const expr = unwrapExpression(callee);
        if (Option.isNone(expr)) return Option.none();

        if (expr.value.type === "Identifier") {
          const found = lookupScoped(resolveSpawnFunctions, expr.value, expr.value.name);
          return found === undefined ? Option.none() : Option.some(found);
        }

        if (expr.value.type === "MemberExpression") {
          const property = getPropertyName(expr.value.property);
          if (Option.isSome(property) && property.value === "resolveSpawnCommand") {
            const object = unwrapExpression(expr.value.object);
            if (
              Option.isSome(object) &&
              object.value.type === "Identifier" &&
              lookupScoped(shellNamespaces, object.value, object.value.name) === true
            ) {
              return Option.some(plainCallable("resolve"));
            }
          }
          const propVal = resolveObjectPropertyNode(expr.value, depth + 1);
          if (Option.isSome(propVal)) {
            return resolveShellResolveSpawn(propVal.value, depth + 1);
          }
          return Option.none();
        }

        if (expr.value.type === "CallExpression") {
          const bind = extractBindCall(expr.value);
          if (bind !== null) {
            const target = resolveShellResolveSpawn(bind.target, depth + 1);
            if (Option.isSome(target)) {
              return Option.some({
                kind: "resolve",
                boundArgs: [...target.value.boundArgs, ...bind.boundArgs],
                sourceBindCalls: [...target.value.sourceBindCalls, expr.value],
              });
            }
          }
        }

        return Option.none();
      };

      const resolveHelperCallable = (
        callee: unknown,
        depth = 0,
      ): Option.Option<BoundCallable<FunctionNode>> => {
        if (depth > 8) return Option.none();
        const expr = unwrapExpression(callee);
        if (Option.isNone(expr)) return Option.none();

        if (expr.value.type === "Identifier") {
          const found = lookupScoped(helperBindings, expr.value, expr.value.name);
          return found === undefined ? Option.none() : Option.some(found);
        }

        if (expr.value.type === "MemberExpression") {
          const propVal = resolveObjectPropertyNode(expr.value, depth + 1);
          if (Option.isSome(propVal)) {
            return resolveHelperCallable(propVal.value, depth + 1);
          }
          return Option.none();
        }

        if (expr.value.type === "CallExpression") {
          const bind = extractBindCall(expr.value);
          if (bind !== null) {
            const target = resolveHelperCallable(bind.target, depth + 1);
            if (Option.isSome(target)) {
              return Option.some({
                kind: target.value.kind,
                boundArgs: [...target.value.boundArgs, ...bind.boundArgs],
                sourceBindCalls: [...target.value.sourceBindCalls, expr.value],
              });
            }
          }
        }

        return Option.none();
      };

      const evaluateStaticStringArray = (
        node: unknown,
        depth = 0,
      ): Option.Option<ReadonlyArray<string>> => {
        if (depth > 8) return Option.none();
        const expr = unwrapExpression(node);
        if (Option.isNone(expr)) return Option.none();

        if (expr.value.type === "Identifier") {
          const found = lookupScoped(stringArrayValues, expr.value, expr.value.name);
          return found === undefined ? Option.none() : Option.some(found);
        }

        if (expr.value.type === "MemberExpression") {
          const propVal = resolveObjectPropertyNode(expr.value, depth + 1);
          if (Option.isSome(propVal)) {
            return evaluateStaticStringArray(propVal.value, depth + 1);
          }
          return Option.none();
        }

        if (expr.value.type === "ArrayExpression") {
          const values: Array<string> = [];
          for (const element of expr.value.elements) {
            if (element === null || element.type === "SpreadElement") return Option.none();
            const part = evaluateStaticString(element, depth + 1);
            if (Option.isNone(part)) return Option.none();
            values.push(part.value);
          }
          return Option.some(values);
        }

        return Option.none();
      };

      const evaluateStaticString = (node: unknown, depth = 0): Option.Option<string> => {
        if (depth > 8) return Option.none();
        const expr = unwrapExpression(node);
        if (Option.isNone(expr)) return Option.none();

        if (expr.value.type === "Literal" && typeof expr.value.value === "string") {
          return Option.some(expr.value.value);
        }

        if (expr.value.type === "Identifier") {
          const found = lookupScoped(stringValues, expr.value, expr.value.name);
          return found === undefined ? Option.none() : Option.some(found);
        }

        if (expr.value.type === "MemberExpression") {
          const propVal = resolveObjectPropertyNode(expr.value, depth + 1);
          if (Option.isSome(propVal)) {
            return evaluateStaticString(propVal.value, depth + 1);
          }
          return Option.none();
        }

        if (expr.value.type === "TemplateLiteral") {
          let result = expr.value.quasis[0]?.value.cooked ?? "";
          for (let index = 0; index < expr.value.expressions.length; index += 1) {
            const evaluated = evaluateStaticString(expr.value.expressions[index], depth + 1);
            if (Option.isNone(evaluated)) return Option.none();
            result += evaluated.value;
            result += expr.value.quasis[index + 1]?.value.cooked ?? "";
          }
          return Option.some(result);
        }

        if (expr.value.type === "BinaryExpression" && expr.value.operator === "+") {
          const left = evaluateStaticString(expr.value.left, depth + 1);
          const right = evaluateStaticString(expr.value.right, depth + 1);
          if (Option.isSome(left) && Option.isSome(right)) {
            return Option.some(left.value + right.value);
          }
          return Option.none();
        }

        if (expr.value.type === "CallExpression") {
          if (isPathJoinCallee(expr.value.callee, depth + 1) && expr.value.arguments.length > 0) {
            const parts: Array<string> = [];
            for (const arg of expr.value.arguments) {
              if (arg.type === "SpreadElement") return Option.none();
              const evaluated = evaluateStaticString(arg, depth + 1);
              if (Option.isNone(evaluated)) return Option.none();
              parts.push(evaluated.value);
            }
            return Option.some(parts.join("/").replace(/\/+/gu, "/"));
          }

          const callee = unwrapExpression(expr.value.callee);
          if (Option.isSome(callee) && callee.value.type === "MemberExpression") {
            const method = getPropertyName(callee.value.property);
            if (Option.isSome(method)) {
              if (method.value === "join" && expr.value.arguments.length <= 1) {
                const elements = evaluateStaticStringArray(callee.value.object, depth + 1);
                if (Option.isSome(elements)) {
                  const separator =
                    expr.value.arguments.length === 0
                      ? Option.some(",")
                      : evaluateStaticString(expr.value.arguments[0], depth + 1);
                  if (Option.isSome(separator)) {
                    return Option.some(elements.value.join(separator.value));
                  }
                }
              }

              const receiver = evaluateStaticString(callee.value.object, depth + 1);
              if (Option.isSome(receiver)) {
                if (method.value === "trim" && expr.value.arguments.length === 0) {
                  return Option.some(receiver.value.trim());
                }
                if (method.value === "toLowerCase" && expr.value.arguments.length === 0) {
                  return Option.some(receiver.value.toLowerCase());
                }
                if (method.value === "toUpperCase" && expr.value.arguments.length === 0) {
                  return Option.some(receiver.value.toUpperCase());
                }
                if (method.value === "concat") {
                  let combined = receiver.value;
                  for (const arg of expr.value.arguments) {
                    if (arg.type === "SpreadElement") return Option.none();
                    const evaluated = evaluateStaticString(arg, depth + 1);
                    if (Option.isNone(evaluated)) return Option.none();
                    combined += evaluated.value;
                  }
                  return Option.some(combined);
                }
              }
            }
          }
        }

        return Option.none();
      };

      const isGitExecutableExpr = (node: unknown, depth = 0): boolean => {
        if (depth > 8) return false;
        const expr = unwrapExpression(node);
        if (Option.isNone(expr)) return false;

        const staticValue = evaluateStaticString(expr.value, depth);
        if (Option.isSome(staticValue)) {
          return GIT_EXECUTABLE_PATTERN.test(staticValue.value);
        }

        if (expr.value.type === "Identifier") {
          return lookupScoped(gitExecutableBindings, expr.value, expr.value.name) === true;
        }

        if (expr.value.type === "MemberExpression") {
          const propVal = resolveObjectPropertyNode(expr.value, depth + 1);
          if (Option.isSome(propVal)) {
            return isGitExecutableExpr(propVal.value, depth + 1);
          }
          return false;
        }

        if (expr.value.type === "TemplateLiteral") {
          let trailing = expr.value.quasis[expr.value.quasis.length - 1]?.value.cooked ?? "";
          for (let index = expr.value.expressions.length - 1; index >= 0; index -= 1) {
            const evaluated = evaluateStaticString(expr.value.expressions[index], depth + 1);
            if (Option.isNone(evaluated)) break;
            trailing = (expr.value.quasis[index]?.value.cooked ?? "") + evaluated.value + trailing;
          }
          return TEMPLATE_GIT_SUFFIX_PATTERN.test(trailing);
        }

        if (expr.value.type === "BinaryExpression" && expr.value.operator === "+") {
          const right = evaluateStaticString(expr.value.right, depth + 1);
          if (Option.isSome(right)) {
            if (TEMPLATE_GIT_SUFFIX_PATTERN.test(right.value)) return true;
            if (GIT_EXECUTABLE_PATTERN.test(right.value)) {
              const left = evaluateStaticString(expr.value.left, depth + 1);
              if (Option.isSome(left) && /[\\/]$/u.test(left.value)) return true;
            }
          }
        }

        if (
          expr.value.type === "CallExpression" &&
          isPathJoinCallee(expr.value.callee, depth + 1) &&
          expr.value.arguments.length > 0
        ) {
          const lastArg = expr.value.arguments[expr.value.arguments.length - 1];
          if (lastArg !== undefined && lastArg.type !== "SpreadElement") {
            return isGitExecutableExpr(lastArg, depth + 1);
          }
        }

        return false;
      };

      const isGitShellCommandExpr = (node: unknown, depth = 0): boolean => {
        if (depth > 8) return false;
        const expr = unwrapExpression(node);
        if (Option.isNone(expr)) return false;

        if (expr.value.type === "Identifier") {
          return (
            lookupScoped(gitShellBindings, expr.value, expr.value.name) === true ||
            lookupScoped(gitExecutableBindings, expr.value, expr.value.name) === true
          );
        }

        if (expr.value.type === "MemberExpression") {
          const propVal = resolveObjectPropertyNode(expr.value, depth + 1);
          if (Option.isSome(propVal)) {
            return isGitShellCommandExpr(propVal.value, depth + 1);
          }
          return false;
        }

        const staticValue = evaluateStaticString(expr.value, depth);
        if (Option.isSome(staticValue)) {
          return GIT_SHELL_COMMAND_PATTERN.test(staticValue.value);
        }

        if (expr.value.type === "TemplateLiteral") {
          let leading = expr.value.quasis[0]?.value.cooked ?? "";
          for (let index = 0; index < expr.value.expressions.length; index += 1) {
            if (GIT_SHELL_COMMAND_PATTERN.test(leading)) return true;
            const evaluated = evaluateStaticString(expr.value.expressions[index], depth + 1);
            if (Option.isNone(evaluated)) break;
            leading += evaluated.value + (expr.value.quasis[index + 1]?.value.cooked ?? "");
          }
          return GIT_SHELL_COMMAND_PATTERN.test(leading);
        }

        return false;
      };

      const isShellLauncherWithGitCommand = (commandNode: unknown, argsNode: unknown): boolean => {
        const commandString = evaluateStaticString(commandNode);
        if (Option.isNone(commandString) || !isShellExecutableString(commandString.value)) {
          return false;
        }

        const argsExpr = unwrapExpression(argsNode);
        if (Option.isNone(argsExpr) || argsExpr.value.type !== "ArrayExpression") return false;

        const elements = argsExpr.value.elements;
        for (let index = 0; index < elements.length - 1; index += 1) {
          const flag = evaluateStaticString(elements[index]);
          if (Option.isNone(flag)) continue;
          const normalizedFlag = flag.value.toLowerCase();
          if (normalizedFlag === "-c" || normalizedFlag === "/c" || normalizedFlag === "-command") {
            if (isGitShellCommandExpr(elements[index + 1])) return true;
          }
        }

        return false;
      };

      const propagateBinding = (
        scope: ESTree.Node,
        local: string,
        valueNode: ESTree.Node,
        declNode: ESTree.Node,
      ): boolean => {
        let changed = false;

        if (valueNode.type === "Identifier") {
          const sourceName = valueNode.name;
          if (lookupScoped(nodeCpNamespaces, valueNode, sourceName) === true) {
            changed = setScoped(nodeCpNamespaces, scope, local, true) || changed;
          }
          if (lookupScoped(utilNamespaces, valueNode, sourceName) === true) {
            changed = setScoped(utilNamespaces, scope, local, true) || changed;
          }
          if (lookupScoped(pathNamespaces, valueNode, sourceName) === true) {
            changed = setScoped(pathNamespaces, scope, local, true) || changed;
          }
          if (lookupScoped(effectCpNamespaces, valueNode, sourceName) === true) {
            changed = setScoped(effectCpNamespaces, scope, local, true) || changed;
          }
          if (lookupScoped(shellNamespaces, valueNode, sourceName) === true) {
            changed = setScoped(shellNamespaces, scope, local, true) || changed;
          }
        }

        if (!mutatedObjectNames.has(local)) {
          const resolvedObj = resolveObjectExpression(valueNode);
          if (Option.isSome(resolvedObj)) {
            changed = setScoped(objectBindings, scope, local, resolvedObj.value) || changed;
          }
        }

        const resolvedNodeCp = resolveNodeCpCallable(valueNode);
        if (Option.isSome(resolvedNodeCp)) {
          changed =
            setScopedCallable(nodeCpFunctions, scope, local, resolvedNodeCp.value) || changed;
        }
        if (isPromisifyCallee(valueNode)) {
          changed = setScoped(promisifyFunctions, scope, local, true) || changed;
        }
        if (isPathJoinCallee(valueNode)) {
          changed = setScoped(pathJoinFunctions, scope, local, true) || changed;
        }
        const resolvedMake = resolveEffectChildProcessMake(valueNode);
        if (Option.isSome(resolvedMake)) {
          changed =
            setScopedCallable(effectMakeFunctions, scope, local, resolvedMake.value) || changed;
        }
        const resolvedShellSpawn = resolveShellResolveSpawn(valueNode);
        if (Option.isSome(resolvedShellSpawn)) {
          changed =
            setScopedCallable(resolveSpawnFunctions, scope, local, resolvedShellSpawn.value) ||
            changed;
        }
        const resolvedHelper = resolveHelperCallable(valueNode);
        if (Option.isSome(resolvedHelper)) {
          changed =
            setScopedCallable(helperBindings, scope, local, resolvedHelper.value) || changed;
        }

        const evaluatedString = evaluateStaticString(valueNode);
        if (Option.isSome(evaluatedString)) {
          changed = setScoped(stringValues, scope, local, evaluatedString.value) || changed;
          if (GIT_EXECUTABLE_PATTERN.test(evaluatedString.value)) {
            changed = setScoped(gitExecutableBindings, scope, local, true) || changed;
          } else if (GIT_SHELL_COMMAND_PATTERN.test(evaluatedString.value)) {
            changed = setScoped(gitShellBindings, scope, local, true) || changed;
          }
        } else {
          const evaluatedArray = evaluateStaticStringArray(valueNode);
          if (Option.isSome(evaluatedArray)) {
            const existing = lookupScoped(stringArrayValues, declNode, local);
            if (existing === undefined) {
              changed = setScoped(stringArrayValues, scope, local, evaluatedArray.value) || changed;
            }
          } else if (isGitExecutableExpr(valueNode)) {
            changed = setScoped(gitExecutableBindings, scope, local, true) || changed;
          } else if (isGitShellCommandExpr(valueNode)) {
            changed = setScoped(gitShellBindings, scope, local, true) || changed;
          }
        }

        return changed;
      };

      // 3. Fixed-point propagation for alias chains, bound callables, and same-file constant objects/strings.
      for (let pass = 0; pass < 8; pass += 1) {
        let changed = false;

        for (const decl of declarators) {
          if (decl.init === null || !isImmutableDeclarator(decl)) continue;
          const scope = declScope(decl);
          const init = unwrapExpression(decl.init);
          if (Option.isNone(init)) continue;

          if (decl.id.type === "ObjectPattern") {
            const isNodeCp =
              init.value.type === "Identifier" &&
              lookupScoped(nodeCpNamespaces, init.value, init.value.name) === true;
            const isUtil =
              init.value.type === "Identifier" &&
              lookupScoped(utilNamespaces, init.value, init.value.name) === true;
            const isPath =
              init.value.type === "Identifier" &&
              lookupScoped(pathNamespaces, init.value, init.value.name) === true;
            const isEffectCp =
              init.value.type === "Identifier" &&
              lookupScoped(effectCpNamespaces, init.value, init.value.name) === true;
            const isShell =
              init.value.type === "Identifier" &&
              lookupScoped(shellNamespaces, init.value, init.value.name) === true;
            const sourceObject = resolveObjectExpression(init.value);

            for (const property of decl.id.properties) {
              if (property.type !== "Property" || property.value.type !== "Identifier") continue;
              const imported = getPropertyName(property.key);
              if (Option.isNone(imported)) continue;
              const local = property.value.name;

              if (isNodeCp) {
                if (DIRECT_SPAWN_FUNCTIONS.has(imported.value)) {
                  changed =
                    setScopedCallable(nodeCpFunctions, scope, local, plainCallable("direct")) ||
                    changed;
                } else if (SHELL_EXEC_FUNCTIONS.has(imported.value)) {
                  changed =
                    setScopedCallable(nodeCpFunctions, scope, local, plainCallable("shell")) ||
                    changed;
                }
              }
              if (isUtil && imported.value === "promisify") {
                changed = setScoped(promisifyFunctions, scope, local, true) || changed;
              }
              if (isPath && PATH_JOIN_FUNCTIONS.has(imported.value)) {
                changed = setScoped(pathJoinFunctions, scope, local, true) || changed;
              }
              if (isEffectCp && imported.value === "make") {
                changed =
                  setScopedCallable(
                    effectMakeFunctions,
                    scope,
                    local,
                    plainCallable("effectMake"),
                  ) || changed;
              }
              if (isShell && imported.value === "resolveSpawnCommand") {
                changed =
                  setScopedCallable(
                    resolveSpawnFunctions,
                    scope,
                    local,
                    plainCallable("resolve"),
                  ) || changed;
              }
              if (Option.isSome(sourceObject)) {
                const propVal = getObjectPropertyFromObject(sourceObject.value, imported.value);
                if (Option.isSome(propVal)) {
                  const unwrappedVal = unwrapExpression(propVal.value);
                  if (Option.isSome(unwrappedVal)) {
                    changed = propagateBinding(scope, local, unwrappedVal.value, decl) || changed;
                  }
                }
              }
            }
            continue;
          }

          if (decl.id.type !== "Identifier") continue;
          changed = propagateBinding(scope, decl.id.name, init.value, decl) || changed;
        }

        if (!changed) break;
      }

      // 4. Local helper parameter-flow analysis (fixed-point across helper-to-helper chains).
      const allHelpers = new Set<FunctionNode>();
      for (const scopeMap of helperFunctions.values()) {
        for (const fn of scopeMap.values()) {
          allHelpers.add(fn);
        }
      }

      const paramInfoByFn = new Map<
        FunctionNode,
        {
          readonly directParams: Map<string, ParamRef>;
          readonly positionalParamNames: Map<string, number>;
        }
      >();
      for (const fn of allHelpers) {
        paramInfoByFn.set(fn, extractParamRefs(fn));
        functionParamAliases.set(fn, new Map());
      }

      const isShadowedBetween = (
        innerFns: ReadonlyArray<FunctionNode>,
        stopAt: FunctionNode,
        name: string,
      ): boolean => {
        for (const fn of innerFns) {
          if (fn === stopAt) return false;
          const info = extractParamRefs(fn);
          if (info.directParams.has(name) || info.positionalParamNames.has(name)) {
            return true;
          }
        }
        return false;
      };

      const resolveParamRef = (
        fn: FunctionNode,
        node: unknown,
        innerFns: ReadonlyArray<FunctionNode> = [],
      ): ParamRef | null => {
        const expr = unwrapExpression(node);
        if (Option.isNone(expr)) return null;
        const info = paramInfoByFn.get(fn);
        if (info === undefined) return null;

        if (expr.value.type === "Identifier") {
          if (isShadowedBetween(innerFns, fn, expr.value.name)) return null;
          return (
            info.directParams.get(expr.value.name) ??
            functionParamAliases.get(fn)?.get(expr.value.name) ??
            null
          );
        }

        if (expr.value.type === "MemberExpression" && !expr.value.computed) {
          const object = unwrapExpression(expr.value.object);
          const property = getPropertyName(expr.value.property);
          if (
            Option.isSome(object) &&
            object.value.type === "Identifier" &&
            Option.isSome(property)
          ) {
            if (isShadowedBetween(innerFns, fn, object.value.name)) return null;
            const index = info.positionalParamNames.get(object.value.name);
            if (index !== undefined) {
              return { type: "objectProperty", index, property: property.value };
            }
          }
        }

        return null;
      };

      // Track single/multi-hop local const aliases of helper parameters (e.g. `const cmd = bin;`).
      for (let pass = 0; pass < 4; pass += 1) {
        let changed = false;
        for (const decl of declarators) {
          if (decl.init === null || decl.id.type !== "Identifier" || !isImmutableDeclarator(decl)) {
            continue;
          }
          const enclosingFns = getEnclosingFunctions(decl);
          for (const enclosing of enclosingFns) {
            if (!allHelpers.has(enclosing)) continue;
            const paramRef = resolveParamRef(enclosing, decl.init, enclosingFns);
            if (paramRef !== null) {
              const aliases = functionParamAliases.get(enclosing);
              if (aliases !== undefined && !aliases.has(decl.id.name)) {
                aliases.set(decl.id.name, paramRef);
                changed = true;
              }
            }
          }
        }
        if (!changed) break;
      }

      const addHelperSink = (fn: FunctionNode, sink: HelperSink): boolean => {
        let map = helperSinks.get(fn);
        if (map === undefined) {
          map = new Map<string, HelperSink>();
          helperSinks.set(fn, map);
        }
        const key = sinkKey(sink);
        if (map.has(key)) return false;
        map.set(key, sink);
        return true;
      };

      const getArgumentForParamRef = (
        args: ReadonlyArray<ESTree.Node>,
        ref: ParamRef,
      ): ESTree.Node | null => {
        const arg = args[ref.index];
        if (arg === undefined || arg.type === "SpreadElement") return null;
        if (ref.type === "positional") return arg;
        const obj = resolveObjectExpression(arg);
        if (Option.isNone(obj)) return null;
        return Option.getOrNull(getObjectPropertyFromObject(obj.value, ref.property));
      };

      const getRunnerCommandArg = (call: ESTree.CallExpression): ESTree.Node | null => {
        const callee = unwrapExpression(call.callee);
        if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return null;
        const method = getPropertyName(callee.value.property);
        if (Option.isNone(method) || method.value !== "run") return null;

        const firstObj = resolveObjectExpression(call.arguments[0]);
        if (Option.isNone(firstObj)) return null;
        return Option.getOrNull(getObjectPropertyFromObject(firstObj.value, "command"));
      };

      const getShellLauncherCommandArg = (
        commandNode: unknown,
        argsNode: unknown,
      ): ESTree.Node | null => {
        const commandString = evaluateStaticString(commandNode);
        if (Option.isNone(commandString) || !isShellExecutableString(commandString.value)) {
          return null;
        }
        const argsExpr = unwrapExpression(argsNode);
        if (Option.isNone(argsExpr) || argsExpr.value.type !== "ArrayExpression") return null;
        const elements = argsExpr.value.elements;
        for (let index = 0; index < elements.length - 1; index += 1) {
          const flag = evaluateStaticString(elements[index]);
          if (Option.isNone(flag)) continue;
          const normalizedFlag = flag.value.toLowerCase();
          if (normalizedFlag === "-c" || normalizedFlag === "/c" || normalizedFlag === "-command") {
            return elements[index + 1] ?? null;
          }
        }
        return null;
      };

      for (let pass = 0; pass < 8; pass += 1) {
        let changed = false;

        for (const call of callExpressions) {
          const enclosingFns = getEnclosingFunctions(call);
          const enclosingHelpers = enclosingFns.filter((fn) => allHelpers.has(fn));
          if (enclosingHelpers.length === 0) continue;

          for (const enclosing of enclosingHelpers) {
            const recordDirectSink = (cmdNode: unknown, argsNode?: unknown) => {
              const param = resolveParamRef(enclosing, cmdNode, enclosingFns);
              if (param !== null) {
                const argsParam =
                  argsNode === undefined
                    ? null
                    : resolveParamRef(enclosing, argsNode, enclosingFns);
                changed =
                  addHelperSink(enclosing, {
                    kind: "direct",
                    param,
                    ...(argsParam === null ? {} : { argsParam }),
                  }) || changed;
              }
              const shellCmdArg = getShellLauncherCommandArg(cmdNode, argsNode);
              if (shellCmdArg !== null) {
                const shellParam = resolveParamRef(enclosing, shellCmdArg, enclosingFns);
                if (shellParam !== null) {
                  changed =
                    addHelperSink(enclosing, { kind: "shell", param: shellParam }) || changed;
                }
              }
            };

            const effectMake = resolveEffectChildProcessMake(call.callee);
            if (Option.isSome(effectMake)) {
              const effectiveArgs = [...effectMake.value.boundArgs, ...call.arguments];
              recordDirectSink(effectiveArgs[0], effectiveArgs[1]);
              continue;
            }

            const nodeCpFn = resolveNodeCpCallable(call.callee);
            if (Option.isSome(nodeCpFn)) {
              const effectiveArgs = [...nodeCpFn.value.boundArgs, ...call.arguments];
              if (nodeCpFn.value.kind === "shell") {
                const param = resolveParamRef(enclosing, effectiveArgs[0], enclosingFns);
                if (param !== null) {
                  changed = addHelperSink(enclosing, { kind: "shell", param }) || changed;
                }
              } else {
                recordDirectSink(effectiveArgs[0], effectiveArgs[1]);
              }
              continue;
            }

            const shellResolve = resolveShellResolveSpawn(call.callee);
            if (Option.isSome(shellResolve)) {
              const effectiveArgs = [...shellResolve.value.boundArgs, ...call.arguments];
              const param = resolveParamRef(enclosing, effectiveArgs[0], enclosingFns);
              if (param !== null) {
                changed = addHelperSink(enclosing, { kind: "resolve", param }) || changed;
              }
              continue;
            }

            const runnerCmdArg = getRunnerCommandArg(call);
            if (runnerCmdArg !== null) {
              const param = resolveParamRef(enclosing, runnerCmdArg, enclosingFns);
              if (param !== null) {
                changed = addHelperSink(enclosing, { kind: "direct", param }) || changed;
              }
              continue;
            }

            const targetHelper = resolveHelperCallable(call.callee);
            if (Option.isSome(targetHelper) && targetHelper.value.kind !== enclosing) {
              const targetSinks = helperSinks.get(targetHelper.value.kind);
              if (targetSinks !== undefined) {
                const effectiveArgs = [...targetHelper.value.boundArgs, ...call.arguments];
                for (const sink of targetSinks.values()) {
                  const passedCmd = getArgumentForParamRef(effectiveArgs, sink.param);
                  const passedArgs =
                    sink.argsParam === undefined
                      ? null
                      : getArgumentForParamRef(effectiveArgs, sink.argsParam);
                  if (sink.kind === "direct") {
                    recordDirectSink(passedCmd, passedArgs ?? undefined);
                  } else {
                    const param = resolveParamRef(enclosing, passedCmd, enclosingFns);
                    if (param !== null) {
                      changed = addHelperSink(enclosing, { kind: sink.kind, param }) || changed;
                    }
                  }
                }
              }
            }
          }
        }

        if (!changed) break;
      }

      // 5. Report raw Git calls across all collected call sites and tagged templates.
      const invokedBindCalls = new Set<ESTree.CallExpression>();
      const markInvoked = (callable: BoundCallable<unknown>) => {
        for (const bindCall of callable.sourceBindCalls) {
          invokedBindCalls.add(bindCall);
        }
      };

      const matchesDirectGit = (args: ReadonlyArray<ESTree.Node>): boolean =>
        isGitExecutableExpr(args[0]) ||
        isGitShellCommandExpr(args[0]) ||
        isShellLauncherWithGitCommand(args[0], args[1]);

      for (const node of taggedTemplates) {
        const effectMake = resolveEffectChildProcessMake(node.tag);
        if (Option.isSome(effectMake)) {
          markInvoked(effectMake.value);
          if (isGitShellCommandExpr(node.quasi)) {
            context.report({ node, message: MESSAGE });
          }
        }
      }

      for (const node of callExpressions) {
        const effectMake = resolveEffectChildProcessMake(node.callee);
        if (Option.isSome(effectMake)) {
          markInvoked(effectMake.value);
          const effectiveArgs = [...effectMake.value.boundArgs, ...node.arguments];
          if (matchesDirectGit(effectiveArgs)) {
            context.report({ node, message: MESSAGE });
          }
          continue;
        }

        const nodeCpFn = resolveNodeCpCallable(node.callee);
        if (Option.isSome(nodeCpFn)) {
          markInvoked(nodeCpFn.value);
          const effectiveArgs = [...nodeCpFn.value.boundArgs, ...node.arguments];
          if (nodeCpFn.value.kind === "shell") {
            if (isGitShellCommandExpr(effectiveArgs[0])) {
              context.report({ node, message: MESSAGE });
            }
          } else if (matchesDirectGit(effectiveArgs)) {
            context.report({ node, message: MESSAGE });
          }
          continue;
        }

        const shellResolve = resolveShellResolveSpawn(node.callee);
        if (Option.isSome(shellResolve)) {
          markInvoked(shellResolve.value);
          const effectiveArgs = [...shellResolve.value.boundArgs, ...node.arguments];
          if (isGitExecutableExpr(effectiveArgs[0])) {
            context.report({ node, message: MESSAGE });
          }
          continue;
        }

        const runnerCmdArg = getRunnerCommandArg(node);
        if (runnerCmdArg !== null) {
          if (isGitExecutableExpr(runnerCmdArg)) {
            context.report({ node, message: MESSAGE });
          }
          continue;
        }

        const targetHelper = resolveHelperCallable(node.callee);
        if (Option.isSome(targetHelper)) {
          markInvoked(targetHelper.value);
          const targetSinks = helperSinks.get(targetHelper.value.kind);
          if (targetSinks !== undefined) {
            const effectiveArgs = [...targetHelper.value.boundArgs, ...node.arguments];
            let reported = false;
            for (const sink of targetSinks.values()) {
              const cmdArg = getArgumentForParamRef(effectiveArgs, sink.param);
              if (cmdArg === null) continue;
              const argsArg =
                sink.argsParam === undefined
                  ? null
                  : getArgumentForParamRef(effectiveArgs, sink.argsParam);

              if (sink.kind === "resolve") {
                if (isGitExecutableExpr(cmdArg)) {
                  reported = true;
                  break;
                }
              } else if (sink.kind === "shell") {
                if (isGitShellCommandExpr(cmdArg)) {
                  reported = true;
                  break;
                }
              } else if (
                isGitExecutableExpr(cmdArg) ||
                isGitShellCommandExpr(cmdArg) ||
                (argsArg !== null && isShellLauncherWithGitCommand(cmdArg, argsArg))
              ) {
                reported = true;
                break;
              }
            }
            if (reported) {
              context.report({ node, message: MESSAGE });
            }
          }
        }
      }

      // Report uncalled partial applications that already bind a Git command (e.g. `export const runGit = spawn.bind(null, "git")`).
      for (const node of callExpressions) {
        if (invokedBindCalls.has(node) || extractBindCall(node) === null) continue;

        const boundNodeCp = resolveNodeCpCallable(node);
        if (Option.isSome(boundNodeCp) && boundNodeCp.value.boundArgs.length > 0) {
          if (
            boundNodeCp.value.kind === "shell"
              ? isGitShellCommandExpr(boundNodeCp.value.boundArgs[0])
              : matchesDirectGit(boundNodeCp.value.boundArgs)
          ) {
            context.report({ node, message: MESSAGE });
          }
          continue;
        }

        const boundMake = resolveEffectChildProcessMake(node);
        if (Option.isSome(boundMake) && boundMake.value.boundArgs.length > 0) {
          if (matchesDirectGit(boundMake.value.boundArgs)) {
            context.report({ node, message: MESSAGE });
          }
          continue;
        }

        const boundResolve = resolveShellResolveSpawn(node);
        if (Option.isSome(boundResolve) && boundResolve.value.boundArgs.length > 0) {
          if (isGitExecutableExpr(boundResolve.value.boundArgs[0])) {
            context.report({ node, message: MESSAGE });
          }
        }
      }
    };

    return {
      before: reset,
      Program(node) {
        programNode = node;
      },
      ImportDeclaration(node) {
        imports.push(node);
      },
      VariableDeclarator(node) {
        declarators.push(node);
      },
      FunctionDeclaration(node) {
        functionDecls.push(node);
      },
      AssignmentExpression(node) {
        recordReassignedPattern(node.left);
      },
      UpdateExpression(node) {
        recordReassignedPattern(node.argument);
      },
      UnaryExpression(node) {
        if (node.operator === "delete" && node.argument.type === "MemberExpression") {
          recordReassignedPattern(node.argument);
        }
      },
      CallExpression(node) {
        callExpressions.push(node);
      },
      TaggedTemplateExpression(node) {
        taggedTemplates.push(node);
      },
      "Program:exit": analyzeProgram,
    };
  },
});
