import { SourceControlProviderKind } from "@t3tools/contracts";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import {
  GitCommandError,
  SourceControlProviderError,
  type SourceControlCloneRepositoryInput,
  type SourceControlPublishRepositoryInput,
} from "@t3tools/contracts";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "../config.ts";
import type { GitCloneProgressLine } from "../project/gitCloneProgress.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "./SourceControlRepositoryService.ts";

const CLONE_URLS = {
  nameWithOwner: "octocat/t3code",
  url: "https://github.com/octocat/t3code",
  sshUrl: "git@github.com:octocat/t3code.git",
};

function makeProvider(
  overrides: Partial<SourceControlProvider.SourceControlProvider["Service"]> = {},
): SourceControlProvider.SourceControlProvider["Service"] {
  const unsupported = (operation: string) =>
    Effect.die(`unexpected provider operation ${operation}`) as Effect.Effect<
      never,
      SourceControlProviderError
    >;

  return {
    kind: SourceControlProviderKind.make("github"),
    listChangeRequests: () => unsupported("listChangeRequests"),
    getChangeRequest: () => unsupported("getChangeRequest"),
    createChangeRequest: () => unsupported("createChangeRequest"),
    getRepositoryCloneUrls: () => Effect.succeed(CLONE_URLS),
    createRepository: () => Effect.succeed(CLONE_URLS),
    getDefaultBranch: () => Effect.succeed(null),
    checkoutChangeRequest: () => unsupported("checkoutChangeRequest"),
    ...overrides,
  };
}

function processOutput(): GitVcsDriver.ExecuteGitResult {
  return {
    exitCode: ChildProcessSpawner.ExitCode(0),
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
  };
}

const gitOutput = (args: ReadonlyArray<string>) =>
  args[1] === "get-url"
    ? { ...processOutput(), stdout: `${CLONE_URLS.sshUrl}\n` }
    : processOutput();

const CHECKOUT: GitVcsDriver.GitRemoteStatusDetails = {
  isRepo: true,
  hasPrimaryRemote: false,
  defaultBranch: null,
  isDefaultBranch: false,
  branch: "feature/remote-v1",
  upstreamRef: null,
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
};

function layer(input: {
  readonly provider?: SourceControlProvider.SourceControlProvider["Service"];
  readonly git?: Partial<GitVcsDriver.GitVcsDriver["Service"]>;
  readonly fileSystem?: FileSystem.FileSystem;
}) {
  const layerService = SourceControlRepositoryService.layer.pipe(
    Layer.provide(
      Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
        resolveLink: () => undefined,
        get: () => Effect.succeed(input.provider ?? makeProvider()),
      }),
    ),
    Layer.provide(
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        execute: (command) => Effect.succeed(gitOutput(command.args)),
        executeExplicit:
          input.git?.execute ?? ((command) => Effect.succeed(gitOutput(command.args))),
        statusDetailsRemote: () => Effect.succeed(CHECKOUT),
        readConfigValue: () => Effect.succeed(null),
        resolvePushTarget: (_cwd, { branch, remoteName }) =>
          Effect.succeed({
            remoteName: remoteName ?? "origin",
            branchName: branch,
            viaPushRemote: false,
          }),
        invalidateRefs: () => Effect.void,
        ensureRemote: () => Effect.succeed("origin"),
        pushCurrentBranch: () =>
          Effect.succeed({
            status: "pushed" as const,
            branch: "feature/remote-v1",
            upstreamBranch: "origin/feature/remote-v1",
            setUpstream: true,
          }),
        pushCurrentBranchExplicit:
          input.git?.pushCurrentBranch ??
          (() =>
            Effect.succeed({
              status: "pushed" as const,
              branch: "feature/remote-v1",
              upstreamBranch: "origin/feature/remote-v1",
              setUpstream: true,
            })),
        ...input.git,
      }),
    ),
    Layer.provide(
      ServerConfig.layerTest(
        process.cwd(),
        input.fileSystem ? "/tmp/t3-source-control-repos" : { prefix: "t3-source-control-repos-" },
      ),
    ),
  );

  return input.fileSystem
    ? layerService.pipe(
        Layer.provide(Layer.succeed(FileSystem.FileSystem, input.fileSystem)),
        Layer.provideMerge(NodePath.layer),
      )
    : layerService.pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
}

const lookupFailingWith = (cause: unknown, detail: string) =>
  Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    return yield* service
      .lookupRepository({ provider: SourceControlProviderKind.make("bitbucket"), repository: "x" })
      .pipe(Effect.flip);
  }).pipe(
    Effect.provide(
      layer({
        provider: makeProvider({
          getRepositoryCloneUrls: (input) =>
            Effect.fail(
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("bitbucket"),
                operation: "getRepositoryCloneUrls",
                cwd: input.cwd,
                detail,
                cause,
              }),
            ),
        }),
      }),
    ),
  );

it.effect("tells the user a host's fixed explanation of a failed repository lookup", () =>
  Effect.gen(function* () {
    const error = yield* lookupFailingWith(
      { userFacingDetail: "Repositories are named workspace/repository." },
      "Repositories are named workspace/repository.",
    );
    assert.strictEqual(error.detail, "Repositories are named workspace/repository.");
  }),
);

it.effect("keeps a host's raw response text out of a failed repository lookup", () =>
  Effect.gen(function* () {
    const error = yield* lookupFailingWith(
      new Error("upstream"),
      "<html>internal token=abc</html>",
    );
    assert.strictEqual(error.detail, "The source control operation could not be completed.");
  }),
);

