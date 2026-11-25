# WSurf Agent Micro Window

WSurf Agent Micro Window lets agents drive a native WSurf window on the server's Mac instead of T3 Code's built-in preview browser.

## Requirements

- WSurf must be running on the same Mac as the T3 Code server.
- **Agent browser access** must remain enabled.
- A WSurf pairing token must be saved on that environment.

## Turn it on

1. Copy the pairing token from WSurf.
2. On desktop or web, select the environment running WSurf (the server on that Mac — not **All environments** or a single project), then open **Settings → Browser → Agent access**.
3. Turn on **WSurf Micro Window**, paste the pairing token, and click **Save** (or press **Enter**).
4. Choose **WSurf access** for the tier T3 Code requests:
   - **Control** — pointer and keyboard.
   - **Development** — also appearance and viewport tools.
   - **Developer** — also run JavaScript (`preview_evaluate`).
5. Leave **Socket path** empty to use `WSURF_HOST_BRIDGE_SOCKET` or WSurf's default path, or enter a custom path if WSurf listens elsewhere.

On mobile, use the environment filter to select the environment running WSurf with **All projects** selected, then open **Settings → Threads → Preview browser** to toggle **WSurf Micro Window**, save the pairing token, or choose **WSurf access**.

## Behavior

- WSurf grants only what the pairing allows, and an already open Agent Micro Window keeps the tier it was opened with until it is closed.
- When WSurf is closed, unreachable, or missing a valid pairing token, agent browser calls return an error. T3 Code does not silently fall back to its built-in browser.
- **Take Over** and **Hand Back** controls live in the WSurf window.
