import { m } from "../../i18n/messages";
import { msg, useGT, useLocale, useMessages } from "gt-react";
import { linkedEnvironmentTransferFailureMessage } from "@t3tools/client-runtime/state/peerLinks";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useRef, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { CheckIcon, CopyIcon, DownloadIcon, FileJsonIcon, PlusIcon } from "lucide-react";
import {
  AuthAccessWriteScope,
  AuthStandardClientScopes,
  decodeEnvironmentTransfer,
  type EnvironmentId,
  type EnvironmentTransfer,
  type LinkedEnvironmentTransferResult,
  resolveEnvironmentMachineKind,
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
import { environmentCatalog } from "../../connection/catalog";
import { isDesktopLocalConnectionTarget } from "../../connection/desktopLocal";
import { namedClipboardTarget, useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import type { EnvironmentPresentation } from "../../state/environments";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { transferAuth, importTransfer } from "../../state/environmentTransfer";
import { useAtomCommand } from "../../state/use-atom-command";
import { useEnvironmentsWithScope } from "../../state/session";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { EnvironmentRow } from "./EnvironmentRow";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const STATUS_BADGE: Record<
  EnvironmentTransferStatus,
  "success" | "secondary" | "warning" | "error"
> = {
  ready: "success",
  imported: "success",
  duplicate: "secondary",
  expired: "warning",
  "route-unavailable": "warning",
  "code-rejected": "error",
  failed: "error",
};

const INTERRUPTED = msg("Transfer interrupted. Check saved environments before trying again.");

async function settleTransfer(operation: () => Promise<void>, report: (message: string) => void) {
  try {
    await operation();
  } catch {
    report(m(INTERRUPTED));
  }
}

function formatExpiry(iso: string, locale: string) {
  return new Date(iso).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
}

interface ExportResult {
  readonly json: string | null;
  readonly count: number;
  readonly failed: ReadonlyArray<string>;
  readonly expiresAt: string | null;
}

interface ImportResult {
  readonly rows: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly status: EnvironmentTransferStatus;
  }>;
}

export function EnvironmentTransferPanel({
  environments,
  onAddRoute,
}: {
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly onAddRoute: (environment: EnvironmentPresentation) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const resolve = useMessages();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const candidates = [...catalog.entries.values()]
    .filter((entry) => entry.target._tag !== "TeamHostConnectionTarget")
    .map((entry) => ({
      environmentId: entry.target.environmentId,
      label: entry.target.label,
      routes: environmentTransferRoutes(entry),
      entry,
    }));
  const presentations = new Map(
    environments.map((environment) => [environment.environmentId, environment]),
  );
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
  const [imported, setImported] = useState<ImportResult | null>(null);
  const [busy, setBusy] = useState<false | "export" | "import" | "pull">(false);
  const working = busy !== false;
  const running = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const mint = useAtomCommand(transferAuth.createPairingCredential, { reportFailure: false });
  const importEnvironments = useAtomCommand(importTransfer, { reportFailure: false });
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: namedClipboardTarget("environment JSON"),
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not copy environment JSON"),
          description: error.message,
        }),
      );
    },
  });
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
        setImported({
          rows: result.value.map((row, index) => ({
            key: `${row.environmentId}:${index}`,
            label: preview.environments[index]!.label,
            status: row.status,
          })),
        });
      else setImportError(gt("Import interrupted. Check saved environments before retrying."));
      setPreview(null);
      setJson("");
    }, setImportError);
    running.current = false;
    setBusy(false);
  }
  function chooseRoute(index: number, url: string) {
    setPreview((current) =>
      current
        ? {
            ...current,
            environments: current.environments.map((entry, i) => {
              if (i !== index) return entry;
              const routeIndex = entry.routes.findIndex((route) => route.url === url);
              if (routeIndex < 0) return entry;
              return {
                ...entry,
                routes: [
                  entry.routes[routeIndex]!,
                  ...entry.routes.filter((_, r) => r !== routeIndex),
                ],
              };
            }),
          }
        : null,
    );
  }
  function downloadJson(value: string) {
    const url = URL.createObjectURL(new Blob([value], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "t3-environments.json";
    link.click();
    URL.revokeObjectURL(url);
  }
  const importFailed = imported?.rows.some(
    (row) => row.status !== "imported" && row.status !== "duplicate",
  );

  const importResult = (
    <>
      {importError ? (
        <div className="px-3 py-2 sm:px-4">
          <p role="alert" className="text-xs text-destructive-foreground">
            {importError}
          </p>
        </div>
      ) : null}
      {unavailable.map((entry) => (
        <SettingsRow
          key={entry.environmentId}
          title={gt("{label}: unavailable", { label: entry.label })}
          description={entry.reason}
        />
      ))}
      {rows.map(({ entry, status, key }, index) => (
        <EnvironmentRow
          key={key}
          kind="server"
          label={entry.label}
          dimmed={status !== "ready"}
          subtitle={
            status === "ready"
              ? gt("Code expires at {time}", { time: formatExpiry(entry.expiresAt, locale) })
              : status === "duplicate"
                ? gt("Already on this device, will be skipped")
                : gt("Ask for a fresh export")
          }
          detail={
            status === "ready" && entry.routes.length > 1 ? (
              <div className="max-w-md pt-1.5">
                <Select
                  value={entry.routes[0]!.url}
                  disabled={working}
                  onValueChange={(url) => {
                    if (url !== null) chooseRoute(index, url as string);
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    aria-label={gt("Route for {label}", { label: entry.label })}
                  >
                    <SelectValue>
                      {(url: string) => {
                        const route = entry.routes.find((candidate) => candidate.url === url);
                        return route
                          ? `${environmentTransferRouteLabel(route)} · ${route.url}`
                          : url;
                      }}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {entry.routes.map((route) => (
                      <SelectItem key={route.url} value={route.url}>
                        {environmentTransferRouteLabel(route)} · {route.url}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : (
              <p className="truncate text-xs text-muted-foreground">
                {environmentTransferRouteLabel(entry.routes[0]!)} · {entry.routes[0]!.url}
              </p>
            )
          }
        >
          <Badge variant={STATUS_BADGE[status]}>{environmentTransferStatusLabel[status]}</Badge>
        </EnvironmentRow>
      ))}
      {preview ? (
        <div className="flex items-center justify-end gap-2 px-3 py-3 sm:px-4">
          <Button
            variant="ghost"
            size="sm"
            disabled={working}
            onClick={() => {
              // The pasted JSON holds pairing codes; do not keep it after cancelling.
              setPreview(null);
              setJson("");
              setImportError("");
              setPulled(null);
            }}
          >
            {gt("Cancel")}
          </Button>
          <Button
            size="sm"
            disabled={working || readyCount === 0}
            onClick={() => void importSelected()}
          >
            {busy === "import"
              ? gt("Importing…")
              : readyCount > 0
                ? gt("{count, plural, one {Import # environment} other {Import # environments}}", {
                    count: readyCount,
                  })
                : gt("Nothing to import")}
          </Button>
        </div>
      ) : null}
      {imported ? (
        <SettingsRow
          role="status"
          title={gt("Import finished")}
          description={
            importFailed
              ? gt(
                  "Successful imports are saved. For failures, check that the address is reachable from this device and ask for a fresh code if it expired or was already used.",
                )
              : undefined
          }
        >
          <ul className="pb-2">
            {imported.rows.map((row) => (
              <li key={row.key} className="flex items-center justify-between gap-3 py-1 text-xs">
                <span className="min-w-0 truncate text-foreground">{row.label}</span>
                <Badge variant={STATUS_BADGE[row.status]}>
                  {environmentTransferStatusLabel[row.status]}
                </Badge>
              </li>
            ))}
          </ul>
        </SettingsRow>
      ) : null}
    </>
  );

  return (
    <>
      <SettingsSection title={gt("Add linked environments")}>
        <SettingsRow
          title={gt("Use a connected environment’s links")}
          description={gt(
            "Review its linked machines, then connect directly from this device. VPN addresses require NetBird or Tailscale on this device.",
          )}
        />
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
        {pulled && importSource !== null ? (
          <SettingsRow
            role="status"
            title={linkedEnvironmentTransferSummary(pulled)}
            description={gt("From {label}", {
              label: presentations.get(importSource)?.label ?? gt("linked environment"),
            })}
          />
        ) : null}
        {importSource !== null ? importResult : null}
      </SettingsSection>
      <SettingsSection title={gt("Import environments")}>
        <SettingsRow
          title={gt("Environment JSON")}
          description={gt(
            "Open the file exported on another device or paste its contents. You can review each environment before anything is saved.",
          )}
          control={
            <>
              <input
                ref={fileInput}
                type="file"
                accept="application/json,.json"
                className="sr-only"
                tabIndex={-1}
                aria-hidden
                disabled={working}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (!file) return;
                  changeJson("");
                  if (file.size > 1_000_000) {
                    setImportError(gt("File is too large."));
                    return;
                  }
                  void file
                    .text()
                    .then(changeJson)
                    .catch(() => setImportError(gt("Could not read file.")));
                }}
              />
              <Button
                variant="outline"
                size="sm"
                disabled={working}
                onClick={() => fileInput.current?.click()}
              >
                <FileJsonIcon />
                {gt("Open file")}
              </Button>
            </>
          }
        >
          <div className="space-y-2 pt-1 pb-2">
            <Textarea
              aria-label={gt("Environment transfer JSON")}
              placeholder={gt("Or paste the exported JSON here")}
              value={json}
              disabled={working}
              onChange={(event) => changeJson(event.target.value)}
              rows={4}
            />
            {preview === null ? (
              <div className="flex justify-end">
                <Button variant="secondary" size="sm" disabled={working || !json} onClick={inspect}>
                  {gt("Preview import")}
                </Button>
              </div>
            ) : null}
          </div>
        </SettingsRow>
        {importSource === null ? importResult : null}
      </SettingsSection>
      <SettingsSection title={gt("Export environments")}>
        <SettingsRow
          title={gt("Share with another device")}
          description={gt(
            "Choose addresses the receiving device can reach; VPN addresses need NetBird or Tailscale there too. Each environment gets a one-time code valid for five minutes. Sign-ins and SSH settings stay here.",
          )}
          control={
            <Button disabled={working || exportCount === 0} onClick={() => void exportSelected()}>
              {busy === "export"
                ? gt("Exporting…")
                : exportCount > 1
                  ? gt("Export {count}", { count: exportCount })
                  : gt("Export")}
            </Button>
          }
        />
        {candidates.map((candidate) => {
          const presentation = presentations.get(candidate.environmentId);
          const allowed = permitted.has(candidate.environmentId);
          const keys = candidate.routes.map((route) =>
            routeKey(candidate.environmentId, route.url),
          );
          const chosen = keys.filter((key) => selected.has(key)).length;
          const canAddRoute =
            presentation !== undefined &&
            presentation.entry.target._tag !== "PrimaryConnectionTarget" &&
            !isDesktopLocalConnectionTarget(presentation.entry.target);
          return (
            <EnvironmentRow
              key={candidate.environmentId}
              kind={resolveEnvironmentMachineKind(presentation?.serverConfig ?? null)}
              label={candidate.label}
              dimmed={candidate.routes.length === 0}
              subtitle={
                candidate.routes.length === 0 ? (
                  // The reason is the whole point of this row, so it wraps instead of truncating.
                  <span className="whitespace-normal">
                    {environmentTransferUnavailableReason(candidate.entry)}
                  </span>
                ) : !allowed ? (
                  gt("Requires access management permission")
                ) : chosen > 0 ? (
                  gt(
                    "{total, plural, one {{chosen} of # address selected} other {{chosen} of # addresses selected}}",
                    { chosen, total: candidate.routes.length },
                  )
                ) : (
                  gt("{count, plural, one {# address} other {# addresses}}", {
                    count: candidate.routes.length,
                  })
                )
              }
              detail={
                candidate.routes.length > 0 ? (
                  <ul
                    className="pt-1.5"
                    aria-label={gt("Addresses for {label}", { label: candidate.label })}
                  >
                    {candidate.routes.map((route, index) => (
                      <li key={route.url}>
                        <label className="flex min-w-0 cursor-pointer items-center gap-2.5 py-1 has-data-disabled:cursor-default">
                          <Checkbox
                            checked={selected.has(keys[index]!)}
                            disabled={working || !allowed}
                            onCheckedChange={(checked) => setRoutes([keys[index]!], checked)}
                          />
                          <span className="w-16 shrink-0 text-xs font-medium text-foreground">
                            {environmentTransferRouteLabel(route)}
                          </span>
                          <span className="min-w-0 truncate text-xs text-muted-foreground">
                            {route.url}
                          </span>
                        </label>
                      </li>
                    ))}
                  </ul>
                ) : null
              }
            >
              {candidate.routes.length > 1 ? (
                <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground has-data-disabled:cursor-default">
                  {gt("All")}
                  <Checkbox
                    aria-label={gt("All addresses for {label}", { label: candidate.label })}
                    checked={chosen === keys.length}
                    indeterminate={chosen > 0 && chosen < keys.length}
                    disabled={working || !allowed}
                    onCheckedChange={(checked) => setRoutes(keys, checked)}
                  />
                </label>
              ) : candidate.routes.length === 0 && canAddRoute ? (
                <Button size="xs" variant="ghost-muted" onClick={() => onAddRoute(presentation)}>
                  <PlusIcon className="size-3" />
                  {gt("Add route")}
                </Button>
              ) : null}
            </EnvironmentRow>
          );
        })}
        {exported || exportError ? (
          <SettingsRow
            role="status"
            title={
              exportError
                ? gt("Export interrupted")
                : exported!.count > 0
                  ? gt(
                      "{count, plural, one {# environment exported} other {# environments exported}}",
                      { count: exported!.count },
                    )
                  : gt("Nothing exported")
            }
            description={
              exportError ||
              (exported!.expiresAt
                ? gt("Codes work once and expire at {time}. Send this JSON privately.", {
                    time: formatExpiry(exported!.expiresAt, locale),
                  })
                : undefined)
            }
            status={
              exported && exported.failed.length > 0 ? (
                <span className="text-destructive-foreground">
                  {gt(
                    "Could not export {labels}. Access management and standard client permissions are required.",
                    {
                      labels: exported.failed.join(", "),
                    },
                  )}
                </span>
              ) : undefined
            }
            control={
              exported?.json ? (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => copyToClipboard(exported.json!, undefined)}
                  >
                    {isCopied ? <CheckIcon /> : <CopyIcon />}
                    {isCopied ? gt("Copied") : gt("Copy JSON")}
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => downloadJson(exported.json!)}>
                    <DownloadIcon />
                    {gt("Download JSON")}
                  </Button>
                </>
              ) : undefined
            }
          />
        ) : null}
      </SettingsSection>
    </>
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
    <SettingsRow
      title={gt("Add environments from {label}", { label })}
      description={allowed ? undefined : gt("Requires all standard-client permissions")}
      control={
        <Button
          disabled={disabled || !allowed}
          aria-busy={loading}
          onClick={() => void onPull(environmentId)}
        >
          {loading ? gt("Loading…") : gt("Review linked environments")}
        </Button>
      }
    />
  );
}
