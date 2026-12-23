import { describe, expect, it } from "vite-plus/test";
import {
  EnvironmentAuthorizationError,
  EnvironmentId,
  type ServerConfig,
} from "@t3tools/contracts";
import {
  LibraryOperationError,
  type LibraryAuthorMcpPackageInput,
  type LibraryImportView,
} from "@t3tools/contracts/libraryRpc";
import type {
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createLibraryCommands } from "./library.ts";
import {
  buildMcpAuthorRequest,
  createLibraryMcpAuthorWorkflow,
  supportsLibraryMcpAuthor,
  type LibraryMcpAuthorDraft,
} from "./libraryWorkflow.ts";

const environmentId = EnvironmentId.make("destination");
const authoredView: LibraryImportView = {
  summary: {
    packageId: "acme.linear" as LibraryPackageId,
    revisionId: `sha256:${"b".repeat(64)}` as LibraryRevisionId,
    name: "Linear MCP",
    version: "1.0.0",
    componentCount: 1,
    fileCount: 2,
    totalBytes: 256,
    importedAt: null,
  },
  components: [
    {
      id: "linear" as LibraryComponentId,
      kind: "mcp-server",
      exposedName: "Linear MCP",
      path: "t3-mcp.json",
      closure: ["linear" as LibraryComponentId],
      digest: `sha256:${"c".repeat(64)}`,
      requiredSecrets: ["LINEAR_TOKEN"],
    },
  ],
  repairedFileCount: 0,
};

describe("supportsLibraryMcpAuthor", () => {
  it("gates on environment.capabilities.libraryMcpAuthorV1 === true", () => {
    const withCap = {
      environment: { capabilities: { repositoryIdentity: true, libraryMcpAuthorV1: true } },
    } as Pick<ServerConfig, "environment">;
    const withoutCap = {
      environment: { capabilities: { repositoryIdentity: true } },
    } as Pick<ServerConfig, "environment">;
    expect(supportsLibraryMcpAuthor(withCap)).toBe(true);
    expect(supportsLibraryMcpAuthor(withoutCap)).toBe(false);
    expect(supportsLibraryMcpAuthor(null)).toBe(false);
    expect(supportsLibraryMcpAuthor(undefined)).toBe(false);
  });
});