it.effect("clones a looked-up repository after creating missing parent directories", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const temporaryDirectory = yield* fs.makeTempDirectoryScoped({
      prefix: "t3-source-control-clone-parent-",
    });
    const parent = path.join(temporaryDirectory, "missing", "nested");
    const destinationPath = path.join(parent, "t3code");
    const cloneCalls: Array<{ cwd: string; args: ReadonlyArray<string> }> = [];

    yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const result = yield* service.cloneRepository({
        provider: SourceControlProviderKind.make("github"),
        repository: "octocat/t3code",
        destinationPath,
        protocol: "https",
      });

      assert.deepStrictEqual(result, {
        cwd: destinationPath,
        remoteUrl: CLONE_URLS.url,
        repository: { provider: SourceControlProviderKind.make("github"), ...CLONE_URLS },
      });
      assert.deepStrictEqual(cloneCalls, [
        {
          cwd: parent,
          args: ["clone", "--progress", "--", CLONE_URLS.url, "t3code"],
        },
      ]);
    }).pipe(
      Effect.provide(
        layer({
          git: {
            execute: (input) =>
              Effect.gen(function* () {
                assert.isTrue(yield* fs.exists(parent).pipe(Effect.orDie));
                cloneCalls.push({ cwd: input.cwd, args: input.args });
                return processOutput();
              }),
          },
        }),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each(["--bare", "source.git"])(
  "clones a local repository named %s as a working tree",
  (repositoryName) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-clone-options-" });
      yield* git.execute({
        operation: "test.init",
        cwd: parent,
        args: ["init", "--bare", path.join(parent, repositoryName)],
      });
      const destinationPath = path.join(parent, "checkout");
      yield* Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        const result = yield* service.cloneRepository({
          remoteUrl: repositoryName,
          destinationPath,
        });
        assert.strictEqual(result.cwd, destinationPath);
        assert.isTrue(yield* fs.exists(path.join(destinationPath, ".git")));
      }).pipe(Effect.provide(layer({ git })));
    }).pipe(
      Effect.provide(
        GitVcsDriver.layer.pipe(
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "t3-clone-options-config-",
            }),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

it.effect.each([
  { readsWhen: "before git creates the repository", readBeforeInit: true },
  { readsWhen: "while HEAD is unborn", readBeforeInit: false },
])("lists the cloned branches after a ref list was read $readsWhen", ({ readBeforeInit }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-clone-refs-" });
    const source = path.join(parent, "source");
    const destinationPath = path.join(parent, "checkout");
    const run = (cwd: string, args: ReadonlyArray<string>) =>
      git.execute({ operation: "test.git", cwd, args });
    yield* run(parent, ["init", "--initial-branch=staging", source]);
    yield* run(source, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "init",
    ]);
    const refNames = git
      .listRefs({ cwd: destinationPath })
      .pipe(Effect.map((result) => result.refs.map((ref) => ref.name)));
    let duringClone: ReadonlyArray<string> | null = null;
    // Stands in for git clone so the read lands at a chosen point inside it.
    const cloneInTwoSteps = Effect.gen(function* () {
      yield* fs.makeDirectory(destinationPath).pipe(Effect.orDie);
      if (readBeforeInit) duringClone = yield* refNames;
      yield* run(parent, ["init", "--initial-branch=staging", destinationPath]);
      if (!readBeforeInit) duringClone = yield* refNames;
      return yield* run(destinationPath, ["pull", source, "staging"]);
    });
    yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      yield* service.cloneRepository({ remoteUrl: source, destinationPath });
    }).pipe(
      Effect.provide(
        layer({
          git: {
            ...git,
            execute: (input) => (input.args[0] === "clone" ? cloneInTwoSteps : git.execute(input)),
          },
        }),
      ),
    );

    assert.deepStrictEqual(duringClone, []);
    assert.deepStrictEqual(yield* refNames, ["staging"]);
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), {
            prefix: "t3-clone-refs-config-",
          }),
        ),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("reports clone progress from git's stderr and keeps its error text on failure", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({
      prefix: "t3-source-control-clone-progress-",
    });
    const destinationPath = path.join(parent, "t3code");
    const progress: Array<{ stage: string; percent: number | null; detail: string | null }> = [];

    const stderrLines = [
      "Cloning into 't3code'...",
      "remote: Enumerating objects: 10, done.",
      "Receiving objects:  40% (4/10), 1.00 MiB | 2.00 MiB/s",
      "Receiving objects: 100% (10/10), 2.50 MiB | 2.00 MiB/s, done.",
      "fatal: early EOF",
      "fatal: unable to access 'https://user:s3c@ret@github.com/octocat/t3code.git/': could not resolve host",
    ];
    const error = yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      return yield* Effect.flip(
        service.cloneRepository(
          { remoteUrl: CLONE_URLS.sshUrl, destinationPath },
          { onProgress: (line) => Effect.sync(() => void progress.push(line)) },
        ),
      );
    }).pipe(
      Effect.provide(
        layer({
          git: {
            execute: (input) =>
              Effect.gen(function* () {
                for (const line of stderrLines) {
                  yield* input.progress?.onStderrLine?.(line) ?? Effect.void;
                }
                return yield* new GitCommandError({
                  operation: input.operation,
                  command: "git",
                  cwd: input.cwd,
                  detail: "Git command exited with a non-zero status.",
                  exitCode: 128,
                });
              }),
          },
        }),
      ),
    );

    assert.deepStrictEqual(progress, [
      { stage: "counting", percent: null, detail: null },
      { stage: "receiving", percent: 40, detail: "1.00 MiB | 2.00 MiB/s" },
      { stage: "receiving", percent: 100, detail: "2.50 MiB | 2.00 MiB/s" },
    ]);
    assert.strictEqual(
      error.detail,
      "fatal: early EOF fatal: unable to access 'https://github.com/octocat/t3code.git/': could not resolve host",
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("reports a Git LFS download as progress only while its partial files change", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-source-control-clone-lfs-" });
    const destinationPath = path.join(parent, "t3code");
    const incomplete = path.join(destinationPath, ".git", "lfs", "incomplete");
    const progress = yield* Queue.unbounded<GitCloneProgressLine>();
    const firstDownloading = yield* Deferred.make<void>();
    const firstLanded = yield* Deferred.make<void>();
    const secondDownloading = yield* Deferred.make<void>();
    const secondLanded = yield* Deferred.make<void>();
    const filtering = "Filtering content:  50% (1/2), 1.50 MiB | 1.00 MiB/s";

    const clone = yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      return yield* service.cloneRepository(
        { remoteUrl: CLONE_URLS.url, destinationPath },
        { onProgress: (line) => Queue.offer(progress, line), timeoutMs: null },
      );
    }).pipe(
      Effect.provide(
        layer({
          git: {
            execute: (input) =>
              Effect.gen(function* () {
                yield* (
                  input.progress?.onStderrLine?.("Updating files: 100% (3/3), done.") ?? Effect.void
                );
                yield* fs.makeDirectory(incomplete, { recursive: true });
                yield* fs.writeFile(path.join(incomplete, "a.part"), new Uint8Array(1536 * 1024));
                yield* Deferred.succeed(firstDownloading, undefined);
                yield* Deferred.await(firstLanded);
                yield* fs.remove(path.join(incomplete, "a.part"));
                yield* fs.writeFile(path.join(incomplete, "b.part"), new Uint8Array(512 * 1024));
                yield* input.progress?.onStderrLine?.(filtering) ?? Effect.void;
                yield* Deferred.succeed(secondDownloading, undefined);
                yield* Deferred.await(secondLanded);
                yield* fs.remove(path.join(incomplete, "b.part"));
                return processOutput();
              }).pipe(Effect.orDie),
          },
        }),
      ),
      Effect.forkChild,
    );

    yield* Deferred.await(firstDownloading);
    yield* TestClock.adjust("2 seconds");
    assert.deepStrictEqual(yield* Queue.takeN(progress, 2), [
      { stage: "checkout", percent: 100, detail: null },
      {
        stage: "checkout",
        percent: null,
        detail: "Downloading Git LFS objects: 1.5 MiB in progress",
      },
    ]);

    yield* Deferred.succeed(firstLanded, undefined);
    yield* Deferred.await(secondDownloading);
    yield* TestClock.adjust("2 seconds");
    assert.deepStrictEqual(yield* Queue.takeN(progress, 2), [
      { stage: "checkout", percent: 50, detail: "1.50 MiB | 1.00 MiB/s" },
      {
        stage: "checkout",
        percent: 50,
        detail: "Downloading Git LFS objects: 0.5 MiB in progress",
      },
    ]);

    // The second object stops growing: a transfer that really stalled must stay silent.
    yield* TestClock.adjust("2 seconds");
    yield* Deferred.succeed(secondLanded, undefined);
    yield* Fiber.join(clone);
    assert.strictEqual(yield* Queue.size(progress), 0);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("says a clone that ran out of time timed out, not git's last remote line", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({
      prefix: "t3-source-control-clone-timeout-",
    });
    const started = yield* Deferred.make<void>();
    const clone = yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      return yield* Effect.flip(
        service.cloneRepository({
          remoteUrl: CLONE_URLS.url,
          destinationPath: path.join(parent, "t3code"),
        }),
      );
    }).pipe(
      Effect.provide(
        layer({
          git: {
            // Like the real driver: the transfer outlives its deadline and git's last line is
            // a remote summary.
            execute: (input) =>
              Effect.gen(function* () {
                yield* (
                  input.progress?.onStderrLine?.(
                    "remote: Total 4 (delta 0), reused 0 (delta 0), pack-reused 0",
                  ) ?? Effect.void
                );
                yield* Deferred.succeed(started, undefined);
                return yield* Effect.never;
              }).pipe(
                Effect.timeoutOrElse({
                  duration: input.timeoutMs ?? Infinity,
                  orElse: () =>
                    Effect.fail(
                      new GitCommandError({
                        operation: input.operation,
                        command: "git",
                        cwd: input.cwd,
                        detail: "Git command timed out.",
                      }),
                    ),
                }),
              ),
          },
        }),
      ),
      Effect.forkChild,
    );

    yield* Deferred.await(started);
    yield* TestClock.adjust("2 minutes");
    const error = yield* Fiber.join(clone);

    assert.match(error.detail, /timed out/i);
  }).pipe(Effect.provide(NodeServices.layer)),
);

