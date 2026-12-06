# LLM Runtime And External Control

Implementation source: the owner's approved input at
`D:/b/InfoVault/yconhost_docs/approved/agent-runtime-external-control.md`.
Garden remains a separate client; its task policy is not implemented here.

## Compatibility And Deployment

Existing shell, native CLI, logs, cards, folders, clipboard and MCP tools remain.
LLM turns run as ordinary owned processes through the existing terminal broker.
The broker protocol and its production executable do not need an update.
An HTTP restart reattaches existing consoles, including new agent workers.
Never restart `yconhost-terminal-host` for an HTTP/UI deployment.

Development builds and verification state belong under
`data/agent-runtime-verification`, not production `dist` or the main state.
Production deployment requires the owner's confirmation after verification.

## Selection And Accounts

`agent-runtime.json` in the instance data directory stores category defaults,
the principal default and profiles. Principal starts as Codex
`gpt-6.1-sol` / medium. Explicit selections are never silently rewritten.
The catalog marks models as configured, not a discovered latest list.
The burger offers New LLM console and LLM runtime settings.

Providers: Codex CLI, Claude Code, ChatGPT direct Responses/SSE as in
Symcode Lite, Ollama chat without agent tools, and JEV systemone/Choice.
All initial adapters are single-shot: no live steering is claimed. A next CLI
turn resumes the exact saved session; HTTP requests have no remote session ID.
UI uses a message/structured-input form, not fake optimistic terminal echo.

CLI accounts select CODEX_HOME/YCODEX_HOME or CLAUDE_CONFIG_DIR. HTTP profiles
reference credential files, never inline keys. ChatGPT uses the existing
Symcode Lite credential shape and authorized direct-use scope. JEV accepts
a key file. No login or paid request is made during catalog reads.

## HTTP And MCP

- `GET /api/runtime/catalog`, `PUT /api/runtime/configuration`.
- `POST /api/runtime/consoles`: name/cwd/project, explicit persistent,
  requestId, optional externalKey; returns an idle console.
- `POST /api/runtime/consoles/:id/runs`: requestId and launch containing
  provider/account/model/reasoningEffort/sessionRef/input.
- `GET /api/runtime/consoles/:id`, `/runs`, `/runs/:id`, `/runs/:id/events?after=N`.
- `POST /api/runtime/runs/:id/input` or `/stop`; `GET /operations/:requestId`.
- `GET/POST /api/runtime/sessions`; import references an exact CLI session.
- MCP exposes corresponding `runtime_*` tools and preserves existing names.

Run events/results are written by the worker independently of HTTP/viewers.
`agent-registry.json` stores slot/run/session/request references; per-run files
live under `agent-runs`. These are instance state, not project mywins/Markdown.
The ordinary terminal stream is not the Garden event API; user keystrokes are
not forwarded to the structured event channel.

## External Panels

`GET/POST/PUT/DELETE /api/consoles/:id/control` reads/acquires/updates/releases
one service binding. POST: runId/serviceId/panel; PUT: runId/controlId and
optional panel (omit to renew). Panel is `{text,actions:[{id,label,dialog?}]}`;
dialog is `{title,text?,required?}`. It is plain text, not executable markup.
TTL is 60 seconds. Expiry hides the panel without closing the process.

`POST /api/consoles/:id/control/actions` takes runId/controlId/revision,
actionId/text/requestId. Cancel generates no action. `GET
/api/runtime/control/events?serviceId=...` polls pending actions. `POST
/api/runtime/control/actions/:id` returns serviceId/status/message;
status is accepted/completed/rejected. MCP uses `console_control_*` tools.

Actions expire 180 seconds after acceptance, regardless of delivery or ACK.
Polling and retries do not extend the window. The queue is atomically replaced
without a backup retaining expired actions. All services are equal; bindings
do not block manual input or stateless MCP clients. runId and panel revision
prevent redirecting an old dialog to another execution. No task pause/cancel
semantics, role system or coordinator-generation protocol is added.