describe("buildMcpAuthorRequest", () => {
  it("normalizes broker HTTP (none and secret) and broker stdio drafts cleanly", () => {
    const httpNone = buildMcpAuthorRequest({
      transport: "http",
      packageId: " acme.docs ",
      name: " Docs MCP ",
      version: "   ",
      componentId: " docs ",
      url: " https://DOCS.EXAMPLE.COM:443 ",
      auth: "none",
      headers: [],
    });
    expect(httpNone).toEqual({
      ok: true,
      input: {
        packageId: "acme.docs",
        componentId: "docs",
        name: "Docs MCP",
        definition: {
          type: "http",
          url: "https://docs.example.com/",
          auth: "none",
        },
      },
    });

    const httpSecret = buildMcpAuthorRequest({
      transport: "http",
      packageId: "acme.linear",
      name: "Linear MCP",
      version: "1.0.0",
      componentId: "linear",
      url: "https://127.0.0.1:8443/mcp",
      auth: "secret",
      headers: [
        { headerName: " Authorization ", secretName: " LINEAR_TOKEN " },
        { headerName: "X-Workspace", secretName: "LINEAR_WORKSPACE" },
      ],
    });
    expect(httpSecret).toEqual({
      ok: true,
      input: {
        packageId: "acme.linear",
        componentId: "linear",
        name: "Linear MCP",
        version: "1.0.0",
        definition: {
          type: "http",
          url: "https://127.0.0.1:8443/mcp",
          auth: "secret",
          headers: {
            authorization: { secret: "LINEAR_TOKEN" },
            "x-workspace": { secret: "LINEAR_WORKSPACE" },
          },
        },
      },
    });

    const stdioMinimal = buildMcpAuthorRequest({
      transport: "stdio",
      packageId: "acme.stdio",
      name: "Stdio MCP",
      componentId: "cli",
      command: " linear-mcp ",
      args: [],
    });
    expect(stdioMinimal).toEqual({
      ok: true,
      input: {
        packageId: "acme.stdio",
        componentId: "cli",
        name: "Stdio MCP",
        definition: {
          type: "stdio",
          activation: "broker",
          command: "linear-mcp",
        },
      },
    });

    const stdioArgs = buildMcpAuthorRequest({
      transport: "stdio",
      packageId: "acme.stdio",
      name: "Stdio MCP",
      componentId: "cli",
      command: "linear-mcp",
      args: ["--readonly", "--format=json"],
    });
    expect(stdioArgs).toEqual({
      ok: true,
      input: {
        packageId: "acme.stdio",
        componentId: "cli",
        name: "Stdio MCP",
        definition: {
          type: "stdio",
          activation: "broker",
          command: "linear-mcp",
          args: ["--readonly", "--format=json"],
        },
      },
    });
  });

  it("preserves __proto__ header rows as own properties standalone and beside ordinary headers", () => {
    const standalone = buildMcpAuthorRequest({
      transport: "http",
      packageId: "acme.proto",
      name: "Proto MCP",
      componentId: "proto",
      url: "https://example.test/mcp",
      auth: "secret",
      headers: [{ headerName: "__proto__", secretName: "PROTO_SLOT" }],
    });
    expect(standalone.ok).toBe(true);
    if (
      standalone.ok &&
      standalone.input.definition.type === "http" &&
      standalone.input.definition.auth === "secret"
    ) {
      expect(Object.keys(standalone.input.definition.headers)).toEqual(["__proto__"]);
      expect(
        Object.getOwnPropertyDescriptor(standalone.input.definition.headers, "__proto__")?.value,
      ).toEqual({
        secret: "PROTO_SLOT",
      });
    }

    const alongside = buildMcpAuthorRequest({
      transport: "http",
      packageId: "acme.proto",
      name: "Proto MCP",
      componentId: "proto",
      url: "https://example.test/mcp",
      auth: "secret",
      headers: [
        { headerName: "__proto__", secretName: "PROTO_SLOT" },
        { headerName: "x-test", secretName: "TEST_SLOT" },
      ],
    });
    expect(alongside.ok).toBe(true);
    if (
      alongside.ok &&
      alongside.input.definition.type === "http" &&
      alongside.input.definition.auth === "secret"
    ) {
      expect(Object.keys(alongside.input.definition.headers)).toEqual(["__proto__", "x-test"]);
      expect(
        Object.getOwnPropertyDescriptor(alongside.input.definition.headers, "__proto__")?.value,
      ).toEqual({
        secret: "PROTO_SLOT",
      });
      expect(alongside.input.definition.headers["x-test"]).toEqual({ secret: "TEST_SLOT" });
    }

    const duplicate = buildMcpAuthorRequest({
      transport: "http",
      packageId: "acme.proto",
      name: "Proto MCP",
      componentId: "proto",
      url: "https://example.test/mcp",
      auth: "secret",
      headers: [
        { headerName: "__proto__", secretName: "PROTO_SLOT" },
        { headerName: "__PROTO__", secretName: "OTHER_SLOT" },
      ],
    });
    expect(duplicate).toEqual({ ok: false, code: "duplicate-header-name" });
  });

  const baseHttp: Extract<LibraryMcpAuthorDraft, { transport: "http" }> = {
    transport: "http",
    packageId: "acme.linear",
    name: "Linear MCP",
    componentId: "linear",
    url: "https://mcp.linear.app/mcp",
    auth: "secret",
    headers: [{ headerName: "authorization", secretName: "LINEAR_TOKEN" }],
  };

  it.each<{ readonly label: string; readonly draft: LibraryMcpAuthorDraft; readonly code: string }>(
    [
      {
        label: "bad packageId",
        draft: { ...baseHttp, packageId: "Bad/Pkg" },
        code: "invalid-package-id",
      },
      { label: "empty name", draft: { ...baseHttp, name: "   " }, code: "invalid-name" },
      {
        label: "too-long version",
        draft: { ...baseHttp, version: "1".repeat(129) },
        code: "invalid-version",
      },
      {
        label: "bad componentId",
        draft: { ...baseHttp, componentId: "Bad/Comp" },
        code: "invalid-component-id",
      },
      {
        label: "http scheme",
        draft: { ...baseHttp, url: "http://mcp.linear.app/mcp" },
        code: "invalid-url",
      },
      {
        label: "query string",
        draft: { ...baseHttp, url: "https://mcp.linear.app/mcp?a=1" },
        code: "invalid-url",
      },
      {
        label: "secret auth with 0 headers",
        draft: { ...baseHttp, headers: [] },
        code: "headers-required",
      },
      {
        label: "secret auth with 9 headers",
        draft: {
          ...baseHttp,
          headers: Array.from({ length: 9 }, (_, i) => ({
            headerName: `x-h-${i}`,
            secretName: `SECRET_${i}`,
          })),
        },
        code: "headers-too-many",
      },
      {
        label: "forbidden host header",
        draft: { ...baseHttp, headers: [{ headerName: "Host", secretName: "LINEAR_TOKEN" }] },
        code: "invalid-header-name",
      },
      {
        label: "forbidden mcp- prefix header",
        draft: {
          ...baseHttp,
          headers: [{ headerName: "Mcp-Session-Id", secretName: "LINEAR_TOKEN" }],
        },
        code: "invalid-header-name",
      },
      {
        label: "forbidden proxy- prefix header",
        draft: {
          ...baseHttp,
          headers: [{ headerName: "Proxy-Authorization", secretName: "LINEAR_TOKEN" }],
        },
        code: "invalid-header-name",
      },
      {
        label: "case-fold duplicate headers",
        draft: {
          ...baseHttp,
          headers: [
            { headerName: "Authorization", secretName: "TOKEN_A" },
            { headerName: "authorization", secretName: "TOKEN_B" },
          ],
        },
        code: "duplicate-header-name",
      },
      {
        label: "invalid secret name",
        draft: {
          ...baseHttp,
          headers: [{ headerName: "authorization", secretName: "Bearer sk-123" }],
        },
        code: "invalid-secret-name",
      },
      {
        label: "broker stdio path command",
        draft: {
          transport: "stdio",
          packageId: "acme.stdio",
          name: "Stdio",
          componentId: "cli",
          command: "/usr/bin/linear-mcp",
          args: [],
        },
        code: "invalid-command",
      },
      {
        label: "broker stdio too many args",
        draft: {
          transport: "stdio",
          packageId: "acme.stdio",
          name: "Stdio",
          componentId: "cli",
          command: "linear-mcp",
          args: Array.from({ length: 65 }, (_, i) => `--a=${i}`),
        },
        code: "args-too-many",
      },
      {
        label: "broker stdio interpolation arg",
        draft: {
          transport: "stdio",
          packageId: "acme.stdio",
          name: "Stdio",
          componentId: "cli",
          command: "linear-mcp",
          args: ["${SECRET}"],
        },
        code: "invalid-arg",
      },
      {
        label: "broker stdio oversized 64 KiB definition",
        draft: {
          transport: "stdio",
          packageId: "acme.stdio",
          name: "Stdio",
          componentId: "cli",
          command: "linear-mcp",
          args: Array.from({ length: 64 }, () => "a".repeat(1024)),
        },
        code: "definition-too-large",
      },
    ],
  )("rejects $label with $code without echoing raw input", ({ draft, code }) => {
    const result = buildMcpAuthorRequest(draft);
    expect(result).toEqual({ ok: false, code });
  });
});

