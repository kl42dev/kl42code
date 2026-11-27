import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { ExecutionEnvironmentDescriptor } from "./environment.ts";
import {
  THREAD_CONTEXT_FILE_APPLICABILITIES,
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
  applicability: THREAD_CONTEXT_FILE_APPLICABILITIES[0],
  sizeBytes: 42,
  truncated: false,
  skipped: false,
  ruleUnknown: false,
};

const knownResult = {
  driver: "future-driver",
  cwd: "/repo",
  ruleUnknown: false,
  truncated: false,
  hostEntriesWithheld: false,
  files: [knownFile],
};

describe("threadContextFiles contract compatibility", () => {
  it("reports withheld scopes and drops content fingerprints", () => {
    const decoded = decodeResult({
      ...knownResult,
      hostEntriesWithheld: true,
      files: [{ ...knownFile, sha256Prefix: "0123456789ab" }],
    });
    expect(decoded).toMatchObject({ hostEntriesWithheld: true });
    expect(decoded.files[0]).not.toHaveProperty("sha256Prefix");
  });

  it("decodes request inputs and typed errors", () => {
    expect(decodeInput({ threadId: "thread-1" })).toEqual({ threadId: "thread-1" });
    const err = decodeError({
      _tag: "ThreadContextFilesListError",
      threadId: "thread-1",
      reason: "workspace",
    });
    expect(err.reason).toBe("workspace");
  });

  it("preserves the reason a server withheld the entire inventory", () => {
    const blocked = {
      ...knownResult,
      files: [],
      ruleUnknown: true,
      unavailableReason: "blocked",
    };
    expect(decodeResult(blocked)).toEqual(blocked);
  });

  it.each([
    ["scope", { ...knownResult, files: [{ ...knownFile, scope: "future-scope" }] }],
    [
      "applicability",
      { ...knownResult, files: [{ ...knownFile, applicability: "future-applicability" }] },
    ],
    [
      "skipReason",
      {
        ...knownResult,
        files: [
          {
            ...knownFile,
            sizeBytes: null,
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
