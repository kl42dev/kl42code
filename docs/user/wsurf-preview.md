# WSurf Agent Micro Window

WSurf Agent Micro Window lets agents drive a native WSurf window on your Mac instead of T3 Code's built-in preview browser.

## Requirements

- WSurf must be running on the same Mac as the T3 Code server.
- **Agent browser access** must remain enabled.
- A WSurf pairing token must be saved in T3 Code.

## Turn it on

1. Copy the pairing token from WSurf.
2. On desktop or web, open **Settings → Browser → Agent access** at environment scope (not a single project), turn on **WSurf Micro Window**, and paste the pairing token.
3. Leave **Socket path** empty to use the default path, or enter a custom path if WSurf listens elsewhere.

On mobile, open **Settings → Threads → Preview browser** with **All projects** selected to toggle **WSurf Micro Window** or update the pairing token.

## Behavior

- When WSurf is closed, unreachable, or missing a valid pairing token, agent browser calls return an error. T3 Code does not silently fall back to its built-in browser.
- **Take Over** and **Hand Back** controls live in the WSurf window.
