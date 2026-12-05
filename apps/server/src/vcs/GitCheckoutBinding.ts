import type { ProjectCheckoutConfirmation, ProjectId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { openCheckedDirectory, openMediaFile, readMediaFileBytes } from "../assets/MediaFile.ts";
import { makeServerInternalPathGuard } from "../auth/serverInternalPaths.ts";
import { nativeRealPath } from "../workspace/resolvedPaths.ts";

type Proof = ProjectCheckoutConfirmation & { rootKey: string; adminKey: string; commonKey: string };
type Binding = {
  parentId: number | null;
  id: number;
  projectId: ProjectId;
  path: string;
  state: "legacy" | "pending" | "plain" | "bound";
  generation: number;
  repositoryId: number | null;
  root: string | null;
  admin: string | null;
  common: string | null;
  rootKey: string | null;
  adminKey: string | null;
  commonKey: string | null;
};

const refused = Effect.fail("unverified" as const);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const unregistered = (root: string) => ({
  status: "needs-verification" as const,
  expected: { root, admin: null, common: null },
  observed: null,
});

const matches = (row: Binding, proof: Proof) =>
  row.root === proof.root &&
  row.rootKey === proof.rootKey &&
  row.admin === proof.admin &&
  row.adminKey === proof.adminKey &&
  row.common === proof.common &&
  row.commonKey === proof.commonKey;

export const registerLegacyProjects = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Freeze prior project registrations before a later workspace scan can add or replace a folder.
  yield* sql`INSERT INTO git_checkout_bindings(project_id, path, state)
    SELECT project_id, workspace_root, 'legacy' FROM projection_projects WHERE deleted_at IS NULL
    UNION
    SELECT p.project_id, f.value ->> 'path', 'legacy'
    FROM projection_projects p, json_each(p.tracked_folders_json) f WHERE p.deleted_at IS NULL`;
});

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const guard = yield* makeServerInternalPathGuard;
  const rows = (registered: string) => sql<Binding>`
    SELECT b.id, b.parent_id AS parentId, b.project_id AS projectId, b.path, b.state, b.generation, b.root,
      b.root_key AS rootKey, b.admin, b.admin_key AS adminKey, r.id AS repositoryId,
      r.path AS common, r.identity AS commonKey
    FROM git_checkout_bindings b LEFT JOIN git_repository_bindings r ON r.id = b.repository_id
    WHERE b.path = ${registered}`;
  const kind = (file: string) =>
    fs.lstat(file).pipe(
      Effect.map((s) => s.type),
      Effect.catchIf(
        (e) => e.reason._tag === "NotFound",
        () => Effect.succeed("absent" as const),
      ),
    );
  const directory = Effect.fn("GitCheckoutBinding.directory")(function* (file: string) {
    const opened = yield* openCheckedDirectory(file, { guard });
    if (!opened || (yield* nativeRealPath(file)) !== file) return yield* refused;
    return opened.info.dev.toString() + ":" + opened.info.ino.toString();
  });
  const pointer = Effect.fn("GitCheckoutBinding.pointer")(function* (file: string, prefix = "") {
    const opened = yield* openMediaFile(file, { guard });
    if (!opened || opened.info.size < 1n || opened.info.size > 4096n) return yield* refused;
    const bytes = yield* readMediaFileBytes(file, opened, Number(opened.info.size) + 1);
    if (BigInt(bytes.length) !== opened.info.size) return yield* refused;
    const text = yield* Effect.try({
      try: () => decoder.decode(bytes).replace(/\r?\n$/, ""),
      catch: () => "unverified" as const,
    });
    if (!text.startsWith(prefix)) return yield* refused;
    const target = text.slice(prefix.length);
    // A name/.. pair could cross a symlink that lexical normalization would skip.
    const parts = target.split(path.sep === "\\" ? /[/\\]/ : "/");
    const name = parts.findIndex((part) => part !== "" && part !== "." && part !== "..");
    if (!target || /[\0\r\n]/.test(target) || (name >= 0 && parts.slice(name).includes("..")))
      return yield* refused;
    return path.resolve(path.dirname(file), target);
  });

  const inspect = Effect.fn("GitCheckoutBinding.inspect")(function* (
    row: Binding,
    admitted?: ProjectCheckoutConfirmation,
    inherited?: { common: string; commonKey: string },
  ) {
    const expected = {
      root: row.root ?? row.path,
      admin: row.admin ?? path.join(row.path, ".git"),
      common: row.common,
    };
    const observed: { root: string | null; admin: string | null; common: string | null } = {
      root: null,
      admin: null,
      common: null,
    };
    const unavailable = () => ({ status: "needs-verification" as const, expected, observed });
    const check = Effect.gen(function* () {
      const root = yield* nativeRealPath(row.path);
      observed.root = root;
      if (root !== (admitted?.root ?? expected.root)) return yield* refused;
      const rootKey = yield* directory(root);
      const entry = path.join(root, ".git");
      const type = yield* kind(entry);
      if (
        type === "absent" &&
        row.parentId === null &&
        row.repositoryId === null &&
        !admitted &&
        !inherited
      )
        return { status: "not-git" as const };
      if (type !== "File" && type !== "Directory") return yield* refused;
      const admin = type === "File" ? yield* pointer(entry, "gitdir: ") : entry;
      observed.admin = admin;
      const registrations = path.dirname(admin);
      const linked = type === "File" && path.basename(registrations) === "worktrees";
      const common = linked ? path.dirname(registrations) : admin;
      observed.common = common;
      if (admitted && (admitted.admin !== admin || admitted.common !== common))
        return yield* refused;
      if (!admitted && row.state === "bound" && (row.admin !== admin || row.common !== common))
        return yield* refused;
      if (inherited && (!linked || common !== inherited.common)) return yield* refused;
      if (type === "File" && !admitted && !inherited && row.state !== "bound")
        return yield* refused;
      const adminKey = yield* directory(admin);
      const commonKey = linked ? yield* directory(common) : adminKey;
      if (inherited && inherited.commonKey !== commonKey) return yield* refused;
      const proof = { root, rootKey, admin, adminKey, common, commonKey };
      if (!admitted && row.state === "bound" && !matches(row, proof)) return yield* refused;
      if (
        linked &&
        ((yield* pointer(path.join(admin, "commondir"))) !== common ||
          (yield* pointer(path.join(admin, "gitdir"))) !== entry)
      )
        return yield* refused;
      if ((yield* kind(path.join(common, "commondir"))) !== "absent") return yield* refused;
      if (row.state !== "bound" || admitted) {
        if (!(yield* openMediaFile(path.join(admin, "HEAD"), { guard }))) return yield* refused;
        yield* directory(path.join(common, "objects"));
        yield* directory(path.join(common, "refs"));
      }
      return { status: "verified" as const, ...proof };
    });
    return yield* check.pipe(Effect.scoped, Effect.orElseSucceed(unavailable));
  });

  const store = Effect.fn("GitCheckoutBinding.store")(function* (row: Binding, proof: Proof) {
    yield* sql`INSERT INTO git_repository_bindings(path, identity) VALUES (${proof.common}, ${proof.commonKey})
      ON CONFLICT(path, identity) DO NOTHING`;
    const [repo] = yield* sql<{ id: number }>`SELECT id FROM git_repository_bindings
      WHERE path = ${proof.common} AND identity = ${proof.commonKey}`;
    yield* sql`UPDATE git_checkout_bindings SET state = 'bound', root = ${proof.root}, root_key = ${proof.rootKey},
      admin = ${proof.admin}, admin_key = ${proof.adminKey}, repository_id = ${repo!.id}, generation = generation + 1
      WHERE id = ${row.id}`;
    return {
      ...proof,
      status: "verified" as const,
      checkoutId: row.id,
      repositoryId: repo!.id,
      generation: row.generation + 1,
    };
  });
  const check = Effect.fn("GitCheckoutBinding.check")(function* (
    row: Binding,
    admit: boolean,
    inherited?: { common: string; commonKey: string },
    confirmation?: ProjectCheckoutConfirmation,
  ) {
    const result = yield* inspect(row, confirmation, inherited);
    if (result.status === "needs-verification") return result;
    if (result.status === "verified" && row.repositoryId !== null && matches(row, result)) {
      return {
        ...result,
        checkoutId: row.id,
        repositoryId: row.repositoryId,
        generation: row.generation,
      };
    }
    if (admit || row.state === "legacy") {
      if (result.status === "verified") return yield* store(row, result);
      yield* sql`UPDATE git_checkout_bindings SET state = 'plain' WHERE id = ${row.id}`;
    }
    if (result.status === "not-git") return result;
    return {
      status: "needs-verification" as const,
      expected: { root: row.path, admin: row.admin, common: row.common },
      observed: { root: result.root, admin: result.admin, common: result.common },
    };
  });
  const verify = Effect.fn("GitCheckoutBinding.verify")(function* (
    projectId: ProjectId,
    registered: string,
  ) {
    const row = (yield* rows(registered).pipe(NodeSqliteClient.readOnly)).find(
      (candidate) => candidate.projectId === projectId,
    );
    if (!row) return unregistered(registered);
    // Only the first adoption writes. A warm status read never takes the writer lock.
    if (row.state !== "legacy") {
      const result = yield* check(row, false);
      if (result.status !== "verified") return result;
      const current =
        yield* sql`SELECT 1 FROM git_checkout_bindings WHERE id = ${row.id} AND generation = ${row.generation}`.pipe(
          NodeSqliteClient.readOnly,
        );
      return current.length ? result : unregistered(registered);
    }
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const current = (yield* rows(registered)).find((candidate) => candidate.id === row.id);
        if (current) return yield* check(current, false);
        return unregistered(registered);
      }),
    );
  });
  const registerProject = Effect.fn("GitCheckoutBinding.registerProject")(function* (
    projectId: ProjectId,
    roots: ReadonlyArray<string>,
    human: boolean,
    retired: ReadonlyArray<string> | "all" | "moved" = [],
  ) {
    if (retired === "all")
      yield* sql`DELETE FROM git_checkout_bindings WHERE project_id = ${projectId}`;
    else if (retired === "moved")
      yield* sql`DELETE FROM git_checkout_bindings WHERE project_id = ${projectId}
      AND parent_id IS NULL AND path NOT IN ${sql.in(roots)}`;
    else if (retired.length)
      yield* sql`DELETE FROM git_checkout_bindings WHERE project_id = ${projectId}
      AND parent_id IS NULL AND path IN ${sql.in(retired)}`;
    for (const root of roots) {
      const inserted = yield* sql`INSERT INTO git_checkout_bindings(project_id, path, state)
        VALUES (${projectId}, ${root}, 'pending') ON CONFLICT(project_id, path) DO NOTHING RETURNING id`;
      if (human && inserted.length) {
        const row = (yield* rows(root)).find((entry) => entry.projectId === projectId)!;
        yield* check(row, true);
      }
    }
  }, sql.withTransaction);
  const recordCreated = Effect.fn("GitCheckoutBinding.recordCreated")(function* (
    parent: string,
    child: string,
  ) {
    for (const source of yield* rows(parent)) {
      const proof = yield* check(source, false);
      if (proof.status !== "verified") continue;
      const inserted =
        yield* sql`INSERT INTO git_checkout_bindings(project_id, path, state, parent_id)
        VALUES (${source.projectId}, ${child}, 'pending', ${source.id})
        ON CONFLICT(project_id, path) DO NOTHING RETURNING id`;
      if (inserted.length) {
        const row = (yield* rows(child)).find((entry) => entry.projectId === source.projectId)!;
        yield* check(row, true, proof);
      }
    }
  }, sql.withTransaction);
  const prepareRetirement = Effect.fn("GitCheckoutBinding.prepareRetirement")(function* (
    parent: string,
    child: string,
  ) {
    const parents = new Set((yield* rows(parent)).map((row) => row.id));
    const ids = [];
    for (const row of yield* rows(child)) {
      if (
        row.parentId !== null &&
        parents.has(row.parentId) &&
        (yield* check(row, false)).status === "verified"
      )
        ids.push(row.id);
    }
    return ids.length
      ? sql`DELETE FROM git_checkout_bindings WHERE parent_id IS NOT NULL AND id IN ${sql.in(ids)}`.pipe(
          Effect.asVoid,
        )
      : Effect.void;
  });
  const confirm = Effect.fn("GitCheckoutBinding.confirm")(function* (
    projectId: ProjectId,
    registered: string,
    locations: ProjectCheckoutConfirmation,
  ) {
    const row = (yield* rows(registered)).find(
      (candidate) => candidate.projectId === projectId && candidate.parentId === null,
    );
    if (!row) return unregistered(registered);
    return yield* check(row, true, undefined, locations);
  }, sql.withTransaction);
  return { registerProject, recordCreated, prepareRetirement, confirm, verify };
});

export class GitCheckoutBinding extends Context.Service<
  GitCheckoutBinding,
  Effect.Success<typeof make>
>()("t3/vcs/GitCheckoutBinding") {}
export const layer = Layer.effect(GitCheckoutBinding, make);
