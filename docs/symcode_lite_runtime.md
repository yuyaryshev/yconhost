# Symcode Lite Runtime

YConsole owns the worker, subprocess and stop operation. Lite uses the existing
Runtime HTTP routes or equivalent MCP tools. It does not spawn Codex/Mimic,
use PTY frames for JSON-RPC, or fall back to local execution.

## Account Selection

For the same YCodex wrapper and default profile as the `codexes` folder, select
`provider: "codex", account: "codexes"`. Both use `ycodex` and its default
`YCODEX_HOME` or `%USERPROFILE%/.ycodex-overlay`; the wrapper supplies its own
Windows startup options. Interactive folder commands and Runtime still use
different CLI modes (TUI vs single turn). Existing named profiles, model
defaults, and previously imported session identities remain unchanged. In
particular the existing production `codex/default` points at `.codex`; it is
not silently redirected.

Mimic requires a named `provider:"mimic"` account in the existing runtime
configuration. Configure `executable` as the real Node executable and
`args:[absolutePathToCompiledMimicIndex]`. YConsole appends
`--recording <recordingFile> app-server`. The catalog exposes an unconfigured
Mimic default without selecting it for existing callers. Use a stable build,
not an actively changing experiment directory for a persistent account.

## One Phase

1. `POST /api/runtime/consoles` / `runtime_create_console` with explicit
   `{requestId,name,cwd,persistent:false,project:"AGENTS_TEMP"}`.
2. `POST /api/runtime/consoles/:id/runs` with
   `{requestId,launch:{provider,account,input,mcpConfigFile,manifestFile,recordingFile?}}`
   (MCP `runtime_start` also takes `consoleId`). `input` is the whole prompt
   string. `recordingFile` and `manifestFile` are required for Mimic;
   `manifestFile` is optional for scoped Codex. Paths are existing absolute files.
3. `mcpConfigFile` is JSON `{"mcpServers":{"symcode_st1_MCP":{"command":"<node.exe>","args":["<stage-mcp.js>","--manifest","<manifest.json>"]}}}`.
   `{}` inside `mcpServers` means no MCP servers. The config is read and
   frozen at start; keep manifest/recording/server script files stable for the
   lifetime of a run. Manifest path becomes `SYMCODE_STAGE_MANIFEST` in the
   child and scoped Codex MCP environment. Mimic consumes the manifest and
   launches the declared phase MCP via its existing protocol.
4. Poll `GET /api/runtime/runs/:id/events?after=<cursor>` (MCP `runtime_events`)
   and `GET /api/runtime/runs/:id` (MCP `runtime_get`). The app-server adapter
   initializes, creates/resumes the specified thread, checks effective connected
   MCP names before the turn, then sends one `turn/start`. `mcp.ready` returns
   `{servers:[{name,tools:[name]}]}`. Observe `provider.activity`,
   `tool.started/completed`, `message.completed`, and final run state.
   Never treat transport ACK or a tool event as completion of the phase.
5. Stop through `POST /api/runtime/runs/:id/stop {requestId}` or
   `runtime_stop`. It stops only that run's tree. Wait for state `stopped`;
   forced stops need not contain a final event. For another phase, start a new
   run with a new requestId and its own config. Reconcile a lost response with
   `/api/runtime/operations/:requestId`.

Scoped Codex uses a private stdio app-server, not the interactive daemon.
Inherited MCP servers outside the phase are disabled in the thread override;
unexpected/unavailable MCP causes failure before sending the prompt. Use a
dedicated account for native profile-level policy or formal-control flags.
MCP restriction is not OS/network sandboxing and does not auto-approve
interactive API requests. The isolated adapter passes no permission override.
Unscoped Codex still uses the existing exec JSONL contract; Claude is unchanged.
Mimic requests no model inference, has no native session to resume and
implements one replay turn per run. No raw JSON-RPC tunnel, live steering,
recording construction or Lite planner behavior is implemented here.
