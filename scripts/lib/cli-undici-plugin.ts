// @effect-diagnostics nodeBuiltinImport:off
import * as NodeModule from "node:module";

export function cliUndiciPlugin() {
  return {
    name: "t3-cli-undici",
    transform(_source: string, id: string) {
      if (!id.replaceAll("\\", "/").endsWith("/@effect/platform-node/dist/Undici.js")) {
        return;
      }
      // SEA cannot import file-backed ESM externals; keep Effect on the shared Undici instance.
      const runtime = NodeModule.createRequire(id)("undici") as Record<string, unknown>;
      const names = Object.keys(runtime);
      if (names.some((name) => !/^[A-Za-z_$][\w$]*$/.test(name) || name === "default")) {
        throw new Error("Undici exports cannot be represented by the CLI runtime facade.");
      }
      return {
        code: [
          'import { createRequire } from "node:module";',
          'const Undici = createRequire(import.meta.url)("undici");',
          `export const { ${names.join(", ")} } = Undici;`,
          "export default Undici;",
        ].join("\n"),
        map: null,
      };
    },
  };
}