function rejectingSsh(
  urls: Array<string>,
  httpsFails: boolean,
  reason: GitCommandError["reason"] = "authentication_failed",
) {
  return {
    execute: (input: GitVcsDriver.ExecuteGitInput) =>
      Effect.gen(function* () {
        const url = input.args.at(-2)!;
        urls.push(url);
        if (url.startsWith("https://") && !httpsFails) return processOutput();
        yield* (
          input.progress?.onStderrLine?.(
            url.startsWith("https://")
              ? "fatal: could not read Username for 'https://github.com': terminal prompts disabled"
              : "git@github.com: Permission denied (publickey).",
          ) ?? Effect.void
        );
        return yield* new GitCommandError({
          operation: input.operation,
          command: "git",
          cwd: input.cwd,
          reason,
          detail: "Git command exited with a non-zero status.",
        });
      }),
  } satisfies Partial<GitVcsDriver.GitVcsDriver["Service"]>;
}

const cloneInTemporaryDirectory = (
  git: Partial<GitVcsDriver.GitVcsDriver["Service"]>,
  input: Omit<SourceControlCloneRepositoryInput, "destinationPath">,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-clone-fallback-" })
      .pipe(Effect.orDie);
    return yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      return yield* service.cloneRepository({
        ...input,
        destinationPath: path.join(parent, "t3code"),
      });
    }).pipe(Effect.provide(layer({ git }).pipe(Layer.orDie)));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.effect("retries a clone over HTTPS when the SSH login is refused", () =>
  Effect.gen(function* () {
    const urls: Array<string> = [];
    const result = yield* cloneInTemporaryDirectory(rejectingSsh(urls, false), {
      remoteUrl: CLONE_URLS.sshUrl,
    });

    assert.deepStrictEqual(urls, [CLONE_URLS.sshUrl, "https://github.com/octocat/t3code.git"]);
    assert.strictEqual(result.remoteUrl, "https://github.com/octocat/t3code.git");
  }),
);

