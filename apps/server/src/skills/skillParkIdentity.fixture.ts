// @effect-diagnostics-next-line nodeBuiltinImport:off -- Check the native precision against the host's bigint lstat.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Native statAt needs the literal basename and its containing directory.
import * as NodePath from "node:path";
import { assert } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { pickSkillTreeIdentity, type SkillTreeIdentity } from "./skillIdentity.ts";
import {
  openSkillTreeNative,
  type SkillTreeNative,
  type SkillTreeStat,
} from "./skillTreeNative.ts";

export const parkIdentityReader = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  return (path: string) => {
    using library = openSkillTreeNative(platform, architecture);
    const { native } = library;
    const parent = native.openRoot(NodePath.dirname(path));
    try {
      const stat = native.statAt(parent, NodePath.basename(path));
      if (stat === null) throw new Error(`Missing fixture entry ${path}`);
      const host = NodeFS.lstatSync(path, { bigint: true });
      if (host.birthtimeNs !== 0n) assert.strictEqual(stat.birthtimeNs, host.birthtimeNs);
      return pickSkillTreeIdentity(stat);
    } finally {
      native.close(parent);
    }
  };
});

export function withoutParkBirthTime<T extends SkillTreeIdentity>({ birthtimeNs: _, ...rest }: T) {
  return rest;
}

export function alterParkStats(
  native: SkillTreeNative,
  observe: (stat: SkillTreeStat, fd: number, name?: string) => SkillTreeStat,
): SkillTreeNative {
  return {
    ...native,
    stat: (fd) => observe(native.stat(fd), fd),
    statAt: (fd, name) => {
      const stat = native.statAt(fd, name);
      return stat === null ? null : observe(stat, fd, name);
    },
  };
}
