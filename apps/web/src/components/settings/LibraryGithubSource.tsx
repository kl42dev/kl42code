import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import type { LibrarySourceNotice } from "@t3tools/contracts/librarySource";
import {
  createLibrarySourceWorkflow,
  supportsLibrarySources,
} from "@t3tools/client-runtime/state/librarySourceWorkflow";
import { useGT } from "gt-react";
import { Fragment, useContext, useState, useSyncExternalStore } from "react";
import { library } from "../../state/library";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";

const HARNESS_LABELS = { codex: "Codex", claudeAgent: "Claude", omp: "OMP" } as const;

export function LibraryGithubSource(props: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly onImported: () => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const allowed = useAtomValue(library.importSource.permissionAtom(props.environmentId));
  const [workflow] = useState(() =>
    createLibrarySourceWorkflow({
      commands: library,
      registry,
      environmentId: props.environmentId,
      available: () =>
        supportsLibrarySources(
          registry.get(serverEnvironment.configValueAtom(props.environmentId)),
        ),
      onImported: () => props.onImported(),
    }),
  );
  const state = useSyncExternalStore(workflow.subscribe, workflow.getSnapshot);
  const [url, setUrl] = useState("");
  const [claudeDistribution, setClaudeDistribution] = useState(false);
  if (!supportsLibrarySources(config)) return null;
  const disabled = !allowed || !props.connected || state.busy;
  const noticeLabel = (code: LibrarySourceNotice["code"]) => {
    switch (code) {
      case "generated-manifest":
        return gt(
          "No t3-package.json: T3 generated one from the layout. It is part of the revision.",
        );
      case "rerooted":
        return gt("Placed under skills/ so harnesses can discover it. File bytes are unchanged.");
      case "claude-distribution":
        return gt("Author's Claude Code distribution: intended for Claude, not Codex or OMP.");
      case "agents-unsupported":
        return gt("Agents are kept but not supported by any harness projection yet.");
      case "hooks-unsupported":
        return gt("Hooks are kept but not supported by any harness projection yet.");
      case "automations-unsupported":
        return gt("Automations are kept but unsupported.");
      case "native-config-unsupported":
        return gt("Commands, rules, MCP and other native configuration are kept as files only.");
      case "nested-skills":
        return gt("SKILL.md files outside skills/NAME/ are kept as files only.");
      case "skills-skipped":
        return gt("Skill folders without a portable name are kept as files only.");
      case "executable-content":
        return gt("Executable or script files. Nothing is run during import.");
      case "gitlinks-skipped":
        return gt("Submodules are not downloaded.");
    }
  };
  const warningLabel = (warning: string) =>
    warning === "omp-description-compression"
      ? gt(
          "Description over 100 characters: OMP may shorten it with an extra background model request when the skill loads.",
        )
      : warning;
  const error = (() => {
    switch (state.error) {
      case null:
        return null;
      case "url-invalid":
        return gt(
          "Use a public https://github.com/OWNER/REPO/tree/REF/FOLDER URL without credentials, query or fragment.",
        );
      case "ref-not-found":
        return gt("Repository or ref not found. Only public repositories are supported.");
      case "ref-ambiguous":
        return gt("This URL matches more than one branch or tag. Use a commit URL instead.");
      case "path-not-found":
        return gt("Folder not found at that ref.");
      case "layout-mismatch":
        return gt(
          "No .claude-plugin/plugin.json in this folder, so it is not a Claude distribution.",
        );
      case "source-limit":
        return gt("Source exceeds the Library import limits (2047 files, about 7.5 MB).");
      case "source-unreachable":
        return gt("GitHub could not be reached from this environment.");
      case "rate-limited":
        return gt("GitHub rate limit reached. Try again later.");
      case "source-changed":
        return gt("Source changed. Inspect it again before importing.");
      case "source-invalid":
        return gt(
          "Source rejected: symlinks, credential-like files, unexpected content or no recognizable package.",
        );
      case "access-denied":
        return gt("This connection lacks permission for that Library operation.");
      default:
        return gt("Library request failed. Refresh and try again.");
    }
  })();
  const review = state.review;
  return (
    <div className="min-w-0 space-y-3 border-t border-border pt-3">
      <p className="text-sm font-medium">{gt("Import from GitHub")}</p>
      <p className="break-all text-xs text-muted-foreground">
        {gt(
          "Public github.com tree URL with a branch, tag or commit and an optional folder. This environment downloads only that folder at its exact commit and runs nothing. Requires settings.write.",
        )}
      </p>
      {!allowed && props.connected ? (
        <p className="break-all text-xs text-muted-foreground">
          {gt("This connection cannot import GitHub sources (settings.write required).")}
        </p>
      ) : null}
      <Input
        aria-label={gt("GitHub tree URL")}
        value={url}
        onChange={(event) => {
          setUrl(event.target.value);
          workflow.discard();
        }}
        disabled={state.busy || !props.connected}
      />
      <label className="flex items-center gap-2 text-xs text-muted-foreground">
        <Checkbox
          checked={claudeDistribution}
          disabled={state.busy}
          onCheckedChange={(checked) => {
            setClaudeDistribution(checked);
            workflow.discard();
          }}
        />
        {gt("Author's Claude Code distribution")}
      </label>
      <Button
        size="sm"
        variant="outline"
        disabled={disabled || !url.trim()}
        onClick={() =>
          void workflow.inspect(url.trim(), claudeDistribution ? "claude-distribution" : "package")
        }
      >
        {gt("Inspect GitHub source")}
      </Button>
      {error ? (
        <p role="alert" className="break-all text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {review ? (
        <div className="min-w-0 space-y-3 border-t border-border pt-3">
          <p className="break-all text-xs text-muted-foreground">
            {gt("Confirm exact revision import")}
          </p>
          <p className="break-all text-xs text-muted-foreground">
            {review.source.owner}/{review.source.repo} · {review.source.ref} →{" "}
            {review.source.commit} · /{review.source.path}
          </p>
          <p className="break-all text-xs text-muted-foreground">
            {review.summary.packageId} · {review.summary.version ?? ""} ·{" "}
            {review.manifest === "declared" ? gt("Declared manifest") : gt("Generated manifest")}
          </p>
          <p className="break-all text-xs text-muted-foreground">{review.summary.revisionId}</p>
          <p className="break-all text-xs text-muted-foreground">
            {gt("Files")}: {review.summary.fileCount} · {review.summary.totalBytes} B
          </p>
          <p className="break-all text-xs text-muted-foreground">
            {gt("Excluded entries")}: {review.excluded.join(", ") || "∅"}
          </p>
          {review.alreadyImported ? (
            <p className="break-all text-xs text-muted-foreground">
              {gt(
                "This revision is already imported. Confirm again to check and repair its files.",
              )}
            </p>
          ) : null}
          {review.sameVersionRevisions.length > 0 ? (
            <p className="break-all text-xs text-muted-foreground">
              {gt(
                "This version label already has different revisions. Existing revisions are retained.",
              )}
            </p>
          ) : null}
          {review.notices.map((notice) => (
            <p className="break-all text-xs text-muted-foreground" key={notice.code}>
              {noticeLabel(notice.code)} ({notice.count}): {notice.paths.join(", ")}
              {notice.count > notice.paths.length ? ", …" : ""}
            </p>
          ))}
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all text-xs">
            {review.files
              .map(
                (file) =>
                  `${file.path} · ${file.size} B · ${file.executable ? "x" : "-"} · ${file.sha256}`,
              )
              .join("\n")}
          </pre>
          {review.components.map((component) => (
            <p className="break-all text-xs text-muted-foreground" key={component.id}>
              {component.kind === "instructions" ? gt("Instructions") : component.kind} ·{" "}
              {component.id} · {component.closure.join(", ")} · {component.digest}
            </p>
          ))}
          <p className="break-all text-sm font-medium">
            {gt("Compatibility if the whole package is selected")}
          </p>
          {review.compatibility.map((entry) => {
            const unsupported = entry.components.filter((c) => c.status === "unsupported");
            return (
              <Fragment key={entry.harness}>
                <p className="break-all text-xs text-muted-foreground">
                  {HARNESS_LABELS[entry.harness]} ·{" "}
                  {entry.failure ??
                    gt("{projected} projected, {unsupported} unsupported", {
                      projected: entry.components.filter((c) => c.status === "projected").length,
                      unsupported: unsupported.length,
                    })}
                  {unsupported.length > 0
                    ? ` · ${unsupported.map((c) => `${c.componentId}: ${c.problem ?? ""}`).join(", ")}`
                    : ""}
                </p>
                {entry.components.flatMap((component) =>
                  component.warnings.map((warning) => (
                    <p
                      className="break-all text-xs text-muted-foreground"
                      key={`${component.componentId}:${warning}`}
                    >
                      {HARNESS_LABELS[entry.harness]} · {component.componentId} ·{" "}
                      {warningLabel(warning)}
                    </p>
                  )),
                )}
              </Fragment>
            );
          })}
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => void workflow.confirm()}
          >
            {gt("Import reviewed revision")}
          </Button>
          <Button size="sm" variant="outline" disabled={state.busy} onClick={workflow.discard}>
            {gt("Cancel import")}
          </Button>
        </div>
      ) : null}
      {state.imported ? (
        <p className="break-all text-xs text-muted-foreground">
          {gt("Imported revision")} · {state.imported.summary.packageId} ·{" "}
          {state.imported.summary.revisionId}
        </p>
      ) : null}
    </div>
  );
}
