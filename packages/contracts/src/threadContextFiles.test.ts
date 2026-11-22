import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { ExecutionEnvironmentDescriptor } from "./environment.ts";
import {
  THREAD_CONTEXT_FILE_SCOPES,
  THREAD_CONTEXT_FILE_SKIP_REASONS,
  ThreadContextFilesListError,
  ThreadContextFilesListInput,
  ThreadContextFilesListResult,
} from "./threadContextFiles.ts";

const decodeInput = Schema.decodeUnknownSync(ThreadContextFilesListInput);
const decodeResult = Schema.decodeUnknownSync(ThreadContextFilesListResult);
const decodeError = Schema.decodeUnknownSync(ThreadContextFilesListError);
const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);

const knownFile = {
  path: "/repo/AGENTS.md",
  scope: THREAD_CONTEXT_FILE_SCOPES[3],
  sizeBytes: 42,
  sha256Prefix: "0123456789ab",
  truncated: false,
  skipped: false,
  ruleUnknown: false,
};

const knownResult = {
  driver: "future-driver",
  cwd: "/repo",
  ruleUnknown: false,
  truncated: false,
  files: [knownFile],
};

describe("threadContextFiles contract compatibility", () => {
  it("decodes request inputs and typed errors", () => {
    expect(decodeInput({ threadId: "thread-1" })).toEqual({ threadId: "thread-1" });
    const err = decodeError({
      _tag: "ThreadContextFilesListError",
      threadId: "thread-1",
      reason: "workspace",
    });
    expect(err.reason).toBe("workspace");
  });

  it.each([
    ["scope", { ...knownResult, files: [{ ...knownFile, scope: "future-scope" }] }],
    [
      "skipReason",
      {
        ...knownResult,
        files: [
          {
            ...knownFile,
            sizeBytes: null,
            sha256Prefix: null,
            skipped: true,
            skipReason: "future-skip-reason",
          },
        ],
      },
    ],
    [
      "known skipReason",
      {
        ...knownResult,
        files: [
          {
            ...knownFile,
            sizeBytes: 2048,
            sha256Prefix: null,
            skipped: true,
            skipReason: THREAD_CONTEXT_FILE_SKIP_REASONS[0],
          },
        ],
      },
    ],
  ] as const)("decodes an unfamiliar or known %s from a newer server", (_, result) => {
    expect(decodeResult(result)).toEqual(result);
  });

  it("decodes an environment descriptor from an older server without the capability flag", () => {
    const decoded = decodeDescriptor({
      environmentId: "env-old",
      label: "Older server",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.1.0",
      capabilities: {},
    });
    expect(decoded.capabilities).not.toHaveProperty("threadContextFilesList");
  });
});
