import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  BrokerHttpMcpDefinition,
  BrokerMcpDefinition,
  BrokerStdioMcpDefinition,
  LIBRARY_BROKER_MCP_ARG_MAX_BYTES,
  LIBRARY_BROKER_MCP_MAX_ARGS,
  LIBRARY_BROKER_MCP_MAX_HEADERS,
  LIBRARY_BROKER_MCP_URL_MAX_BYTES,
  LIBRARY_MCP_DEFINITION_FILE,
  LIBRARY_MCP_DEFINITION_MAX_BYTES,
  LegacyLibraryMcpDefinition,
  LibraryManifestComponent,
  LibraryComponentId,
  LibraryPackageManifest,
  checkLibraryManifestComponents,
  LibraryPackageId,
  LibraryRevisionId,
  LibraryRevisionLocalState,
  LibrarySelectionPreview,
  buildAuthoredMcpPackageFiles,
  isForbiddenBrokerMcpHeader,
  isPortablePackagePath,
  isPortablePathSegment,
  isValidBrokerMcpHeaderName,
  normalizeBrokerMcpHttpUrl,
  parseUnambiguousJson,
  serializeCanonicalLibraryJson,
  validateBrokerMcpHttpUrl,
} from "./library.ts";
import { LibraryCheckoutPin, LibraryOperationError, LibraryRevisionView } from "./libraryRpc.ts";
import { NonNegativeInt, ProjectId } from "./baseSchemas.ts";

const isPackageId = Schema.is(LibraryPackageId);
const isComponentId = Schema.is(LibraryComponentId);
const decodeLegacyMcp = Schema.decodeUnknownOption(LegacyLibraryMcpDefinition, {
  onExcessProperty: "error",
});
const decodeBrokerMcp = Schema.decodeUnknownOption(BrokerMcpDefinition, {
  onExcessProperty: "error",
});
const decodeBrokerHttp = Schema.decodeUnknownOption(BrokerHttpMcpDefinition, {
  onExcessProperty: "error",
});
const decodeBrokerStdio = Schema.decodeUnknownOption(BrokerStdioMcpDefinition, {
  onExcessProperty: "error",
});
const OldPreview = Schema.Struct({
  projectId: ProjectId,
  baseGeneration: NonNegativeInt,
  locked: Schema.Array(Schema.Unknown),
  changes: Schema.Array(Schema.Unknown),
  conflicts: Schema.Array(Schema.Unknown),
});
const OldCheckoutPin = Schema.Struct({
  applies: Schema.Literals(["repository", "environment", "none"]),
  status: Schema.Literals([
    "absent",
    "valid",
    "missing",
    "stale",
    "invalid",
    "unavailable",
    "conflict",
    "declaration-invalid",
  ]),
  selection: Schema.Array(Schema.Unknown),
  selectionDigest: Schema.NullOr(Schema.String),
  lockGeneration: Schema.NullOr(NonNegativeInt),
  lockDigest: Schema.NullOr(Schema.String),
  locked: Schema.Array(Schema.Unknown),
  environmentGeneration: NonNegativeInt,
});
const decodePreview = Schema.decodeUnknownOption(LibrarySelectionPreview);
const decodeOldPreview = Schema.decodeUnknownOption(OldPreview);
const decodeCheckoutPin = Schema.decodeUnknownOption(LibraryCheckoutPin);
const decodeOldCheckoutPin = Schema.decodeUnknownOption(OldCheckoutPin);
const decodeRevisionView = Schema.decodeUnknownOption(LibraryRevisionView);
const decodeOldRevisionView = Schema.decodeUnknownOption(
  Schema.Struct({ summary: Schema.Unknown, components: Schema.Array(Schema.Unknown) }),
);
const decodeLocalState = Schema.decodeUnknownOption(LibraryRevisionLocalState);

