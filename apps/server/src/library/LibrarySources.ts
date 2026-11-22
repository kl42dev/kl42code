// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import {
  checkLibraryFileNamespace,
  isGithubRefName,
  isPortablePackagePath,
  isPortablePathSegment,
  LibraryGithubSource as LibraryGithubSourceSchema,
  type LibraryGithubSource as LibraryGithubSourceRecord,
} from "@t3tools/contracts/library";
import {
  LIBRARY_PORTABLE_MAX_DECODED_BYTES,
  LIBRARY_PORTABLE_MAX_FILES,
  isForbiddenPortableName,
} from "@t3tools/contracts/libraryPortable";
import * as LibraryRpc from "@t3tools/contracts/libraryRpc";
import type {
  LibraryGithubSourceRequest,
  LibrarySourceImportInput,
  LibrarySourceInspectionView,
} from "@t3tools/contracts/librarySource";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { wireError } from "./LibraryManagement.ts";
import * as PackageLibrary from "./PackageLibrary.ts";
import { inferLibraryPackage, sourceCompatibility } from "./librarySourceInference.ts";

// Imports one exact public GitHub subtree. Only two fixed origins are ever contacted, with no
// credentials, cookies or redirects; git and the user's git configuration are never used. The
// listing is checked before any content is downloaded, and every blob is verified against the
// commit's tree before it can become part of a revision.

export class LibraryGithubSourceError extends Schema.TaggedError<LibraryGithubSourceError>()(
  "LibraryGithubSourceError",
  {
    reason: Schema.Literals([
      "url-invalid",
      "ref-not-found",
      "ref-ambiguous",
      "path-not-found",
      "layout-mismatch",
      "source-limit",
      "source-unreachable",
      "rate-limited",
      "source-invalid",
    ]),
  },
) {
  override get message(): string {
    return `GitHub source rejected: ${this.reason}.`;
  }
}

export interface LibraryGithubRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly maxBytes: number;
}

export interface LibraryGithubResponse {
  readonly status: number;
  readonly rateLimited: boolean;
  /** Empty unless the status is 200. */
  readonly body: Uint8Array;
}

/** The only network seam. A body larger than `maxBytes` fails with `source-limit`. */
export class LibraryGithubTransport extends Context.Service<
  LibraryGithubTransport,
  {
    readonly get: (
      request: LibraryGithubRequest,
    ) => Effect.Effect<LibraryGithubResponse, LibraryGithubSourceError>;
  }
>()("t3/library/LibrarySources/LibraryGithubTransport") {}

export const GITHUB_API_ORIGIN = "https://api.github.com";
export const GITHUB_RAW_ORIGIN = "https://raw.githubusercontent.com";
const ALLOWED_ORIGINS = new Set([GITHUB_API_ORIGIN, GITHUB_RAW_ORIGIN]);

const LIMITS = {
  // Imported revisions stay transferable; the generated manifest needs one slot and headroom.
  files: LIBRARY_PORTABLE_MAX_FILES - 1,
  totalBytes: LIBRARY_PORTABLE_MAX_DECODED_BYTES - 512 * 1024,
  treeResponseBytes: 8 * 1024 * 1024,
  // Slash-containing refs are tried split by split; longer refs need a commit SHA instead.
  refCandidates: 4,
  downloads: 8,
} as const;

// Byte caps do not bound a connection that stalls. One request covers its headers and body; the
// operation covers ref resolution, listing and every download, but never the store commit.
export const REQUEST_TIMEOUT = Duration.seconds(60);
export const OPERATION_TIMEOUT = Duration.minutes(5);

const fail = (reason: LibraryGithubSourceError["reason"]) =>
  Effect.fail(new LibraryGithubSourceError({ reason }));

