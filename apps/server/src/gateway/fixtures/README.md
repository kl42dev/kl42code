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

The spike's native logs pin the auxiliary requests, endpoint and stream flag. The full native
request bodies and acceptance of this catalog template at the alpha pin still need a
CLI replay. The tool rounds here model the raw protocol observations with gateway aliases.
The app-server `model/list` result is a separate fixture under `modelList` in Responses.
The alpha stock rows use a string for `apply_patch_tool_type`. The synthetic row keeps
the explicit `null` used by the wrapper verified at `0.167.0` pending alpha qualification.

For Codex, disable remote model discovery and Responses WebSocket in the gateway launch.
The optional request pins record what the spike observed when those features were enabled.
Responses compaction and Messages token counting remain unverified. The coding-plan
key entitlement, required upstream headers, tool continuation with vendor thinking state,
and the fidelity of real token reporting remain open for all vendor rows.