describe("library identities and package paths", () => {
  it.each([
    { name: "ASCII at the 255-byte bound", segment: "a".repeat(255), portable: true },
    { name: "85 three-byte characters (255 bytes)", segment: "字".repeat(85), portable: true },
    { name: "100 three-byte characters (300 bytes)", segment: "字".repeat(100), portable: false },
    { name: "64 four-byte characters (256 bytes)", segment: "😀".repeat(64), portable: false },
    { name: "a lone surrogate", segment: "a\ud800", portable: false },
    { name: "a Windows device name", segment: "aux.plugin", portable: false },
  ])("segment: $name", ({ segment, portable }) => {
    expect(isPortablePathSegment(segment)).toBe(portable);
  });

  it("restricts standing instructions to the matching markdown file", () => {
    const valid = Schema.is(LibraryManifestComponent);
    const component = { kind: "instructions", id: "rules", path: "instructions/rules.md" };
    expect(valid(component)).toBe(true);
    expect(valid({ ...component, path: "hooks/rules.md" })).toBe(false);
    expect(valid({ ...component, path: "instructions/other.md" })).toBe(false);
    expect(valid({ ...component, dependsOn: ["hook"] })).toBe(false);
  });
  it("bounds a package path by UTF-8 bytes", () => {
    const segment = "字".repeat(85);
    expect(isPortablePackagePath([segment, segment, segment, segment].join("/"))).toBe(true);
    expect(isPortablePackagePath([segment, segment, segment, segment, "x"].join("/"))).toBe(false);
  });

  it.each(["con", "aux.plugin", "lpt1", "nul.kit"])(
    "rejects %s as a package or component identity",
    (id) => {
      expect(isPackageId(id)).toBe(false);
      expect(isComponentId(id)).toBe(false);
    },
  );
});