export const layerTransport = Layer.effect(
  LibraryGithubTransport,
  Effect.gen(function* () {
    // Scoped: closing the exchange aborts it, so unread error bodies are released, not left to GC.
    const client = HttpClient.withScope(yield* HttpClient.HttpClient);
    const unreachable = () => new LibraryGithubSourceError({ reason: "source-unreachable" });
    return LibraryGithubTransport.of({
      get: Effect.fn("LibraryGithubTransport.get")(
        function* (request) {
          if (!ALLOWED_ORIGINS.has(new URL(request.url).origin)) return yield* fail("url-invalid");
          const response = yield* client
            .execute(HttpClientRequest.get(request.url, { headers: request.headers }))
            .pipe(
              // A redirect would leave the two fixed origins; cookies and credentials never apply.
              Effect.provideService(FetchHttpClient.RequestInit, {
                redirect: "manual",
                credentials: "omit",
              }),
              Effect.mapError(unreachable),
            );
          const rateLimited =
            response.status === 429 ||
            (response.status === 403 && response.headers["x-ratelimit-remaining"] === "0");
          if (response.status !== 200) {
            return { status: response.status, rateLimited, body: new Uint8Array() };
          }
          const chunks: Array<Uint8Array> = [];
          let length = 0;
          let exceeded = false;
          yield* Stream.runForEachWhile(response.stream, (chunk) =>
            Effect.sync(() => {
              length += chunk.byteLength;
              exceeded = length > request.maxBytes;
              if (!exceeded) chunks.push(chunk);
              return !exceeded;
            }),
          ).pipe(Effect.mapError(unreachable));
          if (exceeded) return yield* fail("source-limit");
          return { status: 200, rateLimited, body: Buffer.concat(chunks) };
        },
        Effect.scoped,
        Effect.timeoutOrElse({
          duration: REQUEST_TIMEOUT,
          orElse: () => Effect.fail(unreachable()),
        }),
      ),
    });
  }),
);

const HEX_COMMIT = /^[0-9a-f]{40}$/;
// Raw dot segments are resolved away by URL parsing, so they are rejected before it.
const DOT_SEGMENT = /\/(?:\.|%2e){1,2}(?:\/|$|\?|#)/i;
const isOwner = Schema.is(LibraryGithubSourceSchema.fields.owner);
const isRepo = Schema.is(LibraryGithubSourceSchema.fields.repo);
const decodeSource = Schema.decodeUnknownOption(LibraryGithubSourceSchema);

interface RefCandidate {
  readonly ref: string;
  readonly path: string;
}

/** Parses `https://github.com/<owner>/<repo>/tree/<ref>[/<path>]` into ref/path candidates. */
function parseGithubTreeUrl(raw: string): {
  readonly owner: string;
  readonly repo: string;
  readonly candidates: ReadonlyArray<RefCandidate>;
} | null {
  if (raw.includes("\\") || DOT_SEGMENT.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== "github.com" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    return null;
  }
  const encoded = url.pathname.split("/").slice(1);
  if (encoded.at(-1) === "") encoded.pop();
  const segments: Array<string> = [];
  for (const segment of encoded) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (decoded === "" || decoded.includes("/")) return null;
    segments.push(decoded);
  }
  const [owner, repo, kind, ...rest] = segments;
  if (owner === undefined || repo === undefined || kind !== "tree" || rest.length === 0)
    return null;
  if (!isOwner(owner) || !isRepo(repo)) return null;
  const pathOf = (parts: ReadonlyArray<string>) =>
    parts.every(isPortablePathSegment) ? parts.join("/") : null;
  if (HEX_COMMIT.test(rest[0]!)) {
    const path = pathOf(rest.slice(1));
    return path === null ? null : { owner, repo, candidates: [{ ref: rest[0]!, path }] };
  }
  const candidates: Array<RefCandidate> = [];
  for (let split = 1; split <= Math.min(rest.length, LIMITS.refCandidates); split += 1) {
    const ref = rest.slice(0, split).join("/");
    const path = pathOf(rest.slice(split));
    if (isGithubRefName(ref) && path !== null) candidates.push({ ref, path });
  }
  return candidates.length === 0 ? null : { owner, repo, candidates };
}

const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

