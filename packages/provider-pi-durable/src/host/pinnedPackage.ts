// @effect-diagnostics nodeBuiltinImport:off -- the isolated host resolves the transitive closure of its pinned Pi runtime.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export function pinnedPackageFile(pkg: string, entry: string) {
  const pin = import.meta.resolve("@earendil-works/pi-durable/package.json");
  const manifest = NodeModule.findPackageJSON(pkg, pin);
  if (manifest === undefined) throw new Error("Missing a pinned Pi runtime package");
  return NodePath.join(NodePath.dirname(manifest), entry);
}

export const importFromPin = (pkg: string, entry: string): Promise<unknown> =>
  import(NodeURL.pathToFileURL(pinnedPackageFile(pkg, entry)).href);