describe("validateBrokerMcpHttpUrl", () => {
  const maxUrlPrefix = "https://mcp.example.com/";
  const exactMaxUrl = `${maxUrlPrefix}${"a".repeat(LIBRARY_BROKER_MCP_URL_MAX_BYTES - maxUrlPrefix.length)}`;

  it.each([
    {
      name: "DNS root path",
      url: "https://mcp.example.com/",
      ok: true,
      tuple: {
        origin: "https://mcp.example.com",
        hostname: "mcp.example.com",
        port: 443,
        pathname: "/",
      },
    },
    {
      name: "DNS nested path",
      url: "https://mcp.example.com/v1/mcp",
      ok: true,
      tuple: {
        origin: "https://mcp.example.com",
        hostname: "mcp.example.com",
        port: 443,
        pathname: "/v1/mcp",
      },
    },
    {
      name: "DNS custom port",
      url: "https://mcp.example.com:8443/v1/mcp",
      ok: true,
      tuple: {
        origin: "https://mcp.example.com:8443",
        hostname: "mcp.example.com",
        port: 8443,
        pathname: "/v1/mcp",
      },
    },
    {
      name: "IPv4 literal on non-443 port",
      url: "https://100.64.0.10:9443/mcp",
      ok: true,
      tuple: {
        origin: "https://100.64.0.10:9443",
        hostname: "100.64.0.10",
        port: 9443,
        pathname: "/mcp",
      },
    },
    {
      name: "IPv4 loopback literal",
      url: "https://127.0.0.1/",
      ok: true,
      tuple: { origin: "https://127.0.0.1", hostname: "127.0.0.1", port: 443, pathname: "/" },
    },
    {
      name: "IPv6 literal on custom port",
      url: "https://[fd7a:115c:a1e0::1]:8443/mcp",
      ok: true,
      tuple: {
        origin: "https://[fd7a:115c:a1e0::1]:8443",
        hostname: "[fd7a:115c:a1e0::1]",
        port: 8443,
        pathname: "/mcp",
      },
    },
    {
      name: "DNS trailing dot FQDN",
      url: "https://example.test./mcp",
      ok: true,
      tuple: {
        origin: "https://example.test.",
        hostname: "example.test.",
        port: 443,
        pathname: "/mcp",
      },
    },
    {
      name: "punycode IDN host",
      url: "https://xn--bcher-kva.example/mcp",
      ok: true,
      tuple: {
        origin: "https://xn--bcher-kva.example",
        hostname: "xn--bcher-kva.example",
        port: 443,
        pathname: "/mcp",
      },
    },
    {
      name: "dot-prefixed non-dot-segment name",
      url: "https://mcp.example.com/.well-known/..mcp",
      ok: true,
      tuple: {
        origin: "https://mcp.example.com",
        hostname: "mcp.example.com",
        port: 443,
        pathname: "/.well-known/..mcp",
      },
    },
    {
      name: "exact 2,048 UTF-8 byte boundary",
      url: exactMaxUrl,
      ok: true,
      tuple: {
        origin: "https://mcp.example.com",
        hostname: "mcp.example.com",
        port: 443,
        pathname: exactMaxUrl.slice("https://mcp.example.com".length),
      },
    },
    { name: "over 2,048 UTF-8 bytes", url: `${exactMaxUrl}a`, ok: false },
    { name: "empty string", url: "", ok: false },
    { name: "http scheme", url: "http://mcp.example.com/", ok: false },
    { name: "wss scheme", url: "wss://mcp.example.com/", ok: false },
    { name: "missing explicit root slash", url: "https://mcp.example.com", ok: false },
    { name: "uppercase host", url: "https://MCP.example.com/", ok: false },
    { name: "uppercase scheme", url: "HTTPS://mcp.example.com/", ok: false },
    { name: "explicit default port 443", url: "https://mcp.example.com:443/", ok: false },
    { name: "port zero", url: "https://mcp.example.com:0/", ok: false },
    { name: "userinfo with password", url: "https://user:pass@mcp.example.com/", ok: false },
    { name: "userinfo without password", url: "https://user@mcp.example.com/", ok: false },
    { name: "empty userinfo at-sign", url: "https://@mcp.example.com/", ok: false },
    { name: "query string", url: "https://mcp.example.com/mcp?token=1", ok: false },
    { name: "empty query delimiter", url: "https://mcp.example.com/mcp?", ok: false },
    { name: "fragment", url: "https://mcp.example.com/mcp#section", ok: false },
    { name: "empty fragment delimiter", url: "https://mcp.example.com/mcp#", ok: false },
    { name: "raw backslash in path", url: "https://mcp.example.com/a\\b", ok: false },
    { name: "encoded slash lowercase", url: "https://mcp.example.com/a%2fb", ok: false },
    { name: "encoded slash uppercase", url: "https://mcp.example.com/a%2Fb", ok: false },
    { name: "encoded backslash", url: "https://mcp.example.com/a%5cb", ok: false },
    { name: "dot segment", url: "https://mcp.example.com/a/./b", ok: false },
    { name: "dot-dot segment", url: "https://mcp.example.com/a/../b", ok: false },
    { name: "encoded dot segment", url: "https://mcp.example.com/a/%2e/b", ok: false },
    { name: "encoded dot-dot segment", url: "https://mcp.example.com/a/%2E%2e/b", ok: false },
    { name: "mixed encoded dot-dot segment", url: "https://mcp.example.com/a/.%2e/b", ok: false },
    { name: "double slash path delimiter", url: "https://mcp.example.com/a//b", ok: false },
    { name: "encoded control byte", url: "https://mcp.example.com/a%00b", ok: false },
    { name: "encoded newline byte", url: "https://mcp.example.com/a%0ab", ok: false },
    { name: "raw control character", url: "https://mcp.example.com/a\tb", ok: false },
    { name: "leading whitespace", url: " https://mcp.example.com/", ok: false },
    { name: "malformed percent sequence", url: "https://mcp.example.com/a%2", ok: false },
    { name: "invalid UTF-8 percent sequence", url: "https://mcp.example.com/a%ff", ok: false },
    { name: "non-punycode IDN host", url: "https://bücher.example/mcp", ok: false },
    { name: "non-canonical IPv4", url: "https://0177.0.0.1/", ok: false },
    { name: "non-canonical IPv6", url: "https://[0:0:0:0:0:0:0:1]/", ok: false },
    { name: "empty authority triple slash", url: "https:///example.test/mcp", ok: false },
    { name: "empty port after colon", url: "https://example.test:/mcp", ok: false },
    { name: "empty interior DNS label", url: "https://a..test/mcp", ok: false },
    { name: "dot-only host", url: "https://./mcp", ok: false },
    { name: "double trailing dot host", url: "https://example.test../mcp", ok: false },
    { name: "leading hyphen DNS label", url: "https://-bad.example/mcp", ok: false },
    { name: "trailing hyphen DNS label", url: "https://bad-.example/mcp", ok: false },
    { name: "underscore in DNS host", url: "https://bad_host.example/mcp", ok: false },
  ])("URL rule: $name", ({ url, ok, tuple }) => {
    const result = validateBrokerMcpHttpUrl(url);
    expect(result.ok).toBe(ok);
    if (ok && result.ok && tuple) {
      expect({
        origin: result.url.origin,
        hostname: result.url.hostname,
        port: result.url.port,
        pathname: result.url.pathname,
      }).toEqual(tuple);
    }
  });

  it.each([
    {
      name: "uppercase scheme/host and default port with outer spaces",
      raw: "  HTTPS://MCP.Example.COM:443  ",
      expected: "https://mcp.example.com/",
    },
    {
      name: "IDN punycode host",
      raw: "https://bücher.example/mcp",
      expected: "https://xn--bcher-kva.example/mcp",
    },
    {
      name: "IDN eszett host",
      raw: "https://faß.example/mcp",
      expected: "https://xn--fa-hia.example/mcp",
    },
    {
      name: "DNS trailing dot",
      raw: "https://example.test./mcp",
      expected: "https://example.test./mcp",
    },
    {
      name: "IPv6 compression and default port",
      raw: "https://[0:0:0:0:0:0:0:1]:443/mcp",
      expected: "https://[::1]/mcp",
    },
    { name: "IPv6 custom port", raw: "https://[::1]:9443/mcp", expected: "https://[::1]:9443/mcp" },
    {
      name: "IPv4 custom port",
      raw: "https://100.64.0.1:8443/mcp",
      expected: "https://100.64.0.1:8443/mcp",
    },
    { name: "dot-dot path segment", raw: "https://mcp.example.com/a/../b", expected: null },
    { name: "query string", raw: "https://mcp.example.com/mcp?a=1", expected: null },
    { name: "userinfo", raw: "https://user@mcp.example.com/", expected: null },
    { name: "http scheme", raw: "http://mcp.example.com/", expected: null },
    { name: "empty authority triple slash", raw: "https:///example.test/mcp", expected: null },
    { name: "empty port after colon", raw: "https://example.test:/mcp", expected: null },
    {
      name: "zero-padded custom port",
      raw: "https://mcp.example.test:0008443/mcp",
      expected: "https://mcp.example.test:8443/mcp",
    },
    {
      name: "zero-padded default port",
      raw: "https://mcp.example.test:00443/mcp",
      expected: "https://mcp.example.test/mcp",
    },
    {
      name: "zero-padded IPv6 custom port",
      raw: "https://[::1]:009443/mcp",
      expected: "https://[::1]:9443/mcp",
    },
    { name: "port above the range", raw: "https://mcp.example.test:65536/mcp", expected: null },
    {
      name: "zero-padded port above the range",
      raw: "https://mcp.example.test:0065536/mcp",
      expected: null,
    },
    { name: "port zero", raw: "https://mcp.example.test:000/mcp", expected: null },
    { name: "empty IPv6 port after colon", raw: "https://[::1]:/mcp", expected: null },
    {
      name: "trailing newline control character",
      raw: "https://example.test/mcp\n",
      expected: null,
    },
    { name: "leading tab control character", raw: "\thttps://example.test/mcp", expected: null },
    { name: "empty interior DNS label", raw: "https://a..test/mcp", expected: null },
    { name: "dot-only host", raw: "https://./mcp", expected: null },
    { name: "double trailing dot host", raw: "https://example.test../mcp", expected: null },
    { name: "leading hyphen DNS label", raw: "https://-bad.example/mcp", expected: null },
  ])("normalizeBrokerMcpHttpUrl: $name", ({ raw, expected }) => {
    expect(normalizeBrokerMcpHttpUrl(raw)).toBe(expected);
  });
});

