// @effect-diagnostics nodeBuiltinImport:off -- only the standalone host owns tool subprocesses.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
  PiDurableToolEnvironment,
  type PiDurableExecution,
} from "@t3tools/contracts/piDurableHost";
import * as Schema from "effect/Schema";

import { allowsPiDurableExecution } from "../executionPolicy.ts";
import { HostError } from "../protocol/management.ts";
import { importFromPin } from "./pinnedPackage.ts";

type Exec = NodeExecutionEnv["exec"];
type Context = Parameters<Exec>[2];
const decodeEnvironment = Schema.decodeUnknownSync(PiDurableToolEnvironment);

export async function loadToolEnvironment() {
  const { withAbortSignal } = (await importFromPin(
    "@earendil-works/chord",
    "dist/context/index.js",
  )) as {
    withAbortSignal: (signal: AbortSignal, context: Context) => Context;
  };

  return class ToolEnvironment extends NodeExecutionEnv {
    readonly variables: Record<string, string>;
    readonly configuration: string;
    readonly revoked = new AbortController();

    constructor({ cwd, environment, policy }: PiDurableExecution) {
      if (!allowsPiDurableExecution(policy))
        throw new HostError({ code: "unsupported-runtime-mode" });
      if (
        !NodePath.isAbsolute(cwd) ||
        !NodeFS.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()
      ) {
        throw new HostError({ code: "unsafe-path" });
      }
      super({ cwd, shellPath: "/bin/bash" });
      this.variables = { PATH: "/usr/bin:/bin", ...decodeEnvironment(environment) };
      this.configuration = JSON.stringify([cwd, this.variables]);
    }

    invocationContext(context: Context) {
      if (this.revoked.signal.aborted) throw new HostError({ code: "unsupported-runtime-mode" });
      return withAbortSignal(this.revoked.signal, context);
    }

    override exec(command: Parameters<Exec>[0], options: Parameters<Exec>[1], context: Context) {
      return super.exec(
        command,
        { ...options, env: this.variables, inheritEnv: false },
        this.invocationContext(context),
      );
    }

    async revoke(context: Context) {
      this.revoked.abort();
      await this.cleanup(context);
    }
  };
}
