import { describe, expect, it } from "@effect/vitest";
import {
  LIBRARY_MCP_DEFINITION_MAX_BYTES,
  type LibraryComponentId,
  type LibraryPackageId,
  type LibraryPackageRevision,
  type LibraryRevisionId,
} from "@t3tools/contracts/library";
import * as Effect from "effect/Effect";

import {
  classifyMcpDefinitionBytes,
  classifyMcpDefinitionKind,
  collectBlockedMcpComponents,
  describeRevisionMcpDefinitions,
} from "./libraryMcpAdmission.ts";
import { buildRevision, sha256Digest } from "./libraryRevision.ts";

const utf8 = (text: string) => new TextEncoder().encode(text);

function buildTestRevision(
  packageId: string,
  components: Array<{
    readonly id: string;
    readonly path: string;
    readonly kind?: "mcp-server" | "skill";
    readonly requiredSecrets?: ReadonlyArray<string>;
  }>,
  files: Record<string, Uint8Array>,
  overrideFileSize?: Record<string, number>,
): LibraryPackageRevision {
  const manifest = {
    schemaVersion: 1 as const,
    packageId: packageId as LibraryPackageId,
    name: packageId,
    components: components.map((component) => ({
      id: component.id as LibraryComponentId,
      kind: component.kind ?? ("mcp-server" as const),
      name: component.id,
      path: component.path,
      ...(component.requiredSecrets && component.requiredSecrets.length > 0
        ? { requires: { secrets: [...component.requiredSecrets] } }
        : {}),
    })),
  };
  const manifestBytes = utf8(`${JSON.stringify(manifest)}\n`);
  const allFiles: Record<string, Uint8Array> = {
    "t3-package.json": manifestBytes,
    ...files,
  };
  const built = buildRevision({
    manifestBytes,
    files: Object.entries(allFiles).map(([path, bytes]) => ({
      path,
      size: bytes.byteLength,
      executable: false,
      sha256: sha256Digest(bytes),
    })),
  });
  if (!built.ok) {
    throw new Error(`Invalid test manifest: ${built.problem.reason}`);
  }
  const revision = built.revision;
  if (!overrideFileSize) return revision;
  return {
    ...revision,
    files: revision.files.map((file) =>
      file.path in overrideFileSize ? { ...file, size: overrideFileSize[file.path]! } : file,
    ),
  };
}