it.effect("reports both failures when the HTTPS retry fails too", () =>
  Effect.gen(function* () {
    const urls: Array<string> = [];
    const error = yield* Effect.flip(
      cloneInTemporaryDirectory(rejectingSsh(urls, true), { remoteUrl: CLONE_URLS.sshUrl }),
    );

    assert.strictEqual(urls.length, 2);
    assert.strictEqual(
      error.detail,
      "git@github.com: Permission denied (publickey). Cloning over HTTPS instead also failed: fatal: could not read Username for 'https://github.com': terminal prompts disabled",
    );
  }),
);

it.effect.each([
  "git@ssh.dev.azure.com:v3/Fabrikam/Project1/fab_repo",
  "ssh://user:pa@rt@ssh.dev.azure.com/v3/Fabrikam/Project1/fab_repo",
  "ssh://us%40er:pa%40ss@ssh.dev.azure.com/v3/Fabrikam/Project1/fab_repo",
])("retries Azure SSH URL %s using its HTTPS host and repository path", (remoteUrl) =>
  Effect.gen(function* () {
    const urls: Array<string> = [];
    const result = yield* cloneInTemporaryDirectory(rejectingSsh(urls, false), {
      remoteUrl,
    });

    assert.deepStrictEqual(urls, [
      remoteUrl,
      "https://dev.azure.com/Fabrikam/Project1/_git/fab_repo",
    ]);
    assert.strictEqual(result.remoteUrl, "https://dev.azure.com/Fabrikam/Project1/_git/fab_repo");
  }),
);

it.effect.each([
  ["the caller asked for SSH", "ssh", "authentication_failed"],
  ["git failed for another reason", undefined, "remote_unreachable"],
] as const)("does not retry over HTTPS when %s", ([, protocol, reason]) =>
  Effect.gen(function* () {
    const urls: Array<string> = [];
    yield* Effect.flip(
      cloneInTemporaryDirectory(rejectingSsh(urls, false, reason), {
        remoteUrl: CLONE_URLS.sshUrl,
        ...(protocol === undefined ? {} : { protocol }),
      }),
    );

    assert.deepStrictEqual(urls, [CLONE_URLS.sshUrl]);
  }),
);

it.effect.each([
  ["a plain token", "s3cret"],
  ["a token with an apostrophe", "s3'cret"],
  ["a token with a double quote", 's3"cret'],
  ["a host-only token with an at sign", "abc@secret"],
  ["an unquoted token with an apostrophe", "s3'cret", true],
  ["an unquoted token with a double quote", 's3"cret', true],
  ["an unquoted URL with an apostrophe in its path", "path-token", true],
] as const)("keeps %s in the query out of a failed clone's error text", ([, token, unquoted]) =>
  Effect.gen(function* () {
    const remote =
      token === "abc@secret"
        ? "https://github.com"
        : token === "path-token"
          ? "https://github.com/octocat/t3code's.git"
          : "https://github.com/octocat/t3code.git";
    const error = yield* Effect.flip(
      cloneInTemporaryDirectory(
        {
          execute: (input) =>
            Effect.gen(function* () {
              const cloneUrl = input.args.at(-2)!;
              // Git treats @ in a pathless URL's query as userinfo, losing the query delimiter.
              const diagnosticUrl =
                cloneUrl === "https://github.com?access_token=abc@secret"
                  ? "https://secret"
                  : cloneUrl;
              yield* (
                input.progress?.onStderrLine?.(
                  unquoted
                    ? `fatal: ${diagnosticUrl}/info/refs not valid: is this a git repository?`
                    : `fatal: unable to access '${diagnosticUrl}/': Could not resolve host: github.com`,
                ) ?? Effect.void
              );
              return yield* new GitCommandError({
                operation: input.operation,
                command: "git",
                cwd: input.cwd,
                detail: "Git command exited with a non-zero status.",
                exitCode: 128,
              });
            }),
        },
        { remoteUrl: `${remote}?access_token=${token}` },
      ),
    );

    assert.strictEqual(
      error.detail,
      unquoted
        ? `fatal: ${remote} not valid: is this a git repository?`
        : `fatal: unable to access '${remote}${token === "abc@secret" ? "/" : ""}': Could not resolve host: github.com`,
    );
  }),
);

