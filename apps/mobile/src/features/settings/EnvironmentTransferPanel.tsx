import { linkedEnvironmentTransferFailureMessage } from "@t3tools/client-runtime/state/peerLinks";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as DocumentPicker from "expo-document-picker";
import { File } from "expo-file-system";
import { msg, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import {
  AuthAccessWriteScope,
  AuthStandardClientScopes,
  decodeEnvironmentTransfer,
  type EnvironmentId,
  type EnvironmentTransfer,
  type LinkedEnvironmentTransferResult,
} from "@t3tools/contracts";
import {
  type EnvironmentTransferStatus,
  environmentTransferRouteLabel,
  environmentTransferRoutes,
  environmentTransferStatusLabel,
  environmentTransferUnavailableReason,
  linkedEnvironmentTransferSummary,
  previewEnvironmentTransfer,
  prepareLinkedEnvironmentTransfer,
} from "@t3tools/client-runtime/connection";
import * as DateTime from "effect/DateTime";
import { View, Share } from "react-native";
import { m } from "../../i18n/messages";
import { useEnvironments } from "../../state/environments";
import { environmentCatalog } from "../../connection/catalog";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { transferAuth, importTransfer } from "../../state/environmentTransfer";
import { useAtomCommand } from "../../state/use-atom-command";
import { useEnvironmentsWithScope } from "../../state/session";
import { AppTextInput } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Notice } from "../../components/ui/Notice";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { SettingsSection } from "./components/SettingsSection";

const INTERRUPTED = msg("Transfer interrupted. Check saved environments before trying again.");

async function settleTransfer(operation: () => Promise<void>, report: (message: string) => void) {
  try {
    await operation();
  } catch {
    report(m(INTERRUPTED));
  }
}