describe("libraryMcpAdmission", () => {
  describe("classifyMcpDefinitionBytes", () => {
    it.each([
      {
        name: "legacy stdio without explicit type",
        bytes: utf8(JSON.stringify({ command: "tracker-mcp" })),
        requiredSecrets: [],
        expected: { admitted: true },
      },
      {
        name: "legacy stdio with explicit type, args, and literal + secret env",
        bytes: utf8(
          JSON.stringify({
            type: "stdio",
            command: "tracker-mcp",
            args: ["--mode", "read"],
            env: { MODE: "read", TOKEN: { secret: "TRACKER_TOKEN" } },
          }),
        ),
        requiredSecrets: ["TRACKER_TOKEN"],
        expected: { admitted: true },
      },
      {
        name: "exact 64 KiB valid legacy stdio",
        bytes: (() => {
          const prefix = '{"command":"tracker-mcp","args":["';
          const suffix = '"]}';
          const fill = "a".repeat(LIBRARY_MCP_DEFINITION_MAX_BYTES - prefix.length - suffix.length);
          return utf8(`${prefix}${fill}${suffix}`);
        })(),
        requiredSecrets: [],
        expected: { admitted: true },
      },
      {
        name: "broker HTTP auth none",
        bytes: utf8(
          JSON.stringify({ type: "http", url: "https://mcp.example.com/v1", auth: "none" }),
        ),
        requiredSecrets: [],
        expected: { admitted: false, reason: "broker-required" },
      },
      {
        name: "broker HTTP with IPv4 literal and custom port",
        bytes: utf8(
          JSON.stringify({ type: "http", url: "https://127.0.0.1:8443/mcp", auth: "none" }),
        ),
        requiredSecrets: [],
        expected: { admitted: false, reason: "broker-required" },
      },
      {
        name: "broker HTTP with IPv6 literal and custom port",
        bytes: utf8(JSON.stringify({ type: "http", url: "https://[::1]:8443/mcp", auth: "none" })),
        requiredSecrets: [],
        expected: { admitted: false, reason: "broker-required" },
      },
      {
        name: "broker HTTP auth secret with declared requiredSecrets",
        bytes: utf8(
          JSON.stringify({
            type: "http",
            url: "https://mcp.example.com/v1",
            auth: "secret",
            headers: { "x-api-key": { secret: "API_KEY" } },
          }),
        ),
        requiredSecrets: ["API_KEY"],
        expected: { admitted: false, reason: "broker-required" },
      },
      {
        name: "broker stdio minimal",
        bytes: utf8(
          JSON.stringify({
            type: "stdio",
            activation: "broker",
            command: "linear-mcp",
          }),
        ),
        requiredSecrets: [],
        expected: { admitted: false, reason: "broker-required" },
      },
      {
        name: "broker stdio with args",
        bytes: utf8(
          JSON.stringify({
            type: "stdio",
            activation: "broker",
            command: "linear-mcp",
            args: ["--readonly", "--format=json"],
          }),
        ),
        requiredSecrets: [],
        expected: { admitted: false, reason: "broker-required" },
      },
      {
        name: "missing definition bytes",
        bytes: null,
        requiredSecrets: [],
        expected: { admitted: false, reason: "definition-missing" },
      },
      {
        name: "oversized 64 KiB + 1 byte definition",
        bytes: new Uint8Array(LIBRARY_MCP_DEFINITION_MAX_BYTES + 1).fill(0x20),
        requiredSecrets: [],
        expected: { admitted: false, reason: "definition-too-large" },
      },
      {
        name: "invalid UTF-8 bytes",
        bytes: new Uint8Array([0xff, 0xfe, 0xfd]),
        requiredSecrets: [],
        expected: { admitted: false, reason: "definition-invalid" },
      },
      {
        name: "malformed JSON",
        bytes: utf8("{not json"),
        requiredSecrets: [],
        expected: { admitted: false, reason: "definition-invalid" },
      },
      {
        name: "duplicate JSON keys with escaped spelling",
        bytes: utf8(
          '{"url":"https://a.example/","\\u0075rl":"https://b.example/","type":"http","auth":"none"}',
        ),
        requiredSecrets: [],
        expected: { admitted: false, reason: "definition-invalid" },
      },
      {
        name: "non-object JSON array",
        bytes: utf8("[]"),
        requiredSecrets: [],
        expected: { admitted: false, reason: "definition-invalid" },
      },
      {
        name: "broker HTTP auth secret missing declared requiredSecret",
        bytes: utf8(
          JSON.stringify({
            type: "http",
            url: "https://mcp.example.com/v1",
            auth: "secret",
            headers: { "x-api-key": { secret: "API_KEY" } },
          }),
        ),
        requiredSecrets: [],
        expected: { admitted: false, reason: "definition-invalid" },
      },
      {
        name: "broker HTTP with http:// scheme",
        bytes: utf8(
          JSON.stringify({ type: "http", url: "http://mcp.example.com/v1", auth: "none" }),
        ),
        requiredSecrets: [],
        expected: { admitted: false, reason: "definition-invalid" },
      },
      {
        name: "broker HTTP without explicit root slash",
        bytes: utf8(JSON.stringify({ type: "http", url: "https://mcp.example.com", auth: "none" })),
        requiredSecrets: [],
        expected: { admitted: false, reason: "definition-invalid" },
      },
      {
        name: "broker HTTP with query string",
        bytes: utf8(
          JSON.stringify({ type: "http", url: "https://mcp.example.com/v1?x=1", auth: "none" }),
        ),
        requiredSecrets: [],
        expected: { admitted: false, reason: "definition-invalid" },
      },
      {
        name: "broker HTTP with forbidden header",
        bytes: utf8(
          JSON.stringify({
            type: "http",
            url: "https://mcp.example.com/v1",
            auth: "secret",
            headers: { host: { secret: "API_KEY" } },
          }),
        ),
        requiredSecrets: ["API_KEY"],
        expected: { admitted: false, reason: "definition-invalid" },
      },
      {
        name: "broker HTTP auth none with headers",
        bytes: utf8(
          JSON.stringify({
            type: "http",
            url: "https://mcp.example.com/v1",
            auth: "none",
            headers: { "x-api-key": { secret: "API_KEY" } },
          }),
        ),
        requiredSecrets: ["API_KEY"],
        expected: { admitted: false, reason: "definition-invalid" },
      },
      {
        name: "unsupported sse transport",
        bytes: utf8(JSON.stringify({ type: "sse", url: "https://mcp.example.com/sse" })),
        requiredSecrets: [],
        expected: { admitted: false, reason: "definition-invalid" },
      },
      {
        name: "broker stdio with path separator in command",
        bytes: utf8(
          JSON.stringify({
            type: "stdio",
            activation: "broker",
            command: "/usr/bin/linear-mcp",
          }),
        ),
        requiredSecrets: [],
        expected: { admitted: false, reason: "definition-invalid" },
      },
      {
        name: "broker stdio with env field",
        bytes: utf8(
          JSON.stringify({
            type: "stdio",
            activation: "broker",
            command: "linear-mcp",
            env: { TOKEN: "x" },
          }),
        ),
        requiredSecrets: [],
        expected: { admitted: false, reason: "definition-invalid" },
      },
      {
        name: "broker stdio with ${ interpolation in args",
        bytes: utf8(
          JSON.stringify({
            type: "stdio",
            activation: "broker",
            command: "linear-mcp",
            args: ["${SECRET}"],
          }),
        ),
        requiredSecrets: [],
        expected: { admitted: false, reason: "definition-invalid" },
      },
      {
        name: "legacy stdio with array env (invalid legacy shape)",
        bytes: utf8(JSON.stringify({ command: "tracker-mcp", env: ["TRACKER_TOKEN"] })),
        requiredSecrets: [],
        expected: { admitted: false, reason: "definition-invalid" },
      },
      {
        name: "legacy stdio with excess top-level field",
        bytes: utf8(JSON.stringify({ command: "tracker-mcp", extra: true })),
        requiredSecrets: [],
        expected: { admitted: false, reason: "definition-invalid" },
      },
      {
        name: "legacy stdio with excess field inside secret binding",
        bytes: utf8(
          JSON.stringify({
            command: "tracker-mcp",
            env: { TOKEN: { secret: "TOKEN", extra: 1 } },
          }),
        ),
        requiredSecrets: [],
        expected: { admitted: false, reason: "definition-invalid" },
      },
      {
        name: "legacy stdio missing command",
        bytes: utf8(JSON.stringify({ type: "stdio" })),
        requiredSecrets: [],
        expected: { admitted: false, reason: "definition-invalid" },
      },
    ])("$name", ({ bytes, requiredSecrets, expected }) => {
      expect(classifyMcpDefinitionBytes({ bytes, requiredSecrets })).toEqual(expected);
    });
  });

  describe("collectBlockedMcpComponents", () => {
    it.effect(
      "skips reading oversized blobs, deduplicates, sorts by code unit, and classifies missing definitions",
      () =>
        Effect.gen(function* () {
          const hugeBytes = utf8(JSON.stringify({ command: "tracker-mcp" }));
          const brokerBytes = utf8(
            JSON.stringify({ type: "http", url: "https://mcp.example.com/v1", auth: "none" }),
          );
          const legacyBytes = utf8(JSON.stringify({ command: "ok-mcp" }));
          const rev = buildTestRevision(
            "demo.pkg",
            [
              { id: "z-huge", path: "mcp/huge.json" },
              { id: "a-broker", path: "mcp/broker/t3-mcp.json" },
              { id: "b-missing", path: "mcp/missing" },
              { id: "c-legacy", path: "mcp/legacy.json" },
            ],
            {
              "mcp/huge.json": hugeBytes,
              "mcp/broker/t3-mcp.json": brokerBytes,
              "mcp/missing/readme.md": utf8("no t3-mcp.json"),
              "mcp/legacy.json": legacyBytes,
            },
            { "mcp/huge.json": LIBRARY_MCP_DEFINITION_MAX_BYTES + 1 },
          );
          const readPaths: Array<string> = [];
          const blocked = yield* collectBlockedMcpComponents({
            candidates: [
              {
                packageId: rev.packageId,
                revisionId: rev.revisionId,
                componentId: "z-huge" as LibraryComponentId,
              },
              {
                packageId: rev.packageId,
                revisionId: rev.revisionId,
                componentId: "a-broker" as LibraryComponentId,
              },
              {
                packageId: rev.packageId,
                revisionId: rev.revisionId,
                componentId: "a-broker" as LibraryComponentId,
              },
              {
                packageId: rev.packageId,
                revisionId: rev.revisionId,
                componentId: "b-missing" as LibraryComponentId,
              },
              {
                packageId: rev.packageId,
                revisionId: rev.revisionId,
                componentId: "c-legacy" as LibraryComponentId,
              },
            ],
            resolveRevision: () => rev,
            readDefinitionBytes: (_ref, file) =>
              Effect.sync(() => {
                readPaths.push(file.path);
                if (file.path === "mcp/broker/t3-mcp.json") return brokerBytes;
                return legacyBytes;
              }),
          });
          expect(readPaths).toEqual(["mcp/broker/t3-mcp.json", "mcp/legacy.json"]);
          expect(blocked).toEqual([
            {
              packageId: rev.packageId,
              revisionId: rev.revisionId,
              componentId: "a-broker",
              reason: "broker-required",
            },
            {
              packageId: rev.packageId,
              revisionId: rev.revisionId,
              componentId: "b-missing",
              reason: "definition-missing",
            },
            {
              packageId: rev.packageId,
              revisionId: rev.revisionId,
              componentId: "z-huge",
              reason: "definition-too-large",
            },
          ]);
        }),
    );

    it.effect("propagates blob read errors instead of classifying corrupt storage as invalid", () =>
      Effect.gen(function* () {
        const rev = buildTestRevision("demo.corrupt", [{ id: "srv", path: "t3-mcp.json" }], {
          "t3-mcp.json": utf8(JSON.stringify({ command: "ok-mcp" })),
        });
        const failure = yield* collectBlockedMcpComponents({
          candidates: [
            {
              packageId: rev.packageId,
              revisionId: rev.revisionId as LibraryRevisionId,
              componentId: "srv" as LibraryComponentId,
            },
          ],
          resolveRevision: () => rev,
          readDefinitionBytes: () => Effect.fail("corrupt-blob" as const),
        }).pipe(Effect.flip);
        expect(failure).toBe("corrupt-blob");
      }),
    );
  });

  describe("describeRevisionMcpDefinitions", () => {
    it.effect(
      "distinguishes legacy-stdio, broker-http, broker-stdio, and invalid without reading oversized files",
      () =>
        Effect.gen(function* () {
          const legacyBytes = utf8(JSON.stringify({ command: "tracker-mcp" }));
          const httpBytes = utf8(
            JSON.stringify({ type: "http", url: "https://example.test/mcp", auth: "none" }),
          );
          const stdioBytes = utf8(
            JSON.stringify({ type: "stdio", activation: "broker", command: "linear-mcp" }),
          );
          const rev = buildTestRevision(
            "demo.kinds",
            [
              { id: "z-legacy", path: "mcp/legacy.json" },
              { id: "d-stdio", path: "mcp/stdio.json" },
              { id: "c-http", path: "mcp/http.json" },
              { id: "b-huge", path: "mcp/huge.json" },
              { id: "a-damaged", path: "mcp/damaged.json" },
            ],
            {
              "mcp/legacy.json": legacyBytes,
              "mcp/stdio.json": stdioBytes,
              "mcp/http.json": httpBytes,
              "mcp/huge.json": utf8("{}"),
              "mcp/damaged.json": legacyBytes,
            },
            { "mcp/huge.json": LIBRARY_MCP_DEFINITION_MAX_BYTES + 1 },
          );
          const readPaths: Array<string> = [];
          const kinds = yield* describeRevisionMcpDefinitions({
            revision: rev,
            readDefinitionBytes: (file) =>
              Effect.sync(() => {
                readPaths.push(file.path);
                if (file.path === "mcp/damaged.json") return null;
                if (file.path === "mcp/legacy.json") return legacyBytes;
                if (file.path === "mcp/http.json") return httpBytes;
                return stdioBytes;
              }),
          });
          expect(readPaths).not.toContain("mcp/huge.json");
          expect(kinds).toEqual([
            { componentId: "a-damaged", kind: "invalid" },
            { componentId: "b-huge", kind: "invalid" },
            { componentId: "c-http", kind: "broker-http" },
            { componentId: "d-stdio", kind: "broker-stdio" },
            { componentId: "z-legacy", kind: "legacy-stdio" },
          ]);
          expect(classifyMcpDefinitionKind({ bytes: legacyBytes, requiredSecrets: [] })).toBe(
            "legacy-stdio",
          );
        }),
    );

    it.effect("returns undefined for revisions with no mcp-server components", () =>
      Effect.gen(function* () {
        const rev = buildTestRevision(
          "demo.skill-only",
          [{ id: "review", path: "skills/review", kind: "skill" }],
          { "skills/review/SKILL.md": utf8("# Review\n") },
        );
        const kinds = yield* describeRevisionMcpDefinitions({
          revision: rev,
          readDefinitionBytes: () => Effect.die("should not read"),
        });
        expect(kinds).toBeUndefined();
      }),
    );
  });
});
