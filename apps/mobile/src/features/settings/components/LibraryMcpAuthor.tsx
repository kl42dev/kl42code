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
import { useGT } from "gt-react-native";
import { useContext, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { library } from "../../../state/library";
import { serverEnvironment } from "../../../state/server";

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
          "Enter a portable secret slot name (letters, numbers, dots, underscores, or hyphens), not a secret value.",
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
    <View className="gap-3 border-t border-border-subtle pt-3">
      <Text className="text-sm font-t3-semibold text-foreground">
        {gt("Author portable MCP package")}
      </Text>
      <Text selectable className="text-xs text-foreground-muted">
        {gt(
          "Save a portable broker MCP package into this environment's Library as data only. Secret header fields take secret slot names, never credential values. Broker MCP activation is off in this release; authored packages cannot be selected for sessions yet. Requires settings.write.",
        )}
      </Text>
      {!allowed && props.connected ? (
        <Text selectable className="text-xs text-foreground-muted">
          {gt("This connection cannot author MCP packages (settings.write required).")}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap gap-2">
        <Button
          size="compact"
          tone={transport === "http" ? "primary" : "secondary"}
          disabled={state.busy}
          onPress={() => {
            setTransport("http");
            workflow.clear();
          }}
          label={gt("Remote HTTP (HTTPS)")}
        />
        <Button
          size="compact"
          tone={transport === "stdio" ? "primary" : "secondary"}
          disabled={state.busy}
          onPress={() => {
            setTransport("stdio");
            workflow.clear();
          }}
          label={gt("Local stdio (broker)")}
        />
      </View>
      <AppTextInput
        accessibilityLabel={gt("Package ID")}
        placeholder={gt("Package ID (e.g. acme.linear)")}
        value={packageId}
        onChangeText={(value) => {
          setPackageId(value);
          workflow.clear();
        }}
        editable={!state.busy && props.connected}
        autoCapitalize="none"
        autoCorrect={false}
        className="min-h-11 rounded-xl bg-card px-3 text-base text-foreground"
      />
      <AppTextInput
        accessibilityLabel={gt("Package name")}
        placeholder={gt("Package name")}
        value={name}
        onChangeText={(value) => {
          setName(value);
          workflow.clear();
        }}
        editable={!state.busy && props.connected}
        className="min-h-11 rounded-xl bg-card px-3 text-base text-foreground"
      />
      <AppTextInput
        accessibilityLabel={gt("Component ID")}
        placeholder={gt("Component ID (e.g. linear)")}
        value={componentId}
        onChangeText={(value) => {
          setComponentId(value);
          workflow.clear();
        }}
        editable={!state.busy && props.connected}
        autoCapitalize="none"
        autoCorrect={false}
        className="min-h-11 rounded-xl bg-card px-3 text-base text-foreground"
      />
      <AppTextInput
        accessibilityLabel={gt("Version (optional)")}
        placeholder={gt("Version (optional, e.g. 1.0.0)")}
        value={version}
        onChangeText={(value) => {
          setVersion(value);
          workflow.clear();
        }}
        editable={!state.busy && props.connected}
        autoCapitalize="none"
        autoCorrect={false}
        className="min-h-11 rounded-xl bg-card px-3 text-base text-foreground"
      />
      {transport === "http" ? (
        <View className="gap-3">
          <AppTextInput
            accessibilityLabel={gt("MCP HTTPS URL")}
            placeholder={gt("https://mcp.example.com/v1")}
            value={url}
            onChangeText={(value) => {
              setUrl(value);
              workflow.clear();
            }}
            editable={!state.busy && props.connected}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            className="min-h-11 rounded-xl bg-card px-3 text-base text-foreground"
          />
          <View className="flex-row flex-wrap gap-2">
            <Button
              size="compact"
              tone={auth === "none" ? "primary" : "secondary"}
              disabled={state.busy}
              onPress={() => {
                setAuth("none");
                workflow.clear();
              }}
              label={gt("No authentication")}
            />
            <Button
              size="compact"
              tone={auth === "secret" ? "primary" : "secondary"}
              disabled={state.busy}
              onPress={() => {
                setAuth("secret");
                workflow.clear();
              }}
              label={gt("Secret headers")}
            />
          </View>
          {auth === "secret" ? (
            <View className="gap-3">
              {headers.map((row, index) => (
                <View className="gap-2 border-t border-border-subtle pt-2" key={row.id}>
                  <AppTextInput
                    accessibilityLabel={gt("Header name {index}", { index: index + 1 })}
                    placeholder={gt("Header name (e.g. authorization)")}
                    value={row.headerName}
                    onChangeText={(value) => {
                      setHeaders((current) =>
                        current.map((item) =>
                          item.id === row.id ? { ...item, headerName: value } : item,
                        ),
                      );
                      workflow.clear();
                    }}
                    editable={!state.busy && props.connected}
                    autoCapitalize="none"
                    autoCorrect={false}
                    className="min-h-11 rounded-xl bg-card px-3 text-base text-foreground"
                  />
                  <AppTextInput
                    accessibilityLabel={gt("Secret slot name {index}", { index: index + 1 })}
                    placeholder={gt("Secret slot name (e.g. API_TOKEN)")}
                    value={row.secretName}
                    onChangeText={(value) => {
                      setHeaders((current) =>
                        current.map((item) =>
                          item.id === row.id ? { ...item, secretName: value } : item,
                        ),
                      );
                      workflow.clear();
                    }}
                    editable={!state.busy && props.connected}
                    autoCapitalize="none"
                    autoCorrect={false}
                    className="min-h-11 rounded-xl bg-card px-3 text-base text-foreground"
                  />
                  <Button
                    size="compact"
                    tone="secondary"
                    disabled={state.busy || headers.length <= 1}
                    onPress={() => {
                      setHeaders((current) => current.filter((item) => item.id !== row.id));
                      workflow.clear();
                    }}
                    label={gt("Remove header")}
                  />
                </View>
              ))}
              <Button
                size="compact"
                tone="secondary"
                disabled={state.busy || headers.length >= LIBRARY_BROKER_MCP_MAX_HEADERS}
                onPress={() => {
                  const id = nextRowId;
                  setNextRowId((current) => current + 1);
                  setHeaders((current) => [...current, { id, headerName: "", secretName: "" }]);
                  workflow.clear();
                }}
                label={gt("Add header")}
              />
            </View>
          ) : null}
        </View>
      ) : (
        <View className="gap-3">
          <AppTextInput
            accessibilityLabel={gt("Command")}
            placeholder={gt("Bare executable name (e.g. linear-mcp)")}
            value={command}
            onChangeText={(value) => {
              setCommand(value);
              workflow.clear();
            }}
            editable={!state.busy && props.connected}
            autoCapitalize="none"
            autoCorrect={false}
            className="min-h-11 rounded-xl bg-card px-3 text-base text-foreground"
          />
          <View className="gap-2">
            {args.map((row, index) => (
              <View className="gap-2 border-t border-border-subtle pt-2" key={row.id}>
                <AppTextInput
                  accessibilityLabel={gt("Argument {index}", { index: index + 1 })}
                  placeholder={gt("Argument")}
                  value={row.value}
                  onChangeText={(value) => {
                    setArgs((current) =>
                      current.map((item) => (item.id === row.id ? { ...item, value } : item)),
                    );
                    workflow.clear();
                  }}
                  editable={!state.busy && props.connected}
                  autoCapitalize="none"
                  autoCorrect={false}
                  className="min-h-11 rounded-xl bg-card px-3 text-base text-foreground"
                />
                <Button
                  size="compact"
                  tone="secondary"
                  disabled={state.busy}
                  onPress={() => {
                    setArgs((current) => current.filter((item) => item.id !== row.id));
                    workflow.clear();
                  }}
                  label={gt("Remove argument")}
                />
              </View>
            ))}
            <Button
              size="compact"
              tone="secondary"
              disabled={state.busy || args.length >= LIBRARY_BROKER_MCP_MAX_ARGS}
              onPress={() => {
                const id = nextRowId;
                setNextRowId((current) => current + 1);
                setArgs((current) => [...current, { id, value: "" }]);
                workflow.clear();
              }}
              label={gt("Add argument")}
            />
          </View>
        </View>
      )}
      <Button
        tone="secondary"
        disabled={disabled}
        onPress={submit}
        label={gt("Author MCP package")}
      />
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      {state.authored ? (
        <Text selectable className="text-xs text-foreground-muted">
          {gt("Authored revision")} · {state.authored.summary.packageId} ·{" "}
          {state.authored.summary.revisionId} ·{" "}
          {gt("Saved as data only. Broker MCP activation is off in this release.")}
        </Text>
      ) : null}
    </View>
  );
}
