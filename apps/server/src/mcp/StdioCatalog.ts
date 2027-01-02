// @effect-diagnostics nodeBuiltinImport:off - Synchronous fingerprint and revision identifiers.
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { Catalog, type CatalogStore, type McpStdioTransport } from "./StdioMcp.ts";

const stringify = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeSaved = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ time: Schema.Number, catalog: Catalog })),
);

/** A saved list older than this is not offered: the command starts and lists again. */
const CATALOG_MAX_AGE_MS = 4 * 60 * 60_000;
const catalogWrites = Semaphore.makeUnsafe(1);

const credentialUrl = /^[a-z][\w+.-]*:\/\/[^/]*@/i;
const trivialEnvValue = /^(?:0|1|true|false|trace|debug|info|warn|error|off)$/i;
const credentialName =
  /(?:TOKEN|KEY|PASSWORD|SECRET|AUTH|AUTHORIZATION|AUTH_CONFIG|DATABASE_URL|CONNECTION_STRING|DSN)$/i;
const volatileName =
  /^(?:PWD|OLDPWD|SHLVL|_|JOURNAL_STREAM|INVOCATION_ID|SYSTEMD_EXEC_PID|T3CODE_(?:THREAD_ID|LISTENER_OWNER|MCP_SERVER))$/i;

/** The variables a server's tools can depend on, for a key that threads with equal ones share. */
export const lastingVariables = (environment: NodeJS.ProcessEnv) =>
  Object.keys(environment)
    .filter((key) => !volatileName.test(key) && environment[key] !== undefined)
    .sort()
    .map((key) => [key, environment[key]]);

export const digest = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(stringify(value)).digest("hex");

/** Whether a saved list would put one of the command's own secrets on disk. */
function exposesSecret(text: string, transport: McpStdioTransport, env: NodeJS.ProcessEnv) {
  const secrets = [
    ...transport.args.flatMap((arg, i, args) => {
      const header =
        arg === "--header" ? args[i + 1] : arg.startsWith("--header=") ? arg.slice(9) : undefined;
      if (header) {
        const value = header.replace(/^[^:]*:\s*/, "");
        return [value, value.replace(/^Bearer /i, "")];
      }
      const value = arg.replace(/^--?[^=]+=/, "");
      const assignment = /^([A-Za-z_][A-Za-z_0-9]*)=(.+)$/.exec(value);
      if (assignment && credentialName.test(assignment[1]!)) return [assignment[2]];
      const flag =
        /^--?(?:[^=]*(?:key|token|password|secret|auth|authorization|bearer|pat)|k)(?:=(.*))?$/i.exec(
          arg,
        );
      return flag ? [flag[1] ?? args[i + 1]] : credentialUrl.test(value) ? [value] : [];
    }),
    ...transport.env.flatMap(({ value, sensitive }) =>
      trivialEnvValue.test(value) || (!sensitive && /^[a-z]{1,12}$/i.test(value)) ? [] : [value],
    ),
    ...Object.entries(env).flatMap(([key, value]) =>
      value &&
      !trivialEnvValue.test(value) &&
      (credentialName.test(key) || credentialUrl.test(value))
        ? [value]
        : [],
    ),
  ];
  return secrets.some((secret) => secret && text.includes(JSON.stringify(secret).slice(1, -1)));
}

/** The tool list an earlier start saved under `key`, and where this one saves what it learns. */
export const catalogStore = Effect.fn("StdioCatalog.catalogStore")(function* (input: {
  readonly directory: string;
  readonly key: string;
  readonly transport: McpStdioTransport;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(input.directory, input.key);
  return {
    read: Effect.gen(function* () {
      const saved = yield* fs.readFileString(file).pipe(Effect.flatMap(decodeSaved));
      const age = (yield* Clock.currentTimeMillis) - saved.time;
      return age >= 0 && age < CATALOG_MAX_AGE_MS ? saved.catalog : undefined;
    }).pipe(Effect.orElseSucceed(() => undefined)),
    save: Effect.fn("StdioCatalog.save")(
      function* (catalog) {
        const text = stringify({ time: yield* Clock.currentTimeMillis, catalog });
        if (exposesSecret(text, input.transport, input.environment)) {
          return yield* fs.remove(file, { force: true });
        }
        yield* fs.makeDirectory(input.directory, { recursive: true, mode: 0o700 });
        const temp = `${file}.${NodeCrypto.randomUUID()}`;
        yield* fs.writeFileString(temp, text, { mode: 0o600, flag: "wx" });
        yield* fs.rename(temp, file);
      },
      (effect) => effect.pipe(catalogWrites.withPermits(1), Effect.ignore),
    ),
    forget: fs.remove(file, { force: true }).pipe(catalogWrites.withPermits(1), Effect.ignore),
  } satisfies CatalogStore;
});