it.effect("strips embedded credentials from the remote URL it reports", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-source-control-redact-" });
    const destinationPath = path.join(parent, "t3code");
    const cloneArgs: Array<ReadonlyArray<string>> = [];
    const result = yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      return yield* service.prepareClone({
        remoteUrl: "https://user:s3cret@github.com/octocat/t3code.git",
        destinationPath,
      });
    }).pipe(
      Effect.provide(
        layer({
          git: {
            execute: (input) =>
              Effect.sync(() => {
                cloneArgs.push(input.args);
                return processOutput();
              }),
          },
        }),
      ),
    );
    assert.equal(result.remoteUrl, "https://github.com/octocat/t3code.git");
    assert.equal(result.cloneUrl, "https://user:s3cret@github.com/octocat/t3code.git");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("discards only a directory git wrote to", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-source-control-discard-" });
    const partial = path.join(parent, "partial");
    yield* fs.makeDirectory(path.join(partial, ".git"), { recursive: true });
    yield* fs.writeFileString(path.join(partial, "README.md"), "half");
    const foreign = path.join(parent, "foreign");
    yield* fs.makeDirectory(foreign);
    yield* fs.writeFileString(path.join(foreign, "notes.txt"), "mine");

    const replaced = path.join(parent, "replaced");
    yield* fs.writeFileString(replaced, "not a directory");

    yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      yield* service.discardClone(partial);
      const error = yield* Effect.flip(service.discardClone(foreign));
      assert.include(error.detail, "not from the clone");
      const replacedError = yield* Effect.flip(service.discardClone(replaced));
      assert.include(replacedError.detail, "could not be inspected");
      yield* service.discardClone(path.join(parent, "missing"));
    }).pipe(Effect.provide(layer({})));

    assert.deepStrictEqual(yield* fs.readDirectory(partial), []);
    assert.deepStrictEqual(yield* fs.readDirectory(foreign), ["notes.txt"]);
    assert.strictEqual(yield* fs.readFileString(replaced), "not a directory");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("redacts query tokens and userinfo containing '@' from reported URLs", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-source-control-redact2-" });
    yield* Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const query = yield* service.prepareClone({
        remoteUrl: "https://github.com/octocat/t3code.git?access_token=s3cret",
        destinationPath: path.join(parent, "a"),
      });
      assert.equal(query.remoteUrl, "https://github.com/octocat/t3code.git");
      const nested = yield* service.prepareClone({
        remoteUrl: "https://user:pa@rt@github.com/octocat/t3code.git",
        destinationPath: path.join(parent, "b"),
      });
      assert.equal(nested.remoteUrl, "https://github.com/octocat/t3code.git");
    }).pipe(Effect.provide(layer({})));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("preserves destination probe failures instead of treating them as missing paths", () => {
  const fileSystemCause = PlatformError.systemError({
    _tag: "PermissionDenied",
    module: "FileSystem",
    method: "exists",
    pathOrDescriptor: "/restricted/t3code",
  });

  return Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const error = yield* Effect.flip(
      service.cloneRepository({
        remoteUrl: CLONE_URLS.sshUrl,
        destinationPath: "/restricted/t3code",
      }),
    );

    assert.strictEqual(error.provider, "unknown");
    assert.strictEqual(error.operation, "cloneRepository");
    assert.strictEqual(error.cause, fileSystemCause);
  }).pipe(
    Effect.provide(
      layer({
        fileSystem: FileSystem.makeNoop({
          exists: () => Effect.fail(fileSystemCause),
          makeDirectory: () => Effect.void,
        }),
      }),
    ),
  );
});

it.effect("publishes to the remote name returned by ensureRemote", () => {
  const pushCalls: Array<{ cwd: string; remoteName: string | null | undefined }> = [];

  return Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const result = yield* service.publishRepository({
      cwd: "/workspace",
      provider: SourceControlProviderKind.make("github"),
      repository: "octocat/t3code",
      visibility: "private",
      remoteName: "origin",
      protocol: "ssh",
    });

    assert.equal(result.remoteName, "origin-1");
    assert.deepStrictEqual(pushCalls, [{ cwd: "/workspace", remoteName: "origin-1" }]);
  }).pipe(
    Effect.provide(
      layer({
        git: {
          ensureRemote: () => Effect.succeed("origin-1"),
          pushCurrentBranch: (cwd, _fallbackBranch, options) =>
            Effect.sync(() => {
              pushCalls.push({ cwd, remoteName: options?.remoteName });
              return {
                status: "pushed" as const,
                branch: "feature/remote-v1",
                upstreamBranch: `${options?.remoteName ?? "missing"}/feature/remote-v1`,
                setUpstream: true,
              };
            }),
        },
      }),
    ),
  );
});

function failingPush(reason?: GitCommandError["reason"]) {
  return {
    pushCurrentBranch: (cwd: string) =>
      Effect.fail(
        new GitCommandError({
          operation: "GitVcsDriver.pushCurrentBranch.pushWithRequestedRemote",
          command: "git",
          cwd,
          ...(reason === undefined ? {} : { reason }),
          detail: "Git command exited with a non-zero status.",
        }),
      ),
  } satisfies Partial<GitVcsDriver.GitVcsDriver["Service"]>;
}

it.effect("explains a rejected SSH push after creating the repository", () =>
  Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const error = yield* Effect.flip(
      service.publishRepository({
        cwd: "/workspace",
        provider: SourceControlProviderKind.make("github"),
        repository: "octocat/t3code",
        visibility: "private",
        protocol: "ssh",
      }),
    );

    assert.strictEqual(error.operation, "publishRepository");
    assert.strictEqual(
      error.detail,
      'Created octocat/t3code and added it as remote "origin", but the push failed because SSH authentication was rejected. Add an SSH key to your account, or switch the remote to HTTPS with "git remote set-url origin https://github.com/octocat/t3code", then push again.',
    );
    assert.instanceOf(error.cause, GitCommandError);
  }).pipe(Effect.provide(layer({ git: failingPush("authentication_failed") }))),
);

// regression: an auto-selected SSH remote kept failing every later fetch after a refused push
it.effect("switches an auto-selected remote to HTTPS when the SSH push is refused", () => {
  const gitArgs: Array<ReadonlyArray<string>> = [];
  let pushAttempts = 0;
  return Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const result = yield* service.publishRepository({
      cwd: "/workspace",
      provider: SourceControlProviderKind.make("github"),
      repository: "octocat/t3code",
      visibility: "private",
    });

    assert.strictEqual(result.status, "pushed");
    assert.strictEqual(result.remoteUrl, CLONE_URLS.url);
    assert.strictEqual(pushAttempts, 2);
    assert.deepStrictEqual(gitArgs, [
      ["rev-parse", "--verify", "HEAD"],
      ["remote", "set-url", "origin", CLONE_URLS.url],
    ]);
  }).pipe(
    Effect.provide(
      layer({
        git: {
          execute: (input) =>
            Effect.sync(() => {
              if (input.args[1] !== "get-url") gitArgs.push(input.args);
              return gitOutput(input.args);
            }),
          pushCurrentBranch: (cwd) => {
            pushAttempts += 1;
            return pushAttempts === 1
              ? failingPush("authentication_failed").pushCurrentBranch(cwd)
              : Effect.succeed({
                  status: "pushed" as const,
                  branch: "main",
                  upstreamBranch: "origin/main",
                  setUpstream: true,
                });
          },
        },
      }),
    ),
  );
});