describe("createLibraryMcpAuthorWorkflow", () => {
  it("submits normalized input, invokes onAuthored without auto-selecting, and respects availability/errors", async () => {
    const registry = AtomRegistry.make();
    try {
      const commands = createLibraryCommands(
        Atom.runtime(Layer.empty as Layer.Layer<EnvironmentRegistry>),
      );
      const sent: Array<LibraryAuthorMcpPackageInput> = [];
      const callbacks: Array<LibraryImportView> = [];
      let available = true;
      let serverError: LibraryOperationError | EnvironmentAuthorizationError | null = null;
      const workflow = createLibraryMcpAuthorWorkflow({
        registry,
        environmentId,
        available: () => available,
        onAuthored: (view) => callbacks.push(view),
        commands: {
          authorMcpPackage: {
            ...commands.authorMcpPackage,
            run: (_, request) =>
              Effect.suspend(() => {
                expect(request.environmentId).toBe(environmentId);
                sent.push(request.input);
                if (serverError !== null) return Effect.fail(serverError);
                return Effect.succeed(authoredView);
              }),
          },
        },
      });

      const draft: LibraryMcpAuthorDraft = {
        transport: "http",
        packageId: "acme.linear",
        name: "Linear MCP",
        version: "1.0.0",
        componentId: "linear",
        url: "https://MCP.LINEAR.APP:443/mcp",
        auth: "secret",
        headers: [{ headerName: "Authorization", secretName: "LINEAR_TOKEN" }],
      };

      // Client validation failure never hits the server.
      await workflow.submit({ ...draft, url: "http://insecure.test/mcp" });
      expect(sent).toEqual([]);
      expect(workflow.getSnapshot()).toMatchObject({ error: "invalid-url", authored: null });

      // Valid submission sends normalized payload and invokes onAuthored.
      await workflow.submit(draft);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.definition).toEqual({
        type: "http",
        url: "https://mcp.linear.app/mcp",
        auth: "secret",
        headers: { authorization: { secret: "LINEAR_TOKEN" } },
      });
      expect(callbacks).toEqual([authoredView]);
      expect(workflow.getSnapshot()).toMatchObject({ error: null, authored: authoredView });

      // Server errors surface cleanly.
      serverError = new LibraryOperationError({ reason: "source-invalid" });
      await workflow.submit(draft);
      expect(workflow.getSnapshot()).toMatchObject({ error: "source-invalid", authored: null });

      serverError = new EnvironmentAuthorizationError({
        message: "Missing settings:write permission",
        requiredScope: "settings:write",
        requiredPermission: "settings:write",
      });
      await workflow.submit(draft);
      expect(workflow.getSnapshot()).toMatchObject({ error: "access-denied", authored: null });

      // When unavailable (older server / Team Host / missing permission), submit is a no-op.
      available = false;
      const before = sent.length;
      await workflow.submit(draft);
      expect(sent.length).toBe(before);
    } finally {
      registry.dispose();
    }
  });
});