describe("portable MCP server codecs and canonical bytes", () => {
  it.each([
    { header: "authorization", allowed: true },
    { header: "x-api-key", allowed: true },
    { header: "x-custom_token.1", allowed: true },
    { header: "a".repeat(64), allowed: true },
    { header: "a".repeat(65), allowed: false },
    { header: "X-Api-Key", allowed: false },
    { header: "host", allowed: false },
    { header: "content-length", allowed: false },
    { header: "transfer-encoding", allowed: false },
    { header: "connection", allowed: false },
    { header: "keep-alive", allowed: false },
    { header: "te", allowed: false },
    { header: "trailer", allowed: false },
    { header: "upgrade", allowed: false },
    { header: "proxy-authorization", allowed: false },
    { header: "proxy-connection", allowed: false },
    { header: "proxy-custom", allowed: false },
    { header: "cookie", allowed: false },
    { header: "set-cookie", allowed: false },
    { header: "accept", allowed: false },
    { header: "content-type", allowed: false },
    { header: "origin", allowed: false },
    { header: "sec-fetch-mode", allowed: false },
    { header: "mcp-session-id", allowed: false },
    { header: "bad header", allowed: false },
  ])("header rule: $header", ({ header, allowed }) => {
    expect(isValidBrokerMcpHeaderName(header)).toBe(allowed);
    if (!allowed && /^[a-z0-9-]+$/.test(header) && header.length <= 64) {
      expect(isForbiddenBrokerMcpHeader(header)).toBe(true);
    }
  });

  it("enforces strict broker HTTP and stdio schemas and separates them from legacy stdio", () => {
    const brokerStdio = {
      type: "stdio",
      activation: "broker",
      command: "mcp-docs",
      args: ["--read-only"],
    };
    const brokerHttpNone = {
      type: "http",
      url: "https://mcp.example.com/v1",
      auth: "none",
    };
    const brokerHttpSecret = {
      type: "http",
      url: "https://mcp.example.com/v1",
      auth: "secret",
      headers: {
        authorization: { secret: "DOCS_TOKEN" },
      },
    };
    const legacyStdio = {
      command: "node",
      args: ["./server.mjs"],
      env: { MODE: "dev", TOKEN: { secret: "DOCS_TOKEN" } },
    };

    expect(decodeBrokerStdio(brokerStdio)._tag).toBe("Some");
    expect(decodeBrokerHttp(brokerHttpNone)._tag).toBe("Some");
    expect(decodeBrokerHttp(brokerHttpSecret)._tag).toBe("Some");
    expect(decodeLegacyMcp(legacyStdio)._tag).toBe("Some");

    // Old strict native decoder rejects broker-stdio activation discriminator and HTTP definitions.
    expect(decodeLegacyMcp(brokerStdio)._tag).toBe("None");
    expect(decodeLegacyMcp(brokerHttpNone)._tag).toBe("None");
    expect(decodeLegacyMcp(brokerHttpSecret)._tag).toBe("None");
    expect(decodeBrokerMcp(legacyStdio)._tag).toBe("None");

    // Bounds and negative cases.
    expect(decodeBrokerHttp({ ...brokerHttpNone, headers: {} })._tag).toBe("None");
    expect(decodeBrokerHttp({ ...brokerHttpSecret, headers: {} })._tag).toBe("None");
    expect(
      decodeBrokerHttp({
        ...brokerHttpSecret,
        headers: { authorization: "literal-secret" },
      })._tag,
    ).toBe("None");
    const eightHeaders = Object.fromEntries(
      Array.from({ length: LIBRARY_BROKER_MCP_MAX_HEADERS }, (_, index) => [
        `x-h-${index}`,
        { secret: `SECRET_${index}` },
      ]),
    );
    expect(decodeBrokerHttp({ ...brokerHttpSecret, headers: eightHeaders })._tag).toBe("Some");
    expect(
      decodeBrokerHttp({
        ...brokerHttpSecret,
        headers: { ...eightHeaders, "x-h-8": { secret: "SECRET_8" } },
      })._tag,
    ).toBe("None");

    expect(decodeBrokerStdio({ ...brokerStdio, command: "./local-bin" })._tag).toBe("None");
    expect(decodeBrokerStdio({ ...brokerStdio, command: "-flag" })._tag).toBe("None");
    expect(decodeBrokerStdio({ ...brokerStdio, env: { A: "1" } })._tag).toBe("None");
    expect(decodeBrokerStdio({ ...brokerStdio, args: ["${T3_PACKAGE_ROOT}/x"] })._tag).toBe("None");
    expect(decodeBrokerStdio({ ...brokerStdio, args: ["line1\nline2"] })._tag).toBe("None");
    expect(
      decodeBrokerStdio({
        ...brokerStdio,
        args: ["a".repeat(LIBRARY_BROKER_MCP_ARG_MAX_BYTES)],
      })._tag,
    ).toBe("Some");
    expect(
      decodeBrokerStdio({
        ...brokerStdio,
        args: ["a".repeat(LIBRARY_BROKER_MCP_ARG_MAX_BYTES + 1)],
      })._tag,
    ).toBe("None");
    expect(
      decodeBrokerStdio({
        ...brokerStdio,
        args: Array.from({ length: LIBRARY_BROKER_MCP_MAX_ARGS }, (_, index) => `${index}`),
      })._tag,
    ).toBe("Some");
    expect(
      decodeBrokerStdio({
        ...brokerStdio,
        args: Array.from({ length: LIBRARY_BROKER_MCP_MAX_ARGS + 1 }, (_, index) => `${index}`),
      })._tag,
    ).toBe("None");
  });

  it("rejects duplicate keys, unicode-escaped duplicates, and excessive nesting in unambiguous JSON", () => {
    expect(parseUnambiguousJson('{"a":1,"b":2}')).toEqual({ ok: true, value: { a: 1, b: 2 } });
    expect(parseUnambiguousJson('{"a":1,"a":2}')).toEqual({ ok: false, reason: "duplicate-key" });
    expect(parseUnambiguousJson('{"url":"a","\\u0075rl":"b"}')).toEqual({
      ok: false,
      reason: "duplicate-key",
    });
    expect(parseUnambiguousJson('{"headers":{"x-a":1,"x-a":2}}')).toEqual({
      ok: false,
      reason: "duplicate-key",
    });
    const protoParsed = parseUnambiguousJson('{"__proto__":{"polluted":true}}');
    expect(protoParsed.ok).toBe(true);
    if (protoParsed.ok) {
      expect(Object.hasOwn(protoParsed.value as object, "__proto__")).toBe(true);
    }
    expect(parseUnambiguousJson(`${"[".repeat(40)}${"]".repeat(40)}`)).toEqual({
      ok: false,
      reason: "depth",
    });
    expect(parseUnambiguousJson('{"a":1} trailing')).toEqual({ ok: false, reason: "syntax" });
  });

  it("emits exact compact UTF-8 canonical JSON with recursively code-unit-sorted keys and LF", () => {
    expect(serializeCanonicalLibraryJson({ "2": "b", "10": "a", z: 1, a: { d: 2, c: 1 } })).toBe(
      '{"10":"a","2":"b","a":{"c":1,"d":2},"z":1}\n',
    );

    const secretHttp = buildAuthoredMcpPackageFiles({
      packageId: "acme.docs-mcp" as LibraryPackageId,
      componentId: "docs" as LibraryComponentId,
      name: "Docs MCP",
      version: "1.0.0",
      definition: {
        type: "http",
        url: "https://mcp.example.com/v1" as never,
        auth: "secret",
        headers: {
          "x-api-key": { secret: "DOCS_KEY" },
          authorization: { secret: "DOCS_AUTH" },
          "x-secondary": { secret: "DOCS_AUTH" },
        },
      },
    });
    expect(secretHttp).toEqual({
      ok: true,
      files: [
        {
          path: "t3-package.json",
          contents:
            '{"components":[{"id":"docs","kind":"mcp-server","name":"Docs MCP","path":"t3-mcp.json","requires":{"secrets":["DOCS_AUTH","DOCS_KEY"]}}],"name":"Docs MCP","packageId":"acme.docs-mcp","schemaVersion":1,"version":"1.0.0"}\n',
        },
        {
          path: LIBRARY_MCP_DEFINITION_FILE,
          contents:
            '{"auth":"secret","headers":{"authorization":{"secret":"DOCS_AUTH"},"x-api-key":{"secret":"DOCS_KEY"},"x-secondary":{"secret":"DOCS_AUTH"}},"type":"http","url":"https://mcp.example.com/v1"}\n',
        },
      ],
    });
    expect(LIBRARY_MCP_DEFINITION_MAX_BYTES).toBe(65_536);

    const emptyArgsStdio = buildAuthoredMcpPackageFiles({
      packageId: "acme.cli-mcp" as LibraryPackageId,
      componentId: "cli" as LibraryComponentId,
      name: "CLI MCP",
      definition: {
        type: "stdio",
        activation: "broker",
        command: "mcp-cli",
        args: [],
      },
    });
    expect(emptyArgsStdio).toEqual({
      ok: true,
      files: [
        {
          path: "t3-package.json",
          contents:
            '{"components":[{"id":"cli","kind":"mcp-server","name":"CLI MCP","path":"t3-mcp.json"}],"name":"CLI MCP","packageId":"acme.cli-mcp","schemaVersion":1}\n',
        },
        {
          path: "t3-mcp.json",
          contents: '{"activation":"broker","command":"mcp-cli","type":"stdio"}\n',
        },
      ],
    });

    // 64 args of 1,024 bytes each exceed the 64 KiB serialized definition cap.
    const oversizedStdio = buildAuthoredMcpPackageFiles({
      packageId: "acme.big-mcp" as LibraryPackageId,
      componentId: "big" as LibraryComponentId,
      name: "Big MCP",
      definition: {
        type: "stdio",
        activation: "broker",
        command: "mcp-big",
        args: Array.from({ length: LIBRARY_BROKER_MCP_MAX_ARGS }, () =>
          "a".repeat(LIBRARY_BROKER_MCP_ARG_MAX_BYTES),
        ),
      },
    });
    expect(oversizedStdio).toEqual({ ok: false, reason: "definition-too-large" });
  });

  it("keeps blockedMcp additive for pinned pre-V1 clients and keeps local state rollback-safe", () => {
    const rev = `sha256:${"a".repeat(64)}` as LibraryRevisionId;
    const pkg = "acme.docs-mcp" as LibraryPackageId;
    const comp = "docs" as LibraryComponentId;
    const projectId = ProjectId.make("project-1");

    const previewWire: unknown = JSON.parse(
      JSON.stringify({
        projectId,
        baseGeneration: 1,
        locked: [],
        changes: [],
        conflicts: [],
        blockedMcp: [
          { packageId: pkg, revisionId: rev, componentId: comp, reason: "broker-required" },
        ],
      }),
    );
    expect(decodePreview(previewWire)._tag).toBe("Some");
    expect(decodeOldPreview(previewWire)._tag).toBe("Some");

    const errorPayload = new LibraryOperationError({
      reason: "conflict",
      conflicts: [],
      blockedMcp: [
        { packageId: pkg, revisionId: rev, componentId: comp, reason: "broker-required" },
      ],
    });
    expect(errorPayload.reason).toBe("conflict");
    expect(errorPayload.blockedMcp).toHaveLength(1);

    const pinWire: unknown = JSON.parse(
      JSON.stringify({
        applies: "repository",
        status: "conflict",
        selection: [],
        selectionDigest: rev,
        lockGeneration: 1,
        lockDigest: null,
        locked: [],
        environmentGeneration: 0,
        blockedMcp: [
          { packageId: pkg, revisionId: rev, componentId: comp, reason: "broker-required" },
        ],
      }),
    );
    expect(decodeCheckoutPin(pinWire)._tag).toBe("Some");
    expect(decodeOldCheckoutPin(pinWire)._tag).toBe("Some");

    const localStateWire: unknown = JSON.parse(
      JSON.stringify({
        revisionId: rev,
        source: { kind: "portable" },
        importedAt: "2026-11-30T12:00:00.000Z",
      }),
    );
    expect(decodeLocalState(localStateWire)._tag).toBe("Some");

    const revisionWireBase = {
      summary: {
        packageId: pkg,
        revisionId: rev,
        name: "Docs MCP",
        version: "1.0.0",
        componentCount: 1,
        fileCount: 2,
        totalBytes: 256,
        importedAt: null,
      },
      components: [],
    };
    expect(decodeRevisionView(revisionWireBase)._tag).toBe("Some");
    const revisionWireWithMcp: unknown = JSON.parse(
      JSON.stringify({
        ...revisionWireBase,
        mcpDefinitions: [{ componentId: comp, kind: "legacy-stdio" }],
      }),
    );
    expect(decodeRevisionView(revisionWireWithMcp)._tag).toBe("Some");
    expect(decodeOldRevisionView(revisionWireWithMcp)._tag).toBe("Some");
  });
});

