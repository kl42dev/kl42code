# Qualify Claude Code context policy

The Claude driver in `apps/server/src/provider/Drivers/ClaudeDriver.ts` accepts evidence keyed by exact CLI version, normalized endpoint (first-party or a measured custom endpoint), selected model, and root model window, with no cloud-backend selector and `apiProvider: "firstParty"`. The Agent SDK probe in `apps/server/scripts/qualify-claude-context-policy.ts` measures the native behavior used by the adapter. Use a disposable, pre-authorized runner and an empty evidence directory on a POSIX host. Keep the evidence outside the repository.

## Start with zero turns

From the repository root, name the installed executable with `T3_CLAUDE_QUALIFICATION_BINARY`. Pass a new output directory whose parent already exists. The probe creates its own home, Claude configuration, workspace and temporary files there. For a first-party OAuth route it can use a `CLAUDE_CODE_OAUTH_TOKEN` already supplied to the disposable runner. To probe a custom endpoint, set both `T3_CLAUDE_QUALIFICATION_BASE_URL` (validated with the same request-equivalent normalizer as the adapter) and `T3_CLAUDE_QUALIFICATION_API_KEY_HELPER` (a command string); the probe writes them into its isolated `config/settings.json`, pins `ANTHROPIC_BASE_URL` in SDK flag settings, records only the normalized endpoint in the evidence, and exits before launch if only one is set. On custom-endpoint runs, before each launch (`--version`, `auth status`, each measured session, and reset), the probe verifies the host's managed-settings locations (macOS `/Library/Application Support/ClaudeCode/managed-settings.{json,d}` and `/Library/Managed Preferences/{<user>/,}com.anthropic.claudecode.plist`, Linux `/etc/claude-code/managed-settings.{json,d}`, Windows `C:\Program Files\ClaudeCode\managed-settings.{json,d}` and `HKLM`/`HKCU` `SOFTWARE\Policies\ClaudeCode`, plus Windows sources under WSL) and Unix-socket transport env vars (`ANTHROPIC_UNIX_SOCKET`, `CLAUDE_CODE_RUNNER_MODEL_SOCKET`), refusing that launch without spawning the CLI if any are present or unreadable and recording `managedSettings` and `transport` (never raw settings) on the launch's record. If isolated `auth status` fails, stop at `preflight.jsonl`. Keep login, credential files and the operator's configuration outside the procedure.

```sh
evidence=/absolute/path/to/existing/scratch-parent
export T3_CLAUDE_QUALIFICATION_BINARY="$(command -v claude)"
node apps/server/scripts/qualify-claude-context-policy.ts "$evidence/preflight" </dev/null
```

Use the cheapest available Haiku model on the account. Start with the exact dated or canonical ID selected for the qualification. A conventional 200K candidate is `claude-haiku-4-5`. A 1M candidate in the repository's catalog is `claude-haiku-5-5`. Treat a `[1m]` suffix as a separate selection and verify availability and price before sending it. Stop when the approved model cannot supply the requested window. The CLI invokes the requested Haiku ID without a fallback and pins Claude's internal model tiers to it.

Supply `--model` and `--model-window` to open a tool-free session and read `initializationResult()` followed by `getContextUsage({ detail: "summary" })`, before sending any prompt. `--launch-window` sets both the numeric flag setting and `CLAUDE_CODE_AUTO_COMPACT_WINDOW` in its flag environment, as the adapter does. Omit it for the default control. `--model-window` records the expected root model capacity. The summary reports the effective compaction window, which can differ from that capacity.

```sh
node apps/server/scripts/qualify-claude-context-policy.ts "$evidence/summary-200k" \
  --model claude-haiku-4-5 --model-window 200000 --launch-window 100000 </dev/null
```

Repeat the summary in an OS-level network-denied process to prove locality, for example with `/usr/bin/sandbox-exec -p '(version 1) (allow default) (deny network*)'` on macOS. Preserve the sandbox actually used and the exit status. Measure a cold launch under representative local load with no plugins or MCP servers and check the combined initialization and readback against the adapter's 5-second deadline. Check the release and model strings for dated, canonical and `[1m]` selections. Sample default, below 100,000, exactly 100,000, one below the model cap, equal to the model cap and above 1,000,000 where applicable. Readbacks establish the accepted configuration and time budget. Native boundary events establish the trigger.

## Bracket the native trigger