// regression: #19219 publishing did not explain why the first push failed
it.effect("says the repository exists when an unclassified publish push fails", () =>
  Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const error = yield* Effect.flip(
      service.publishRepository({
        cwd: "/workspace",
        provider: SourceControlProviderKind.make("github"),
        repository: "octocat/t3code",
        visibility: "private",
        protocol: "https",
      }),
    );

    assert.strictEqual(
      error.detail,
      'Created octocat/t3code and added it as remote "origin", but the push failed. Fix the problem, then push again.',
    );
  }).pipe(Effect.provide(layer({ git: failingPush() }))),
);

it.effect("publish succeeds with status remote_added when the local repo has no commits", () => {
  let pushCalls = 0;
  return Effect.gen(function* () {
    const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const result = yield* service.publishRepository({
      cwd: "/workspace",
      provider: SourceControlProviderKind.make("github"),
      repository: "octocat/t3code",
      visibility: "private",
      remoteName: "origin",
      protocol: "ssh",
    });

    assert.deepStrictEqual(result, {
      repository: { provider: SourceControlProviderKind.make("github"), ...CLONE_URLS },
      remoteName: "origin",
      remoteUrl: CLONE_URLS.sshUrl,
      branch: "main",
      status: "remote_added",
    });
    assert.strictEqual(pushCalls, 0);
  }).pipe(
    Effect.provide(
      layer({
        git: {
          execute: (input) =>
            input.args[0] === "rev-parse"
              ? Effect.fail(
                  new GitCommandError({
                    operation: input.operation,
                    command: "git rev-parse --verify HEAD",
                    cwd: input.cwd,
                    detail: "fatal: Needed a single revision",
                  }),
                )
              : Effect.succeed(processOutput()),
          statusDetails: () =>
            Effect.succeed({
              isRepo: true,
              hasOriginRemote: true,
              isDefaultBranch: true,
              branch: "main",
              upstreamRef: null,
              hasWorkingTreeChanges: false,
              workingTree: { files: [], insertions: 0, deletions: 0 },
              hasUpstream: false,
              aheadCount: 0,
              behindCount: 0,
              aheadOfDefaultCount: 0,
            }),
          pushCurrentBranch: () =>
            Effect.sync(() => {
              pushCalls += 1;
              return {
                status: "pushed" as const,
                branch: "main",
                upstreamBranch: "origin/main",
                setUpstream: true,
              };
            }),
        },
      }),
    ),
  );
});

const NEW_APP = {
  nameWithOwner: "new/app",
  url: "https://github.com/new/app",
  sshUrl: "git@github.com:new/app.git",
};

// Every GitHub SSH address maps to its own bare repository below `root`; nothing leaves the machine.
const makePublishFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-publish-" });
  const cwd = path.join(root, "work");
  const fakeSsh = path.join(root, "fake-ssh");
  yield* fs.makeDirectory(cwd);
  yield* fs.writeFileString(
    fakeSsh,
    `#!/bin/sh
cd '${root}' || exit 1
case "$2" in
  *new/app.git*)
    if [ -e deny-new ]; then
      echo "git@github.com: Permission denied (publickey)." >&2
      exit 255
    fi ;;
esac
eval "git \${2#git-}"
`,
  );
  yield* fs.chmod(fakeSsh, 0o755);
  const env = {
    ...(yield* HostProcess.Environment),
    GIT_ALLOW_PROTOCOL: "ssh:file",
    GIT_SSH_COMMAND: `'${fakeSsh}'`,
    GIT_SSH_VARIANT: "simple",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const gitIn = (directory: string, ...args: ReadonlyArray<string>) =>
    driver.execute({ operation: "test.publish", cwd: directory, args }).pipe(
      Effect.map((result) => result.stdout.trim()),
      Effect.provideService(HostProcess.Environment, env),
    );
  const git = (...args: ReadonlyArray<string>) => gitIn(cwd, ...args);
  for (const repository of ["new", "octocat"]) {
    yield* gitIn(root, "init", "--bare", `${repository}/app.git`);
  }
  yield* git("init", "--initial-branch=topic");
  yield* git("config", "user.name", "Test");
  yield* git("config", "user.email", "test@example.com");
  yield* git("config", "maintenance.auto", "false");
  const commit = (message: string) => git("commit", "--allow-empty", "-m", message);
  yield* commit("initial");

  let created = 0;
  return {
    git,
    commit,
    created: () => created,
    denySshToNewRepository: fs.writeFileString(path.join(root, "deny-new"), ""),
    refs: (repository: "new" | "octocat") =>
      gitIn(
        root,
        `--git-dir=${repository}/app.git`,
        "for-each-ref",
        "--format=%(refname) %(objectname)",
      ),
    publish: (
      input: Partial<SourceControlPublishRepositoryInput> = {},
      duringCreate: Effect.Effect<unknown, GitCommandError> = Effect.void,
      afterSkip: Effect.Effect<unknown, GitCommandError> = Effect.void,
    ) =>
      Effect.gen(function* () {
        const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        return yield* service.publishRepository({
          cwd,
          provider: SourceControlProviderKind.make("github"),
          repository: "new/app",
          visibility: "private",
          remoteName: "new",
          protocol: "ssh",
          ...input,
        });
      }).pipe(
        Effect.provide(
          SourceControlRepositoryService.layer.pipe(
            Layer.provide(
              Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
                resolveLink: () => undefined,
                get: () =>
                  Effect.succeed(
                    makeProvider({
                      createRepository: () =>
                        Effect.sync(() => {
                          created += 1;
                        }).pipe(Effect.andThen(Effect.orDie(duringCreate)), Effect.as(NEW_APP)),
                    }),
                  ),
              }),
            ),
          ),
        ),
        Effect.provideService(GitVcsDriver.GitVcsDriver, {
          ...driver,
          pushCurrentBranchExplicit: (...args) =>
            driver
              .pushCurrentBranchExplicit(...args)
              .pipe(
                Effect.tap((result) =>
                  result.status === "skipped_up_to_date" ? afterSkip : Effect.void,
                ),
              ),
        }),
        Effect.provideService(HostProcess.Environment, env),
      ),
  };
});

