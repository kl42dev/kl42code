import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  LIBRARY_BROKER_MCP_MAX_ARGS,
  LIBRARY_BROKER_MCP_MAX_HEADERS,
} from "@t3tools/contracts/library";
import {
  createLibraryMcpAuthorWorkflow,
  supportsLibraryMcpAuthor,
  type LibraryMcpAuthorDraft,
  type LibraryMcpAuthorHeaderRow,
} from "@t3tools/client-runtime/state/libraryWorkflow";
import { useGT } from "gt-react";
import { useContext, useState, useSyncExternalStore } from "react";
import { library } from "../../state/library";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

interface IndexedHeaderRow extends LibraryMcpAuthorHeaderRow {
  readonly id: number;
}

interface IndexedArgRow {
  readonly id: number;
  readonly value: string;
}

export function LibraryMcpAuthor(props: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly onAuthored: () => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const allowed = useAtomValue(library.authorMcpPackage.permissionAtom(props.environmentId));
  const [workflow] = useState(() =>
    createLibraryMcpAuthorWorkflow({
      commands: library,
      registry,
      environmentId: props.environmentId,
      available: () =>
        supportsLibraryMcpAuthor(
          registry.get(serverEnvironment.configValueAtom(props.environmentId)),
        ),
      onAuthored: () => props.onAuthored(),
    }),
  );
  const state = useSyncExternalStore(workflow.subscribe, workflow.getSnapshot);
  const [transport, setTransport] = useState<"http" | "stdio">("http");
  const [packageId, setPackageId] = useState("");
  const [name, setName] = useState("");
  const [version, setVersion] = useState("");
  const [componentId, setComponentId] = useState("");
  const [url, setUrl] = useState("");
  const [auth, setAuth] = useState<"none" | "secret">("none");
  const [nextRowId, setNextRowId] = useState(1);
  const [headers, setHeaders] = useState<ReadonlyArray<IndexedHeaderRow>>([
    { id: 0, headerName: "authorization", secretName: "" },
  ]);
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState<ReadonlyArray<IndexedArgRow>>([]);

  if (!supportsLibraryMcpAuthor(config)) return null;
  const disabled = !allowed || !props.connected || state.busy;

  const error = (() => {
    switch (state.error) {
      case null:
        return null;
      case "invalid-package-id":
        return gt(
          "Invalid package ID. Use lowercase letters, numbers, dots, underscores, or hyphens.",
        );
      case "invalid-name":
        return gt("Enter a package name (up to 256 characters).");
      case "invalid-version":
        return gt("Version must be at most 128 characters.");
      case "invalid-component-id":
        return gt(
          "Invalid component ID. Use lowercase letters, numbers, dots, underscores, or hyphens.",
        );
      case "invalid-url":
        return gt(
          "Use an https:// URL without credentials, query parameters, fragments, or relative path segments.",
        );
      case "headers-required":
        return gt("Add at least one secret header row, or switch authentication to None.");
      case "headers-too-many":
        return gt("At most 8 secret header rows are allowed.");
      case "invalid-header-name":
        return gt(
          "Header name is invalid or reserved (transport headers such as host, cookie, content-type, proxy-*, sec-*, and mcp-* are disallowed).",
        );
      case "duplicate-header-name":
        return gt("Each header name must be unique (case-insensitive).");
      case "invalid-secret-name":
        return gt(
          "Enter a secret slot name, not a secret value: capital letters, numbers, and underscores, starting with a letter (e.g. API_TOKEN).",
        );
      case "invalid-command":
        return gt(
          "Command must be a bare executable name without slashes or spaces (up to 128 characters).",
        );
      case "args-too-many":
        return gt("At most 64 arguments are allowed.");
      case "invalid-arg":
        return gt(
          "Arguments cannot exceed 1,024 UTF-8 bytes or contain control characters or template expressions.",
        );
      case "definition-too-large":
        return gt("MCP definition exceeds the 64 KiB limit.");
      case "source-invalid":
        return gt("MCP package rejected by the server. Check each field and try again.");
      case "access-denied":
        return gt("This connection lacks permission for that Library operation.");
      default:
        return gt("Library request failed. Refresh and try again.");
    }
  })();

  const submit = () => {
    const draft: LibraryMcpAuthorDraft =
      transport === "http"
        ? {
            transport: "http",
            packageId,
            name,
            version,
            componentId,
            url,
            auth,
            headers:
              auth === "secret"
                ? headers.map(({ headerName, secretName }) => ({ headerName, secretName }))
                : [],
          }
        : {
            transport: "stdio",
            packageId,
            name,
            version,
            componentId,
            command,
            args: args.map((row) => row.value),
          };
    void workflow.submit(draft);
  };

  return (
    <div className="min-w-0 space-y-3 border-t border-border pt-3">
      <p className="text-sm font-medium">{gt("Author portable MCP package")}</p>
      <p className="break-all text-xs text-muted-foreground">
        {gt(
          "Save a portable broker MCP package into this environment's Library as data only. Secret header fields take secret slot names, never credential values. Broker MCP activation is off in this release; authored packages cannot be selected for sessions yet. Requires settings.write.",
        )}
      </p>
      {!allowed && props.connected ? (
        <p className="break-all text-xs text-muted-foreground">
          {gt("This connection cannot author MCP packages (settings.write required).")}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant={transport === "http" ? "default" : "outline"}
          disabled={state.busy}
          onClick={() => {
            setTransport("http");
            workflow.clear();
          }}
        >
          {gt("Remote HTTP (HTTPS)")}
        </Button>
        <Button
          size="sm"
          variant={transport === "stdio" ? "default" : "outline"}
          disabled={state.busy}
          onClick={() => {
            setTransport("stdio");
            workflow.clear();
          }}
        >
          {gt("Local stdio (broker)")}
        </Button>
      </div>
      <Input
        aria-label={gt("Package ID")}
        placeholder={gt("Package ID (e.g. acme.linear)")}
        value={packageId}
        onChange={(event) => {
          setPackageId(event.target.value);
          workflow.clear();
        }}
        disabled={state.busy || !props.connected}
      />
      <Input
        aria-label={gt("Package name")}
        placeholder={gt("Package name")}
        value={name}
        onChange={(event) => {
          setName(event.target.value);
          workflow.clear();
        }}
        disabled={state.busy || !props.connected}
      />
      <Input
        aria-label={gt("Component ID")}
        placeholder={gt("Component ID (e.g. linear)")}
        value={componentId}
        onChange={(event) => {
          setComponentId(event.target.value);
          workflow.clear();
        }}
        disabled={state.busy || !props.connected}
      />
      <Input
        aria-label={gt("Version (optional)")}
        placeholder={gt("Version (optional, e.g. 1.0.0)")}
        value={version}
        onChange={(event) => {
          setVersion(event.target.value);
          workflow.clear();
        }}
        disabled={state.busy || !props.connected}
      />
      {transport === "http" ? (
        <div className="min-w-0 space-y-3">
          <Input
            aria-label={gt("MCP HTTPS URL")}
            placeholder={gt("https://mcp.example.com/v1")}
            value={url}
            onChange={(event) => {
              setUrl(event.target.value);
              workflow.clear();
            }}
            disabled={state.busy || !props.connected}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant={auth === "none" ? "default" : "outline"}
              disabled={state.busy}
              onClick={() => {
                setAuth("none");
                workflow.clear();
              }}
            >
              {gt("No authentication")}
            </Button>
            <Button
              size="sm"
              variant={auth === "secret" ? "default" : "outline"}
              disabled={state.busy}
              onClick={() => {
                setAuth("secret");
                workflow.clear();
              }}
            >
              {gt("Secret headers")}
            </Button>
          </div>
          {auth === "secret" ? (
            <div className="min-w-0 space-y-2">
              {headers.map((row, index) => (
                <div className="flex flex-wrap items-center gap-2" key={row.id}>
                  <Input
                    aria-label={gt("Header name {index}", { index: index + 1 })}
                    placeholder={gt("Header name (e.g. authorization)")}
                    value={row.headerName}
                    onChange={(event) => {
                      setHeaders((current) =>
                        current.map((item) =>
                          item.id === row.id ? { ...item, headerName: event.target.value } : item,
                        ),
                      );
                      workflow.clear();
                    }}
                    disabled={state.busy || !props.connected}
                  />
                  <Input
                    aria-label={gt("Secret slot name {index}", { index: index + 1 })}
                    placeholder={gt("Secret slot name (e.g. API_TOKEN)")}
                    value={row.secretName}
                    onChange={(event) => {
                      setHeaders((current) =>
                        current.map((item) =>
                          item.id === row.id ? { ...item, secretName: event.target.value } : item,
                        ),
                      );
                      workflow.clear();
                    }}
                    disabled={state.busy || !props.connected}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={state.busy || headers.length <= 1}
                    onClick={() => {
                      setHeaders((current) => current.filter((item) => item.id !== row.id));
                      workflow.clear();
                    }}
                  >
                    {gt("Remove header")}
                  </Button>
                </div>
              ))}
              <Button
                size="sm"
                variant="outline"
                disabled={state.busy || headers.length >= LIBRARY_BROKER_MCP_MAX_HEADERS}
                onClick={() => {
                  const id = nextRowId;
                  setNextRowId((current) => current + 1);
                  setHeaders((current) => [...current, { id, headerName: "", secretName: "" }]);
                  workflow.clear();
                }}
              >
                {gt("Add header")}
              </Button>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="min-w-0 space-y-3">
          <Input
            aria-label={gt("Command")}
            placeholder={gt("Bare executable name (e.g. linear-mcp)")}
            value={command}
            onChange={(event) => {
              setCommand(event.target.value);
              workflow.clear();
            }}
            disabled={state.busy || !props.connected}
          />
          <div className="min-w-0 space-y-2">
            {args.map((row, index) => (
              <div className="flex flex-wrap items-center gap-2" key={row.id}>
                <Input
                  aria-label={gt("Argument {index}", { index: index + 1 })}
                  placeholder={gt("Argument")}
                  value={row.value}
                  onChange={(event) => {
                    setArgs((current) =>
                      current.map((item) =>
                        item.id === row.id ? { ...item, value: event.target.value } : item,
                      ),
                    );
                    workflow.clear();
                  }}
                  disabled={state.busy || !props.connected}
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={state.busy}
                  onClick={() => {
                    setArgs((current) => current.filter((item) => item.id !== row.id));
                    workflow.clear();
                  }}
                >
                  {gt("Remove argument")}
                </Button>
              </div>
            ))}
            <Button
              size="sm"
              variant="outline"
              disabled={state.busy || args.length >= LIBRARY_BROKER_MCP_MAX_ARGS}
              onClick={() => {
                const id = nextRowId;
                setNextRowId((current) => current + 1);
                setArgs((current) => [...current, { id, value: "" }]);
                workflow.clear();
              }}
            >
              {gt("Add argument")}
            </Button>
          </div>
        </div>
      )}
      <Button size="sm" variant="outline" disabled={disabled} onClick={submit}>
        {gt("Author MCP package")}
      </Button>
      {error ? (
        <p role="alert" className="break-all text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {state.authored ? (
        <p className="break-all text-xs text-muted-foreground">
          {gt("Authored revision")} · {state.authored.summary.packageId} ·{" "}
          {state.authored.summary.revisionId} ·{" "}
          {gt("Saved as data only. Broker MCP activation is off in this release.")}
        </p>
      ) : null}
    </div>
  );
}
