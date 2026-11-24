# Model gateway wire fixtures

All request text, tool data, IDs and usage values are synthetic. The JSON specifies request
headers by name. Each exchange has a request body and an ordered list of SSE payloads.
Responses and Messages use each payload's `type` as the event name. Chat Completions
uses data-only events and the `[DONE]` sentinel.

| Fixture                                         | Pin and evidence                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Responses](responses.json)                     | Codex `0.171.0-alpha.13`. A local endpoint spike recorded the native POST, the optional catalog GET and the attempted WebSocket upgrade, and the two raw Responses requests with their SSE event order against OMP `18.22.0-ws.900009.2`.                                                                                                                            |
| [Codex model catalog](codex-model-catalog.json) | Synthetic `model_catalog_json` for the same Codex pin. Field shape follows the bundled `models` catalog in the ChatGPT.app CLI binary with SHA-256 `3b6d00deea5fabc50ad34be1872b8e4ead1638d23c68fabb7837edc07f0cf1e0`. An earlier local wrapper verified the local-file mechanism with Codex `0.167.0`. The spike's generic API list failed with `0.171.0-alpha.13`. |
| [Messages](messages.json)                       | Claude Code `2.1.330`, Agent SDK `0.3.321`. The same spike recorded the native `?beta=true` POST and the bearer header after environment pruning, and the raw Messages tool round trip.                                                                                                                                                                              |
| [Chat Completions](chat-completions.json)       | Synthetic GLM Flash upstream exchange shaped from OMP `5430519b0512`, including a final usage-only chunk after the stop chunk. [Source](../../../../../omp/packages/ai/src/providers/openai-completions.ts)                                                                                                                                                          |

The `nativeRequests` entries preserve sanitized shapes from loopback replays of the
pinned CLIs. The text request keeps a representative tool schema. The tool and resume
entries keep the history added to that request. The `exchanges` entries retain the
synthetic stream and usage cases. The separate `modelList` entry covers the app-server
response schema.

The pinned Codex accepted the catalog's explicit `null` apply-patch type and requires
instructions under `base_instructions` or `model_messages.instructions_template`. The
runtime substitutes its coding instructions for the fixture placeholder. The Claude
preset disables experimental betas and thinking before opening the SDK query. The
captured turn retains advisory effort, cache and metadata fields and text-only
system messages inside the conversation.

The gateway launch disables Codex remote model discovery and Responses WebSocket.
The optional request pins record the spike with those features enabled. Remaining
qualification covers compaction, token counting, coding-plan entitlement, live upstream
headers, tool continuation with vendor thinking state, and real token reporting.