const decodeManifest = Schema.decodeUnknownSync(LibraryPackageManifest);
const supportManifest = (path: string) =>
  decodeManifest({
    schemaVersion: 1,
    packageId: "kit",
    components: [{ id: "component", kind: "support", path }],
  });

describe("manifest component paths", () => {
  it.each([
    { path: "skills/a", paths: ["skills/a/deep/x"], reason: undefined },
    { path: "README.md", paths: ["README.md"], reason: undefined },
    { path: "skills/a", paths: ["skills/ab/x"], reason: "missing-path" },
    { path: "skills/a", paths: [], reason: "missing-path" },
  ])("checks file and directory boundaries for $path with $paths", ({ path, paths, reason }) => {
    expect(checkLibraryManifestComponents(supportManifest(path), paths)?.reason).toBe(reason);
  });

  it("indexes the file table with linear path visits", () => {
    const components = Array.from({ length: 100 }, (_, index) => ({
      id: `s${index}`,
      kind: "skill",
      path: `skills/s${index}`,
    }));
    const manifest = decodeManifest({ schemaVersion: 1, packageId: "kit", components });
    const files = components.map(({ path }) => `${path}/SKILL.md`);
    let reads = 0;
    for (const [index] of components.entries()) {
      Object.defineProperty(files, index, {
        get: () => {
          reads++;
          return `skills/s${index}/SKILL.md`;
        },
      });
    }
    expect(checkLibraryManifestComponents(manifest, files)).toBeNull();
    expect(reads).toBeLessThanOrEqual(2 * files.length);
  });
});