Adding `--records R` explicitly enables paid user turns in a query: by default 2 turns (one short-answer prompt loading all deterministic text, then one tiny follow-up), or `--turns N` (2 to 12) splitting the `R` records evenly across `N - 1` short-answer load turns (remainder on the first) followed by the tiny follow-up, stopping early once one further turn completes after an `auto` `compact_boundary`. Use the observed occupancy from the first run to calibrate the record count for each side. Keep the same model, fixture and flags for both sides. `--peer-window` opens a second session concurrently in the same config and workspace with the same fixture and a distinct launch window. `--reset` keeps the first session's synthetic transcript, waits for that process to exit and reopens the native ID with defaults, without sending another prompt. Compare the reset readback to a standalone default control.

```sh
node apps/server/scripts/qualify-claude-context-policy.ts "$evidence/trigger-pair-200k" \
  --model claude-haiku-4-5 --model-window 200000 --launch-window 100000 \
  --peer-window 125000 --records 4300 --reset </dev/null
```

The script records `primary.jsonl`, `peer.jsonl` and `reset.jsonl` as applicable. The selected native fields include summary occupancy, the root assistant's input and cache token counts, all `result.modelUsage` keys and windows and each `compact_boundary` with its trigger and before and after token counts. Provider account details, prompt and response text, and raw errors are excluded. Record the process result alongside each evidence file. Count every submitted turn, including a failed one, and keep room for paid compaction calls and any retries. A run allows at most 12 user sends across its sessions (up to 6 turns per session with `--peer-window`) plus native compaction. Stay within the approved aggregate turn and conversation budgets across runs.

- Use the root assistant's input plus cache reads and writes and the matching `result.modelUsage` window. Keep estimated summary occupancy separate from actual API input. If the root row or window cannot be matched, treat the case as unqualified.
- Require a successful below-threshold control without an auto boundary and a crossing with `trigger: "auto"` and measured pre- and post-compaction counts. Compare the boundary to `launchWindow - 33000` and preserve the exact observed bracket. If it differs from the adapter's calculation, stop with the reproduction. Repeat for each exact model and window. Only claim bounds and a reserve supported by the measured crossings.
- Compare both sessions' readbacks and outcomes against their own launch window. Compare run lifetimes and session IDs to establish that they overlap and stay distinct. Check the reset keeps its native ID and returns the instance, project or user default in the corresponding fixture.

## Exercise the adapter before adding a row

Use a disposable adapter fixture that admits only the candidate version and model. The existing `Claude native context policy` cases in `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts` give the attachment and policy inputs. The fake SDK cases are controls. Use the real query runner for qualification and record one trace per item. A headless T3 process, if needed, uses a new explicit `--base-dir` and the same isolated Claude environment.

1. Change one of two live sessions' thresholds and verify the other active session and a standalone CLI control retain their settings. Verify T3 safely reopens the original native ID, flushes the old transcript, preserves recent context and restores defaults on reset or bypass. Exercise held shell, monitor and native subagent work through deferral and eventual application. Exercise same-valued edits, compatible model or effort changes, flag environment preservation, normal permission-change refusal, fork, late exit and failed replacement. Keep each route and case's model calls inside the approved budget.
2. Use disposable settings for effective user and project `autoCompactEnabled: false`, `DISABLE_COMPACT`, `DISABLE_AUTO_COMPACT` and managed `policyHelper`, `autoCompactEnabled`, `autoCompactWindow`, `modelSettings` and env overrides. Include canonical, alias, dated and case-variant managed model keys. Compare CLI enablement and priority with T3's parked result. Preserve settings authority on the target machine.
3. Record positive route evidence (exact normalized endpoint and `apiProvider: "firstParty"`) from snapshot probing and actual SDK initialization in the workspace for each endpoint row you intend to add. Check alternate cloud selectors, stale versions, unqualified models or aliases, and mismatched endpoints (first-party vs custom, and non-default scheme, port, or path) for refusal before a prompt. Check OAuth and API-key or `apiKeyHelper` routes separately if the adapter would admit both, using isolated authorized credentials. Keep any route that lacks evidence outside the allowlist.
4. Qualify native Off separately with two sessions, a reset and manual `/compact`. T3's legacy Claude idle compaction is a separate path. oMLX requires its own CLI, backend version, exact endpoint and model proof.

Save the checklist with version, model, window, launch setting, counts and compaction outcome per evidence file. Add only the proven matrix to `verifiedClaudeContextPolicies` and pin the accepts and rejections in driver and adapter fixtures. If any gate contradicts the adapter, keep the row absent and report the reproduction. After integration, verify Context status, reset, idle compaction and reconnect in web, desktop, mobile and linked views.
