// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import {
  LibraryPackageManifest,
  type LibraryComponentId,
  type LibraryContentDigest,
  type LibraryPackageRevision,
  type LibraryResolvedComponent,
  type LibraryRevisionFile,
  type LibraryRevisionId,
} from "@t3tools/contracts/library";
import { libraryTreeDigestInput } from "@t3tools/contracts/libraryPortable";
import * as Schema from "effect/Schema";

export type ManifestProblem =
  | { readonly reason: "missing" | "invalid-json" | "invalid-schema" }
  | {
      readonly reason:
        | "duplicate-component"
        | "unknown-dependency"
        | "missing-path"
        | "skill-without-skill-file";
      readonly componentId: string;
    };

export function sha256Digest(bytes: Uint8Array | string): LibraryContentDigest {
  return `sha256:${NodeCrypto.createHash("sha256").update(bytes).digest("hex")}`;
}

const compareCodeUnits = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

const fileTuples = (files: ReadonlyArray<LibraryRevisionFile>) =>
  [...files]
    .toSorted((left, right) => compareCodeUnits(left.path, right.path))
    .map((file) => [file.path, file.size, file.executable, file.sha256]);

/** Recomputable from the file list alone, so a receiver can verify a transferred record. */
export function computeRevisionId(files: ReadonlyArray<LibraryRevisionFile>): LibraryRevisionId {
  return sha256Digest(libraryTreeDigestInput(files)) as LibraryRevisionId;
}

const filesUnder = (files: ReadonlyArray<LibraryRevisionFile>, componentPath: string) =>
  files.filter((file) => file.path === componentPath || file.path.startsWith(`${componentPath}/`));

const decodeManifest = Schema.decodeUnknownOption(LibraryPackageManifest, {
  onExcessProperty: "error",
});

/** Resolves a manifest against the scanned files into the portable revision record. */
export function buildRevision(input: {
  readonly files: ReadonlyArray<LibraryRevisionFile>;
  readonly manifestBytes: Uint8Array | null;
}):
  | { readonly ok: true; readonly revision: LibraryPackageRevision }
  | { readonly ok: false; readonly problem: ManifestProblem } {
  if (input.manifestBytes === null) return { ok: false, problem: { reason: "missing" } };
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input.manifestBytes));
  } catch {
    return { ok: false, problem: { reason: "invalid-json" } };
  }
  const decoded = decodeManifest(json);
  if (decoded._tag === "None") return { ok: false, problem: { reason: "invalid-schema" } };
  const manifest = decoded.value;

  const byId = new Map<string, (typeof manifest.components)[number]>();
  for (const component of manifest.components) {
    if (byId.has(component.id)) {
      return { ok: false, problem: { reason: "duplicate-component", componentId: component.id } };
    }
    byId.set(component.id, component);
  }
  const files = [...input.files].toSorted((left, right) => compareCodeUnits(left.path, right.path));
  for (const component of manifest.components) {
    for (const dependency of component.dependsOn ?? []) {
      if (!byId.has(dependency)) {
        return { ok: false, problem: { reason: "unknown-dependency", componentId: component.id } };
      }
    }
    if (filesUnder(files, component.path).length === 0) {
      return { ok: false, problem: { reason: "missing-path", componentId: component.id } };
    }
    if (
      component.kind === "skill" &&
      !files.some((file) => file.path === `${component.path}/SKILL.md`)
    ) {
      return {
        ok: false,
        problem: { reason: "skill-without-skill-file", componentId: component.id },
      };
    }
  }

  const closureOf = (rootId: LibraryComponentId) => {
    const seen = new Set<LibraryComponentId>();
    const pending = [rootId];
    while (pending.length > 0) {
      const id = pending.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      pending.push(...(byId.get(id)?.dependsOn ?? []));
    }
    return [...seen].toSorted(compareCodeUnits);
  };

  const sortedSet = (values: ReadonlyArray<string> | undefined) =>
    [...new Set(values ?? [])].toSorted(compareCodeUnits);

  const components: Array<LibraryResolvedComponent> = manifest.components.map((component) => {
    const closure = closureOf(component.id);
    const closureFiles = new Map<string, LibraryRevisionFile>();
    const secrets = new Set<string>();
    // Everything that changes what a member delivers; descriptions and package labels do not.
    const definitions = closure.map((id) => {
      const member = byId.get(id)!;
      for (const file of filesUnder(files, member.path)) closureFiles.set(file.path, file);
      for (const secret of member.requires?.secrets ?? []) secrets.add(secret);
      return [
        member.id,
        member.kind,
        member.path,
        member.name ?? member.id,
        sortedSet(member.dependsOn),
        sortedSet(member.requires?.secrets),
      ];
    });
    return {
      id: component.id,
      kind: component.kind,
      path: component.path,
      exposedName: component.name ?? component.id,
      closure,
      digest: sha256Digest(
        JSON.stringify([
          "t3-library-component/v2",
          definitions,
          fileTuples([...closureFiles.values()]),
        ]),
      ),
      requiredSecrets: [...secrets].toSorted(compareCodeUnits),
    };
  });

  return {
    ok: true,
    revision: {
      schemaVersion: 1,
      packageId: manifest.packageId,
      revisionId: computeRevisionId(files),
      manifest,
      files,
      components,
    },
  };
}