const GithubTree = Schema.Struct({
  truncated: Schema.Boolean,
  tree: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      mode: Schema.String,
      type: Schema.String,
      sha: Schema.String,
      size: Schema.optionalKey(Schema.Number),
    }),
  ),
});
const decodeTree = Schema.decodeUnknownOption(Schema.fromJsonString(GithubTree));
const utf8 = new TextDecoder("utf-8", { fatal: true });
const decodeTreeBytes = (bytes: Uint8Array) => {
  try {
    return decodeTree(utf8.decode(bytes));
  } catch {
    return Option.none();
  }
};

const gitBlobSha = (bytes: Uint8Array) =>
  NodeCrypto.createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");

interface ListedFile {
  readonly path: string;
  readonly sha: string;
  readonly size: number;
  readonly executable: boolean;
}

type ResolveSourceInput =
  | {
      readonly kind: "url";
      readonly url: string;
      readonly layout: LibraryGithubSourceRecord["layout"];
    }
  | { readonly kind: "exact"; readonly source: LibraryGithubSourceRecord };

const isOperationError = Schema.is(LibraryRpc.LibraryOperationError);
const toWire = (error: { readonly _tag: string; readonly reason?: unknown }) => {
  if (isOperationError(error)) return error;
  if (error._tag === "LibraryGithubSourceError") {
    const reason = (error as LibraryGithubSourceError).reason;
    return new LibraryRpc.LibraryOperationError({ reason });
  }
  if (error._tag === "LibraryPortableInvalidError") {
    return new LibraryRpc.LibraryOperationError({
      reason: error.reason === "limit" ? "source-limit" : "source-invalid",
    });
  }
  return wireError(error);
};

export class LibrarySources extends Context.Service<
  LibrarySources,
  {
    readonly inspect: (input: {
      readonly source: LibraryGithubSourceRequest;
    }) => Effect.Effect<LibrarySourceInspectionView, LibraryRpc.LibraryOperationError>;
    readonly import: (
      input: LibrarySourceImportInput,
    ) => Effect.Effect<LibraryRpc.LibraryImportView, LibraryRpc.LibraryOperationError>;
  }
>()("t3/library/LibrarySources") {}