function formatExpiry(iso: string) {
  return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

interface ExportResult {
  readonly json: string | null;
  readonly count: number;
  readonly failed: ReadonlyArray<string>;
  readonly expiresAt: string | null;
}

interface ImportRow {
  readonly key: string;
  readonly label: string;
  readonly status: EnvironmentTransferStatus;
}

export function EnvironmentTransferPanel({
  onAddRoute,
}: {
  readonly onAddRoute: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const { environments } = useEnvironments();
  const candidates = [...catalog.entries.values()]
    .filter((entry) => entry.target._tag !== "TeamHostConnectionTarget")
    .map((entry) => ({
      environmentId: entry.target.environmentId,
      label: entry.target.label,
      routes: environmentTransferRoutes(entry),
      entry,
    }));
  const permitted = useEnvironmentsWithScope(candidates, AuthAccessWriteScope);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [exported, setExported] = useState<ExportResult | null>(null);
  const [exportError, setExportError] = useState("");
  const [json, setJson] = useState("");
  const [preview, setPreview] = useState<EnvironmentTransfer | null>(null);
  const [previewTime, setPreviewTime] = useState(0);
  const [importSource, setImportSource] = useState<EnvironmentId | null>(null);
  const [importError, setImportError] = useState("");
  const [pulled, setPulled] = useState<LinkedEnvironmentTransferResult | null>(null);
  const unavailable = pulled?.unavailable ?? [];
  const pull = useAtomCommand(peerLinkEnvironment.exportTransfer, { reportFailure: false });
  const [imported, setImported] = useState<ReadonlyArray<ImportRow> | null>(null);
  const [busy, setBusy] = useState<false | "export" | "import" | "pull">(false);
  const working = busy !== false;
  const running = useRef(false);
  const mint = useAtomCommand(transferAuth.createPairingCredential, { reportFailure: false });
  const importEnvironments = useAtomCommand(importTransfer, { reportFailure: false });
  const rows = preview
    ? previewEnvironmentTransfer(preview, new Set(catalog.entries.keys()), previewTime)
    : [];
  const readyCount = rows.filter((row) => row.status === "ready").length;
  const routeKey = (environmentId: EnvironmentId, url: string) => `${environmentId}:${url}`;
  const selectedRoutes = (candidate: (typeof candidates)[number]) =>
    candidate.routes.filter((route) => selected.has(routeKey(candidate.environmentId, route.url)));
  const exportCount = candidates.filter(
    (candidate) => permitted.has(candidate.environmentId) && selectedRoutes(candidate).length > 0,
  ).length;

  function setRoutes(keys: ReadonlyArray<string>, checked: boolean) {
    // An export belongs to the selection it was made from; never offer it for a different one.
    setExported(null);
    setSelected((previous) => {
      const next = new Set(previous);
      for (const key of keys) {
        if (checked) next.add(key);
        else next.delete(key);
      }
      return next;
    });
  }
  function changeJson(value: string) {
    setImportSource(null);
    setImported(null);
    setPulled(null);
    setJson(value);
    setPreview(null);
    setImportError("");
  }
  function inspect() {
    setPreviewTime(Date.now());
    setImported(null);
    try {
      setPreview(decodeEnvironmentTransfer(json));
      setImportError("");
    } catch {
      setPreview(null);
      setImportError(
        gt("Invalid environment JSON. Check the version, addresses and expiration dates."),
      );
    }
  }
  async function pullLinked(environmentId: EnvironmentId) {
    if (running.current) return;
    running.current = true;
    setBusy("pull");
    setImportSource(environmentId);
    setPreview(null);
    setJson("");
    setImported(null);
    setPulled(null);
    setImportError("");
    await settleTransfer(async () => {
      const result = await pull({
        environmentId,
        input: { excludeEnvironmentIds: [...catalog.entries.keys()] },
      });
      if (result._tag === "Failure") {
        setImportError(
          linkedEnvironmentTransferFailureMessage(squashAtomCommandFailure(result), resolve),
        );
        return;
      }
      const prepared = prepareLinkedEnvironmentTransfer(
        result.value,
        new Set(catalog.entries.keys()),
      );
      setPreviewTime(Date.now());
      setPreview(prepared.transfer);
      setPulled(prepared);
    }, setImportError);
    running.current = false;
    setBusy(false);
  }
  async function exportSelected() {
    if (running.current) return;
    running.current = true;
    setBusy("export");
    setExported(null);
    setExportError("");
    const environments: EnvironmentTransfer["environments"][number][] = [];
    const failed: string[] = [];
    await settleTransfer(async () => {
      for (const candidate of candidates) {
        const routes = selectedRoutes(candidate);
        if (!routes.length || !permitted.has(candidate.environmentId)) continue;
        const result = await mint({
          environmentId: candidate.environmentId,
          input: { label: gt("Environment transfer"), scopes: AuthStandardClientScopes },
        });
        if (result._tag === "Success")
          environments.push({
            environmentId: candidate.environmentId,
            label: candidate.label,
            routes,
            pairingCode: result.value.credential,
            expiresAt: DateTime.formatIso(result.value.expiresAt),
          });
        else failed.push(candidate.label);
      }
      setExported({
        json: environments.length ? JSON.stringify({ version: 1, environments }, null, 2) : null,
        count: environments.length,
        failed,
        expiresAt: environments.map((environment) => environment.expiresAt).sort()[0] ?? null,
      });
    }, setExportError);
    running.current = false;
    setBusy(false);
  }
  async function importSelected() {
    if (!preview || running.current) return;
    running.current = true;
    setBusy("import");
    await settleTransfer(async () => {
      const result = await importEnvironments(preview);
      if (result._tag === "Success")
        setImported(
          result.value.map((row, index) => ({
            key: `${row.environmentId}:${index}`,
            label: preview.environments[index]!.label,
            status: row.status,
          })),
        );
      else setImportError(gt("Import interrupted. Check saved environments before retrying."));
      setPreview(null);
      setJson("");
    }, setImportError);
    running.current = false;
    setBusy(false);
  }
  function chooseRoute(index: number, routeIndex: number) {
    setPreview((current) =>
      current
        ? {
            ...current,
            environments: current.environments.map((entry, i) =>
              i === index
                ? {
                    ...entry,
                    routes: [
                      entry.routes[routeIndex]!,
                      ...entry.routes.filter((_, r) => r !== routeIndex),
                    ],
                  }
                : entry,
            ),
          }
        : null,
    );
  }
  async function openFile() {
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: ["application/json", "text/plain"],
        copyToCacheDirectory: true,
      });
      if (result.canceled) return;
      const asset = result.assets[0];
      if (!asset) return;
      changeJson("");
      const file = new File(asset.uri);
      try {
        if (file.size > 1_000_000) {
          setImportError(gt("File is too large."));
          file.delete();
          return;
        }
        changeJson(await file.text());
      } catch {
        setImportError(gt("Could not read file."));
      }
      file.delete();
    } catch {
      changeJson("");
      setImportError(gt("Could not read file."));
    }
  }
  const importFailed = imported?.some(
    (row) => row.status !== "imported" && row.status !== "duplicate",
  );

  const importResult = (
    <>
      {unavailable.map((entry) => (
        <Notice
          key={entry.environmentId}
          tone="danger"
          message={`${entry.label}: ${entry.reason}`}
        />
      ))}
      {importError ? <Notice tone="danger" message={importError} /> : null}
      {preview ? (
        <SettingsSection title={gt("Preview")}>
          {rows.map(({ entry, status, key }, index) => (
            <View key={key}>
              <ListRowLayout
                icon="server.rack"
                label={entry.label}
                description={
                  status === "ready"
                    ? gt("Code expires at {time}", { time: formatExpiry(entry.expiresAt) })
                    : status === "duplicate"
                      ? gt("Already on this device, will be skipped")
                      : gt("Ask for a fresh export")
                }
                detail={resolve(environmentTransferStatusLabel[status])}
                disabled={status !== "ready"}
              />
              {status === "ready" && entry.routes.length > 1 ? (
                entry.routes.map((route, routeIndex) => (
                  <SelectionRow
                    key={route.url}
                    leading={<View />}
                    title={environmentTransferRouteLabel(route, resolve)}
                    subtitle={route.url}
                    selected={routeIndex === 0}
                    disabled={working}
                    onPress={() => chooseRoute(index, routeIndex)}
                  />
                ))
              ) : (
                <ListRowLayout
                  leading={<View />}
                  label={environmentTransferRouteLabel(entry.routes[0]!, resolve)}
                  description={entry.routes[0]!.url}
                  disabled={status !== "ready"}
                />
              )}
            </View>
          ))}
          <ListActionRow
            icon="tray.and.arrow.down"
            label={
              readyCount > 0
                ? gt("{count, plural, one {Import # environment} other {Import # environments}}", {
                    count: readyCount,
                  })
                : gt("Nothing to import")
            }
            disabled={working || readyCount === 0}
            loading={busy === "import"}
            onPress={() => void importSelected()}
          />
          <ListActionRow
            label={gt("Cancel")}
            disabled={working}
            onPress={() => {
              // The pasted JSON holds pairing codes; do not keep it after cancelling.
              setPreview(null);
              setJson("");
              setImportError("");
              setPulled(null);
            }}
          />
        </SettingsSection>
      ) : null}
      {imported ? (
        <SettingsSection
          title={gt("Import finished")}
          {...(importFailed
            ? {
                footer: gt(
                  "Successful imports are saved. For failures, check that the address is reachable from this device and ask for a fresh code if it expired or was already used.",
                ),
              }
            : {})}
        >
          {imported.map((row) => (
            <ListRowLayout
              key={row.key}
              label={row.label}
              detail={resolve(environmentTransferStatusLabel[row.status])}
            />
          ))}
        </SettingsSection>
      ) : null}
    </>
  );

  return (
    <View className="mt-5 gap-5">
      <SettingsSection
        title={gt("Add linked environments")}
        footer={gt(
          "Review linked machines, then connect directly from this device. Connect NetBird or Tailscale here when needed.",
        )}
      >
        {environments
          .filter(
            (environment) =>
              environment.connection.phase === "connected" &&
              environment.serverConfig?.environment.capabilities.peerDeviceSharing === true,
          )
          .map((environment) => (
            <PullLinkedAction
              key={environment.environmentId}
              environmentId={environment.environmentId}
              label={environment.label}
              disabled={working}
              loading={busy === "pull" && importSource === environment.environmentId}
              onPull={pullLinked}
            />
          ))}
        {pulled ? (
          <ListRowLayout
            leading={<View />}
            label={linkedEnvironmentTransferSummary(pulled, resolve)}
            description={gt("From {label}", {
              label:
                environments.find((environment) => environment.environmentId === importSource)
                  ?.label ?? gt("linked environment"),
            })}
          />
        ) : null}
      </SettingsSection>
      {importSource !== null ? importResult : null}
      <SettingsSection
        title={gt("Import environments")}
        footer={gt(
          "Open the file exported on another device or paste its contents. You can review each environment before anything is saved.",
        )}
      >
        <ListActionRow
          icon="doc.text"
          label={gt("Open JSON file")}
          disabled={working}
          onPress={() => void openFile()}
        />
        <View className="bg-grouped-card px-4 py-3">
          <AppTextInput
            accessibilityLabel={gt("Environment transfer JSON")}
            placeholder={gt("Or paste the exported JSON here")}
            multiline
            value={json}
            editable={!working}
            // Only a real edit may discard a pull result.
            onChangeText={(value) => {
              if (value !== json) changeJson(value);
            }}
            autoCapitalize="none"
            autoCorrect={false}
            className="max-h-48 min-h-24"
          />
        </View>
        {preview === null ? (
          <ListActionRow
            label={gt("Preview import")}
            disabled={working || !json}
            onPress={inspect}
          />
        ) : null}
      </SettingsSection>
      {importSource === null ? importResult : null}
      <SettingsSection
        title={gt("Export environments")}
        footer={gt(
          "Choose addresses the receiving device can reach; VPN addresses need NetBird or Tailscale there too. Each environment gets a one-time code valid for five minutes. Sign-ins and SSH settings stay here.",
        )}
      >
        {candidates.map((candidate) => {
          const allowed = permitted.has(candidate.environmentId);
          const keys = candidate.routes.map((route) =>
            routeKey(candidate.environmentId, route.url),
          );
          const chosen = keys.filter((key) => selected.has(key)).length;
          if (candidate.routes.length === 0)
            return (
              <View key={candidate.environmentId}>
                <ListRowLayout
                  icon="server.rack"
                  label={candidate.label}
                  description={environmentTransferUnavailableReason(candidate.entry, resolve)}
                  disabled
                />
                <ListActionRow
                  icon="plus"
                  label={gt("Add route")}
                  disabled={working}
                  onPress={() => onAddRoute(candidate.environmentId)}
                />
              </View>
            );
          return (
            <View key={candidate.environmentId}>
              {candidate.routes.length > 1 ? (
                <SelectionRow
                  role="checkbox"
                  icon="server.rack"
                  title={candidate.label}
                  subtitle={
                    !allowed
                      ? gt("Requires access management permission")
                      : chosen > 0 && chosen < keys.length
                        ? gt(
                            "{total, plural, one {{chosen} of # address selected} other {{chosen} of # addresses selected}}",
                            { chosen, total: keys.length },
                          )
                        : gt(
                            "{count, plural, one {All {count} address} other {All {count} addresses}}",
                            { count: candidate.routes.length },
                          )
                  }
                  selected={chosen === keys.length}
                  disabled={working || !allowed}
                  onPress={() => setRoutes(keys, chosen !== keys.length)}
                />
              ) : (
                <ListRowLayout
                  icon="server.rack"
                  label={candidate.label}
                  description={
                    allowed
                      ? gt("{count, plural, one {# address} other {# addresses}}", { count: 1 })
                      : gt("Requires access management permission")
                  }
                  disabled={!allowed}
                />
              )}
              {candidate.routes.map((route, index) => (
                <SelectionRow
                  key={route.url}
                  role="checkbox"
                  leading={<View />}
                  title={environmentTransferRouteLabel(route, resolve)}
                  subtitle={route.url}
                  selected={selected.has(keys[index]!)}
                  disabled={working || !allowed}
                  onPress={() => setRoutes([keys[index]!], !selected.has(keys[index]!))}
                />
              ))}
            </View>
          );
        })}
        <ListActionRow
          icon="square.and.arrow.up"
          label={
            exportCount > 1
              ? gt(
                  "{count, plural, one {Export {count} environment} other {Export {count} environments}}",
                  { count: exportCount },
                )
              : gt("Export")
          }
          disabled={working || exportCount === 0}
          loading={busy === "export"}
          onPress={() => void exportSelected()}
        />
      </SettingsSection>
      {exported?.json ? (
        <SettingsSection title={gt("Exported")}>
          <ListRowLayout
            label={gt(
              "{count, plural, one {# environment exported} other {# environments exported}}",
              { count: exported.count },
            )}
            description={
              exported.expiresAt
                ? gt("Codes work once and expire at {time}. Share this JSON privately.", {
                    time: formatExpiry(exported.expiresAt),
                  })
                : undefined
            }
          />
          <ListActionRow
            icon="square.and.arrow.up"
            label={gt("Share JSON")}
            onPress={() => void Share.share({ message: exported.json! })}
          />
        </SettingsSection>
      ) : null}
      {exported && exported.failed.length > 0 ? (
        <Notice
          tone="danger"
          message={gt(
            "Could not export {labels}. Access management and standard client permissions are required.",
            { labels: exported.failed.join(", ") },
          )}
        />
      ) : null}
      {exportError ? <Notice tone="danger" message={exportError} /> : null}
    </View>
  );
}

function PullLinkedAction({
  environmentId,
  label,
  disabled,
  loading,
  onPull,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly disabled: boolean;
  readonly loading: boolean;
  readonly onPull: (environmentId: EnvironmentId) => Promise<void>;
}) {
  const gt = useGT();
  const allowed = useAtomValue(peerLinkEnvironment.exportTransfer.permissionAtom(environmentId));
  return (
    <ListActionRow
      icon="tray.and.arrow.down"
      label={gt("Add environments from {label}", { label })}
      description={allowed ? undefined : gt("Requires all standard-client permissions")}
      disabled={disabled || !allowed}
      loading={loading}
      onPress={() => void onPull(environmentId)}
    />
  );
}