const layerRealGit = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-publish-config-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

type PublishFixture = Effect.Success<typeof makePublishFixture>;

/** Tracks a fork's `head` from the local branch T3 gives a checkout of its pull request. */
const checkOutPullRequestAlias = (
  { git, commit }: PublishFixture,
  head: string,
  forkUrl = "git@github.com:octocat/app.git",
) =>
  Effect.gen(function* () {
    yield* git("remote", "add", "contrib", forkUrl);
    yield* git("push", "contrib", `HEAD:refs/heads/${head}`);
    yield* git("fetch", "contrib");
    yield* git("checkout", "-b", `t3code/pr-300/${head}`, "--track", `contrib/${head}`);
    yield* commit("local work");
  });

it.effect("publishes the checked-out branch only to the created repository", () =>
  Effect.gen(function* () {
    const fixture = yield* makePublishFixture;
    const head = yield* fixture.git("rev-parse", "HEAD");

    const result = yield* fixture.publish();

    assert.deepInclude(result, { status: "pushed", branch: "topic", remoteName: "new" });
    assert.strictEqual(yield* fixture.refs("new"), `refs/heads/topic ${head}`);
    assert.strictEqual(yield* fixture.refs("octocat"), "");
  }).pipe(Effect.provide(layerRealGit)),
);

it.effect.each([
  {
    name: "pushInsteadOf rewrites the created repository",
    input: {},
    setup: ({
      git,
    }: PublishFixture): Effect.Effect<unknown, GitCommandError | PlatformError.PlatformError> =>
      git(
        "config",
        "url.git@github.com:octocat/app.git.pushInsteadOf",
        "git@github.com:new/app.git",
      ),
  },
  {
    name: "a relative path looks like the hosted repository key",
    input: {},
    setup: ({ git }: PublishFixture) =>
      Effect.gen(function* () {
        yield* git("init", "--bare", "github.com/new/app");
        yield* git("config", "url.github.com/new/app.pushInsteadOf", NEW_APP.sshUrl);
      }),
  },
  {
    name: "fetches are rewritten too and the other repository already has the branch",
    input: {},
    setup: ({ git }: PublishFixture) =>
      Effect.gen(function* () {
        yield* git("push", "git@github.com:octocat/app.git", "topic");
        yield* git("config", "url.git@github.com:octocat/.insteadOf", "git@github.com:new/");
      }),
  },
  {
    name: "a reused remote also pushes elsewhere",
    input: {},
    setup: ({ git }: PublishFixture) =>
      Effect.gen(function* () {
        yield* git("remote", "add", "new", NEW_APP.sshUrl);
        yield* git("remote", "set-url", "--push", "new", NEW_APP.sshUrl);
        yield* git("remote", "set-url", "--add", "--push", "new", "git@github.com:octocat/app.git");
      }),
  },
  {
    name: "only the HTTPS fallback is rewritten",
    input: { protocol: "auto" as const },
    setup: ({ git, denySshToNewRepository }: PublishFixture) =>
      Effect.gen(function* () {
        yield* denySshToNewRepository;
        yield* git("config", "url.git@github.com:octocat/app.git.pushInsteadOf", NEW_APP.url);
      }),
  },
])("does not push to another repository when $name", ({ input, setup, name }) =>
  Effect.gen(function* () {
    const fixture = yield* makePublishFixture;
    yield* setup(fixture);
    const otherBefore = yield* fixture.refs("octocat");

    const error = yield* Effect.flip(fixture.publish(input));

    assert.include(error.detail, 'Created new/app and added it as remote "new", but');
    assert.include(error.detail, "pushInsteadOf");
    assert.notInclude(error.detail, "octocat");
    if (name.startsWith("a relative path")) {
      assert.strictEqual(yield* fixture.git("--git-dir=github.com/new/app", "for-each-ref"), "");
    }
    assert.strictEqual(yield* fixture.refs("new"), "");
    assert.strictEqual(yield* fixture.refs("octocat"), otherBefore);
  }).pipe(Effect.provide(layerRealGit)),
);

it.effect.each([false, true])(
  "does not confirm a stale tracking ref after a skipped push (fetch changed: %s)",
  (changed) =>
    Effect.gen(function* () {
      const fixture = yield* makePublishFixture;
      yield* fixture.git("remote", "add", "new", NEW_APP.sshUrl);
      yield* fixture.git("update-ref", "refs/remotes/new/topic", "HEAD");
      yield* fixture.git("branch", "--set-upstream-to=new/topic");

      if (changed) {
        yield* fixture.git("remote", "set-url", "--push", "new", NEW_APP.sshUrl);
        yield* fixture.git("push", "git@github.com:octocat/app.git", "topic");
      }
      const error = yield* Effect.flip(
        fixture.publish(
          {},
          Effect.void,
          changed
            ? fixture.git("remote", "set-url", "new", "git@github.com:octocat/app.git")
            : Effect.void,
        ),
      );
      assert.include(error.detail, changed ? "fetch URL" : "git fetch --prune new");
      assert.strictEqual(yield* fixture.refs("new"), "");
    }).pipe(Effect.provide(layerRealGit)),
);