const make = Effect.gen(function* () {
  const transport = yield* LibraryGithubTransport;
  const library = yield* PackageLibrary.PackageLibrary;

  const get = (url: string, accept: string, maxBytes: number) =>
    transport.get({
      url,
      headers: {
        accept,
        "user-agent": "t3code-library",
        "x-github-api-version": "2022-11-28",
      },
      maxBytes,
    });
  const unexpected = (response: LibraryGithubResponse) =>
    fail(response.rateLimited ? "rate-limited" : "source-unreachable");

  const resolveRef = Effect.fn("LibrarySources.resolveRef")(function* (
    owner: string,
    repo: string,
    ref: string,
  ) {
    if (HEX_COMMIT.test(ref)) return Option.some(ref);
    const response = yield* get(
      `${GITHUB_API_ORIGIN}/repos/${owner}/${repo}/commits/${encodePath(ref)}`,
      "application/vnd.github.sha",
      128,
    );
    if (response.status === 404 || response.status === 422) return Option.none<string>();
    if (response.status !== 200) return yield* unexpected(response);
    const commit = new TextDecoder().decode(response.body).trim();
    if (!HEX_COMMIT.test(commit)) return yield* fail("source-invalid");
    return Option.some(commit);
  });

  const getTree = Effect.fn("LibrarySources.getTree")(function* (
    owner: string,
    repo: string,
    sha: string,
    recursive: boolean,
  ) {
    const response = yield* get(
      `${GITHUB_API_ORIGIN}/repos/${owner}/${repo}/git/trees/${sha}${recursive ? "?recursive=1" : ""}`,
      "application/vnd.github+json",
      LIMITS.treeResponseBytes,
    );
    if (response.status === 404 || response.status === 422) return Option.none();
    if (response.status !== 200) return yield* unexpected(response);
    const tree = decodeTreeBytes(response.body);
    if (Option.isNone(tree)) return yield* fail("source-invalid");
    return tree;
  });

  // The listing is complete and within limits before a single blob is requested.
  const listSubtree = Effect.fn("LibrarySources.listSubtree")(function* (
    source: Pick<LibraryGithubSourceRecord, "owner" | "repo" | "commit" | "path">,
  ) {
    let treeSha = source.commit;
    for (const segment of source.path === "" ? [] : source.path.split("/")) {
      const level = yield* getTree(source.owner, source.repo, treeSha, false);
      if (Option.isNone(level)) {
        return yield* fail(treeSha === source.commit ? "ref-not-found" : "path-not-found");
      }
      // A truncated level may omit the folder; report the limit rather than a missing path.
      if (level.value.truncated) return yield* fail("source-limit");
      const entry = level.value.tree.find((candidate) => candidate.path === segment);
      if (entry === undefined || entry.type !== "tree" || !/^[0-9a-f]{40}$/.test(entry.sha)) {
        return yield* fail("path-not-found");
      }
      treeSha = entry.sha;
    }
    const listing = yield* getTree(source.owner, source.repo, treeSha, true);
    if (Option.isNone(listing)) {
      return yield* fail(treeSha === source.commit ? "ref-not-found" : "path-not-found");
    }
    if (listing.value.truncated) return yield* fail("source-limit");

    const files: Array<ListedFile> = [];
    const excluded: Array<string> = [];
    const gitlinks: Array<string> = [];
    let totalBytes = 0;
    for (const entry of listing.value.tree) {
      if (!isPortablePackagePath(entry.path)) return yield* fail("source-invalid");
      if (entry.type === "tree") continue;
      if (entry.type === "commit" && entry.mode === "160000") {
        gitlinks.push(entry.path);
        excluded.push(entry.path);
        continue;
      }
      // Symlinks (120000) and anything else that is not a regular blob are never trusted.
      if (entry.type !== "blob" || (entry.mode !== "100644" && entry.mode !== "100755")) {
        return yield* fail("source-invalid");
      }
      if (entry.path.split("/").at(-1)!.toLowerCase() === ".ds_store") {
        excluded.push(entry.path);
        continue;
      }
      if (entry.path.split("/").some(isForbiddenPortableName)) return yield* fail("source-invalid");
      const size = entry.size;
      if (
        size === undefined ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        !/^[0-9a-f]{40}$/.test(entry.sha)
      ) {
        return yield* fail("source-invalid");
      }
      totalBytes += size;
      if (files.length >= LIMITS.files || totalBytes > LIMITS.totalBytes) {
        return yield* fail("source-limit");
      }
      files.push({ path: entry.path, sha: entry.sha, size, executable: entry.mode === "100755" });
    }
    // Case-folded collisions would be rejected before storage anyway; refuse them before downloads.
    if (checkLibraryFileNamespace(files) !== null) return yield* fail("source-invalid");
    return { files, excluded, gitlinks };
  });

  const download = Effect.fn("LibrarySources.download")(function* (
    source: Pick<LibraryGithubSourceRecord, "owner" | "repo" | "commit" | "path">,
    files: ReadonlyArray<ListedFile>,
  ) {
    return yield* Effect.forEach(
      files,
      // Untraced: one per file inside the download span.
      Effect.fnUntraced(function* (file: ListedFile) {
        const fullPath = source.path === "" ? file.path : `${source.path}/${file.path}`;
        const response = yield* get(
          `${GITHUB_RAW_ORIGIN}/${source.owner}/${source.repo}/${source.commit}/${encodePath(fullPath)}`,
          "application/octet-stream",
          file.size + 1,
        );
        if (response.status !== 200) return yield* unexpected(response);
        if (response.body.byteLength !== file.size || gitBlobSha(response.body) !== file.sha) {
          return yield* fail("source-invalid");
        }
        return { path: file.path, bytes: response.body, executable: file.executable };
      }),
      { concurrency: LIMITS.downloads },
    );
  });

  const resolveSource = Effect.fn("LibrarySources.resolveSource")(function* (
    input: ResolveSourceInput,
  ) {
    if (input.kind === "exact") {
      // The inspected commit is imported only while the named ref still points at it.
      const current = yield* resolveRef(input.source.owner, input.source.repo, input.source.ref);
      if (Option.isNone(current) || current.value !== input.source.commit) {
        return yield* new LibraryRpc.LibraryOperationError({ reason: "source-changed" });
      }
      return input.source;
    }
    const parsed = parseGithubTreeUrl(input.url);
    if (parsed === null) return yield* fail("url-invalid");
    const resolved: Array<LibraryGithubSourceRecord> = [];
    for (const candidate of parsed.candidates) {
      const commit = yield* resolveRef(parsed.owner, parsed.repo, candidate.ref);
      if (Option.isNone(commit)) continue;
      const source = decodeSource({
        kind: "github",
        owner: parsed.owner,
        repo: parsed.repo,
        ref: candidate.ref,
        commit: commit.value,
        path: candidate.path,
        layout: input.layout,
      });
      if (Option.isSome(source)) resolved.push(source.value);
    }
    if (resolved.length === 0) return yield* fail("ref-not-found");
    if (resolved.length > 1) return yield* fail("ref-ambiguous");
    return resolved[0]!;
  });

  const fetchPackage = Effect.fn("LibrarySources.fetchPackage")(function* (
    input: ResolveSourceInput,
  ) {
    const { source, listing, entries } = yield* Effect.gen(function* () {
      const source = yield* resolveSource(input);
      const listing = yield* listSubtree(source);
      return { source, listing, entries: yield* download(source, listing.files) };
    }).pipe(
      Effect.timeoutOrElse({
        duration: OPERATION_TIMEOUT,
        orElse: () => fail("source-unreachable"),
      }),
    );
    const inferred = inferLibraryPackage({
      entries,
      layout: source.layout,
      fallbackName: source.path === "" ? source.repo : source.path.split("/").at(-1)!,
    });
    if (!inferred.ok) {
      return yield* fail(
        inferred.reason === "layout-mismatch"
          ? "layout-mismatch"
          : inferred.reason === "too-many"
            ? "source-limit"
            : "source-invalid",
      );
    }
    const notices =
      listing.gitlinks.length === 0
        ? inferred.notices
        : [
            ...inferred.notices,
            {
              code: "gitlinks-skipped" as const,
              paths: listing.gitlinks.slice(0, 64),
              count: listing.gitlinks.length,
            },
          ];
    return { source, excluded: listing.excluded, inferred: { ...inferred, notices } };
  });

  return LibrarySources.of({
    inspect: Effect.fn("LibrarySources.inspect")(function* ({ source: request }) {
      const { source, excluded, inferred } = yield* fetchPackage({
        kind: "url",
        url: request.url,
        layout: request.layout,
      });
      const inspection = yield* library.inspectFiles({ files: inferred.files });
      const revision = inspection.revision;
      return {
        summary: {
          packageId: revision.packageId,
          revisionId: revision.revisionId,
          name: revision.manifest.name ?? null,
          version: revision.manifest.version ?? null,
          componentCount: revision.components.length,
          fileCount: revision.files.length,
          totalBytes: inspection.totalBytes,
          importedAt: null,
        },
        components: revision.components,
        files: revision.files,
        excluded,
        alreadyImported: inspection.alreadyImported,
        sameVersionRevisions: inspection.sameVersionRevisions,
        source,
        manifest: inferred.manifest,
        notices: inferred.notices,
        compatibility: sourceCompatibility(revision, inferred.files),
      } satisfies LibrarySourceInspectionView;
    }, Effect.mapError(toWire)),
    import: Effect.fn("LibrarySources.import")(function* (input) {
      const { source, inferred } = yield* fetchPackage({ kind: "exact", source: input.source });
      const result = yield* library.importFiles({
        files: inferred.files,
        expectedRevisionId: input.expectedRevisionId,
        source,
      });
      const { summary, revision } = yield* library.getRevision(result.revision);
      return {
        summary,
        components: revision.components,
        repairedFileCount: result.repairedPaths.length,
      };
    }, Effect.mapError(toWire)),
  });
});

export const layer = Layer.effect(LibrarySources, make);