it.effect("does not publish a branch checked out while the repository was being created", () =>
  Effect.gen(function* () {
    const fixture = yield* makePublishFixture;

    const error = yield* Effect.flip(
      fixture.publish({}, fixture.git("checkout", "-b", "unrelated")),
    );

    assert.include(error.detail, "Check out topic");
    assert.strictEqual(yield* fixture.refs("new"), "");
  }).pipe(Effect.provide(layerRealGit)),
);

it.effect.each([
  {
    name: "a fork PR's default branch",
    detail: "Create a new branch",
    input: {},
    setup: (
      fixture: PublishFixture,
    ): Effect.Effect<unknown, GitCommandError | PlatformError.PlatformError> =>
      checkOutPullRequestAlias(fixture, "main"),
  },
  {
    name: "a PR head in the selected base repository",
    detail: "Create a new branch",
    input: {},
    setup: (fixture: PublishFixture) =>
      Effect.gen(function* () {
        yield* checkOutPullRequestAlias(fixture, "topic");
        yield* fixture.git("config", "t3.prRemote", "contrib");
      }),
  },
  {
    name: "a PR head of the same-named repository on another host",
    detail: "Create a new branch",
    input: {
      repository: "octocat/app",
      provider: SourceControlProviderKind.make("gitlab"),
    },
    setup: (fixture: PublishFixture) => checkOutPullRequestAlias(fixture, "main"),
  },
  {
    name: "a GitHub PR alias without a verifiable owner",
    detail: "owner/name",
    input: { repository: "app" },
    setup: (fixture: PublishFixture) => checkOutPullRequestAlias(fixture, "main", NEW_APP.sshUrl),
  },
  {
    name: "an upstream that is not a branch",
    detail: "Create a new branch",
    input: {},
    setup: ({ git }: PublishFixture) =>
      Effect.gen(function* () {
        yield* git("remote", "add", "contrib", "git@github.com:octocat/app.git");
        yield* git(
          "config",
          "--add",
          "remote.contrib.fetch",
          "+refs/pull/*:refs/remotes/contrib/pull/*",
        );
        yield* git("update-ref", "refs/remotes/contrib/pull/12/head", "HEAD");
        yield* git("config", "branch.topic.remote", "contrib");
        yield* git("config", "branch.topic.merge", "refs/pull/12/head");
      }),
  },
  {
    name: "a detached HEAD",
    detail: "Check out a branch",
    input: {},
    setup: ({ git }: PublishFixture) => git("checkout", "--detach"),
  },
])("creates no repository for $name", ({ setup, input, detail }) =>
  Effect.gen(function* () {
    const fixture = yield* makePublishFixture;
    yield* setup(fixture);
    const remotes = yield* fixture.git("remote");
    const newBefore = yield* fixture.refs("new");
    const otherBefore = yield* fixture.refs("octocat");

    const outcome = yield* Effect.result(fixture.publish(input));

    assert.strictEqual(fixture.created(), 0);
    assert.isTrue(Result.isFailure(outcome));
    if (Result.isFailure(outcome)) assert.include(outcome.failure.detail, detail);
    assert.strictEqual(yield* fixture.git("remote"), remotes);
    assert.strictEqual(yield* fixture.refs("new"), newBefore);
    assert.strictEqual(yield* fixture.refs("octocat"), otherBefore);
  }).pipe(Effect.provide(layerRealGit)),
);

it.effect.each(["org", "other"])(
  "checks the Azure organization when publishing a PR alias to project/repo in %s",
  (org) => {
    const branch = "t3code/pr-300/topic";
    const urls = {
      nameWithOwner: "new/app",
      url: `https://dev.azure.com/${org}/new/_git/app`,
      sshUrl: `git@ssh.dev.azure.com:v3/${org}/new/app`,
    };
    let pushes = 0;
    return Effect.gen(function* () {
      const service = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const outcome = yield* Effect.result(
        service.publishRepository({
          cwd: "/workspace",
          provider: SourceControlProviderKind.make("azure-devops"),
          repository: "new/app",
          visibility: "private",
          protocol: "ssh",
        }),
      );
      assert.strictEqual(Result.isSuccess(outcome), org === "org");
      assert.strictEqual(pushes, org === "org" ? 1 : 0);
      if (Result.isFailure(outcome)) assert.include(outcome.failure.detail, "Created new/app");
    }).pipe(
      Effect.provide(
        layer({
          provider: makeProvider({ createRepository: () => Effect.succeed(urls) }),
          git: {
            statusDetailsRemote: () =>
              Effect.succeed({
                ...CHECKOUT,
                branch,
                hasUpstream: true,
                upstreamRef: "contrib/topic",
              }),
            readConfigValue: (_cwd, key) =>
              Effect.succeed(key.endsWith(".remote") ? "contrib" : "refs/heads/topic"),
            execute: ({ args }) =>
              Effect.succeed({
                ...processOutput(),
                stdout:
                  args.at(-1) === "contrib"
                    ? "git@ssh.dev.azure.com:v3/org/new/app\n"
                    : urls.sshUrl + "\n",
              }),
            pushCurrentBranch: () =>
              Effect.sync(() => {
                pushes++;
                return { status: "pushed" as const, branch, setUpstream: false };
              }),
          },
        }),
      ),
    );
  },
);

it.effect("publishes a PR alias back to its own repository", () =>
  Effect.gen(function* () {
    const fixture = yield* makePublishFixture;
    yield* checkOutPullRequestAlias(fixture, "main", NEW_APP.sshUrl);
    const head = yield* fixture.git("rev-parse", "HEAD");

    const result = yield* fixture.publish();

    assert.deepInclude(result, { status: "pushed", remoteName: "contrib" });
    assert.strictEqual(yield* fixture.refs("new"), `refs/heads/main ${head}`);
  }).pipe(Effect.provide(layerRealGit)),
);
