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
As of 2026-12-25, the owner authorizes deploying verified changes and restarting
the HTTP server as needed without asking again. Preserve running consoles:
check their PIDs and run IDs before and after deployment. If the update could
interrupt a console, stop before deployment and ask the owner first.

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

Codex reads instructions/MCP from the chosen working directory and profile's
`config.toml`; the default profile is the local ycodex overlay. When importing
Garden sessions, configure the exact previous profile home, not this default.
Claude also reads the repository AGENTS.md and accepts `mcpConfigFile` in an
account or launch. CLI launches accept additional `instructions`; Claude
accepts `alias` as its native session name. Paths refer to existing local
files; no source configuration or credentials are copied from Garden.

## HTTP And MCP

- `GET /api/runtime/catalog`, `PUT /api/runtime/configuration`.
- `POST /api/runtime/consoles`: name/cwd, optional project/tags, explicit persistent,
  requestId, optional externalKey; returns an idle console.
  See [folder/TTL policy](console_projects_and_tags.md): Temp rejects persistence;
  services like Garden must use an existing owner-created manual folder.
- `POST /api/runtime/consoles/:id/runs`: requestId and launch containing
  provider/account/model/reasoningEffort/sessionRef/input, optional CLI
  instructions, Claude mcpConfigFile/alias, or phase-local Codex/Mimic
  mcpConfigFile/manifestFile, with recordingFile for Mimic. See
  [Symcode Lite runtime](symcode_lite_runtime.md).
- `GET /api/runtime/consoles/:id`, `/runs`, `/runs/:id`, `/runs/:id/events?after=N`.
- `POST /api/runtime/runs/:id/input` or `/stop`; `GET /operations/:requestId`.
- `GET/POST /api/runtime/sessions`; import references an exact CLI session.
- `POST /api/runtime/sessions/:sessionRef/rename` with `{name}`; MCP tool
  `runtime_rename_session({sessionRef,name})`. Name is one nonempty line up to
  200 characters. Returns `renamed`, `supported`, `message` and the exact
  sessionRef/provider/account/home/nativeSessionId/name. Codex uses native
  metadata RPC read/name-set/read without inference or session creation.
  Already-named sessions return supported=true, renamed=false. Unknown native
  identity, unavailable original profile, failed RPC or failed readback never
  return renamed=true. Claude/HTTP return supported=false; Claude launch alias
  remains supported separately. No console is restarted or source file edited.
- MCP exposes corresponding `runtime_*` tools and preserves existing names.

Run events/results are written by the worker independently of HTTP/viewers.
`agent-registry.json` stores slot/run/session/request references; per-run files
live under `agent-runs`. These are instance state, not project mywins/Markdown.
The ordinary terminal stream is not the Garden event API; user keystrokes are
not forwarded to the structured event channel.

### CLI Event Provenance

- `provider.activity`: data is `{channel:"stdout"|"stderr"}`. It comes only
  from CLI child-process output chunks, including incomplete lines. The first
  chunk emits immediately; subsequent chunks are throttled independently per
  channel to at most one event per 250 ms. No text, user keystrokes or synthetic
  idle heartbeat is emitted. Event `at` is the observation time for watchdogs.
- `provider.error`: data is the ORIGINAL parsed CLI protocol envelope, passed
  through the normal secret-redacting emit. Supported envelopes: `error`,
  `turn.failed`, `item.completed` with `item.type=error`, and a failed Claude
  `result`. Code/type/http_status/reset/window and other original fields remain
  at their original paths. No wrapper or quota classification is added.
  Assistant text, tool output, plain stderr and adapter/bootstrap exceptions
  are NOT promoted to provider errors. `run.error`/`turn.failed` remain the
  existing human-readable failure summary; use provider.error for provenance.
  An error item is diagnostic evidence, NOT necessarily a failed turn: Codex
  encodes configuration/deprecation warnings this way too. A nonempty final,
  native completion marker and CLI exit 0 are required for success. Explicit
  `error`/`turn.failed`, failed Claude results and nonzero exits remain failures,
  even if a successful final also appears. No warning keyword allowlist is used.
- `provider.exited` (CLI only): `{exitCode,signal,completionType}` records the
  child CLI close before adapter outcome classification. `completionType` is
  `turn.completed`, `result` or null; it identifies the observed native marker,
  not a success flag. `run.exited` remains the worker/wrapper outcome, so its
  exitCode alone is not evidence of the original CLI exit code. Spawn failure
  before a child close does not fabricate a provider.exited event.
- Codex `command_execution`: `item.started` -> `tool.started`, `item.updated`
  with aggregated output -> `tool.output`, `item.completed` -> `tool.completed`.
  Tool data retains `id`, `command`, `output`, and reported `exitCode`.
  Intermediate `output` is a cumulative SNAPSHOT, not a delta to concatenate;
  missing intermediate command is recovered from the matching start event.
  Metadata-only updates do not complete a tool. Claude Bash tool events and
  final aggregated outputs keep their existing format.

## External Panels

`GET/POST/PUT/DELETE /api/consoles/:id/control` reads/acquires/updates/releases
one service binding. POST: runId/serviceId/panel; PUT: runId/controlId and
optional panel (omit to renew). Panel is `{text,actions:[{id,label,dialog?}]}`;
dialog is `{title,text?,required?}`. It is plain text, not executable markup.
The yellow connection banner is shown even without a custom panel. The binding
expires 60 seconds after the last acquire or renewal, releasing the console
for another service without stopping the process. Reading or polling does not
renew it. After expiry the service must acquire a new binding.

**Disconnect** releases the binding immediately and prevents service reconnection
until the user selects **Allow reconnection**. This per-console choice persists
across HTTP restarts and is distinct from any service-defined pause. The local
UI uses `POST .../control/disconnect` with runId/controlId and
`POST .../control/allow-reconnect` with controlId. GET returns `disconnected`
with consoleId/serviceId/controlId while reconnecting is disabled.
`CONTROL_DISCONNECTED` means the service must wait for the user, not retry work
through another interface. It also rejects new external Runtime starts and
next-turn input on this slot. Existing runs, prior request receipts, manual
terminal input, and the UI Run button still work. This is not a general lock
on raw terminal input or stateless MCP operations.

`POST /api/consoles/:id/control/actions` takes runId/controlId/revision,
actionId/text/requestId and optional clickedAt (ISO timestamp). The UI always
supplies the original click/OK time on retries. Cancel generates no action. `GET
/api/runtime/control/events?serviceId=...` polls pending actions. `POST
/api/runtime/control/actions/:id` returns serviceId/status/message;
status is accepted/completed/rejected. MCP uses `console_control_*` tools.

Actions expire 180 seconds after the original click/OK, regardless of delivery
or ACK. Non-UI callers omitting clickedAt use the server's reception time.
Polling and retries do not extend the window. The queue is atomically replaced
without a backup retaining expired actions. All services are equal; bindings
do not block manual input or stateless MCP clients. runId and panel revision
prevent redirecting an old dialog to another execution. No task pause/cancel
semantics, role system or coordinator-generation protocol is added.

Lease expiry, action delivery and disconnect are covered by
`tests/externalControl.test.ts` and `tests/agentRuntime.test.ts`. Browser
verification on an isolated HTTP instance covered the banner without a custom
panel, a service-defined pause action, disconnect, input and explicit reconnect.

## Garden Integration

Garden's owner implements its AgentExecutor client; no Garden code is changed
here. Suggested sequence:

1. Read the catalog; configure the exact existing CLI profiles/MCP. Create a
   slot with persistent=true and a stable externalKey for the Garden agent.
2. Import an existing native session if needed. Start with a unique requestId;
   keep the returned run.id and sessionRef. On transport failure reconcile
   `/operations/:requestId`; do not launch a second execution blindly.
3. Poll run events with a cursor. Each event includes sequence, at, runId and
   requestId. Message events carry text; tool events carry id/command/output
   and, where reported, exitCode. Map these to Garden's runtime/watchdog events.
   Final run state holds result, usage/error and the actual frozen selection.
   pid is the durable worker PID, not a locally owned ChildProcess.
   Poll run state as well as events: a forcibly killed worker cannot append
   its own final event, but the host still reports the termination.
4. Bind the panel using consoleRunId (the terminal execution ID), not run.id
   (the LLM turn ID). Renew before 60 seconds. After expiry acquire again,
   but respect the owner's disconnect setting. Poll button events; deduplicate
   by action id, ACK accepted, then report completed/rejected. Check the event's
   original runId rather than redirecting it to another execution.
5. Only Garden implements pause, timer reset, cancellation explanation and
   CHAT. No button name executes a console command. No manual input event is
   sent to Garden. End of a completed LLM turn preserves the slot and panel;
   the next turn resumes the same session but gets new execution IDs.
6. A completed turn is not console closure. Read logical closedAt from
   `/runtime/consoles/:id`. Explicit Close/stop clears the binding; a changed
   startedAt means HTTP restarted and old bindings/pauses must not be restored.
   The process itself can still be running. Garden must clear its pause on
   closure/restart and restrict its pause MCP tools to direct user instructions.

An accepted action stops redelivery, so persist its outcome before ACK; if
processing is uncertain, reconcile by its stable id. Pull delivery is not an
exactly-once execution guarantee: the receiving service deduplicates effects.
No special coordinator fencing or role system is required.

## Verification

2026-12-06/07: TypeScript and isolated Vite production build passed. Full suite:
194 tests in 30 files passed (including pre-existing shell/cards/folders/clipboard/MCP
regressions). Real Windows ConPTY and yopenconsole tests retain the same worker
PID across HTTP ownership loss, resume the exact CLI session and kill a test
grandchild on explicit stop. A separate test refuses a session already owned
by an external CLI. Windows .cmd quoting is covered as well.
One repeated suite run exposed Windows EBUSY during old bootstrap-test directory
cleanup; bounded filesystem retries were added without relaxing its assertions.

On isolated port 4031 the compiled HTTP service used the OLD compiled terminal
host. A real PM2 restart of only this test HTTP app preserved shell/worker
PIDs, output, pending button delivery and exact resume. Browser checks covered
raw shell typing, dialog Cancel/OK, ACK vs completion, plain buttons, LLM
creation/resume, saved settings and desktop/mobile dark/light layouts. Completed
LLM output remains selectable after process exit rather than showing a command
overlay. Screenshots: `output/playwright/runtime-{panel,action-dialog,settings,
agent,created}-*.png`; audit/results under `data/agent-runtime-verification`.

Provider protocol/auth/error tests use fixture CLIs and local/mock HTTP, not
paid inference or real credential refresh. Real-account compatibility should
also be smoke-tested during each consumer's integration. In particular HTTP
adapters intentionally do not claim live steering, tools or remote CLI resume.

At initial pre-deployment verification, production 4011 had not been deployed
or restarted. Its dist hashes and PM2
PIDs (HTTP 54364, terminal host 23036) matched the before/after audit. Deployment
was pending the owner's separate confirmation (now granted; see deployment below).
Restart ONLY the HTTP service;
do not restart/update the terminal host, restore PM2, or auto-start consoles.

### Garden Event Follow-Up (2026-12-07)

Added the CLI event provenance contract above. Full regression suite: 203 tests
in 30 files passed; TypeScript passed. Windows tests on standard ConPTY and
yopenconsole cover persisted activity, original provider envelopes, separate
tool output/completion and the absence of activity events from manual terminal
input. Protocol tests also cover redaction and rejection of assistant/tool/plain
stderr quota claims as provider evidence.

Updated only the isolated HTTP app on 4031 after checking that no LLM worker
was active. Its running shell kept PID 67284; neither terminal host was
restarted. Compiled-worker smoke tests verified stdout/stderr activity, tool
lifecycle and the original error envelope through both HTTP and MCP. The test
slot was removed afterward. Results: `data/agent-runtime-verification/
followup-suite.json` and `followup-smoke.json`.

Production dist hashes still match the initial audit. Its OLD HTTP process
independently crashed at 00:19:49 MSK with EPERM while renaming a temporary
console-store file to `data/consoles.json` (jsonStore/ConsoleStore timer); PM2
automatically restarted it as PID 40272. This preceded the staging update at
00:33:24. No production restart/deployment command was issued in this follow-up;
the production terminal host remains PID 23036. This pre-existing persistence
failure was diagnosed read-only, not changed or deployed as part of the event
contract work.

### Native Session Rename Follow-Up (2026-12-07)

Added runtime_rename_session and the HTTP session rename route described above.
Codex metadata uses the same short-lived app-server connection helper as the
existing session bootstrap, without starting/resuming a turn or changing the
selected profile. The helper now waits for process/pipe closure after teardown;
regression tests assert that metadata children are gone before returning.

212 tests in 31 files and TypeScript passed. New tests cover HTTP/MCP parity,
idempotent actual-name checks, unavailable/original profile routing, explicit
Claude/HTTP unsupported, RPC unsupported/failure/readback mismatches, validation,
and preserving an active console's PID/runId during rename. Existing bootstrap,
providers, watchdog event provenance and terminal-host tests passed as well.

The installed `D:/ProgsReady/ycodex/current/bin/codex.exe` was also tested against
a separate temporary CODEX_HOME/YCODEX_HOME: create native metadata without a
model turn, rename, and verify the saved name from a new app-server process.
After an idle-window HTTP-only update of 4031, real native rename succeeded
through HTTP and its idempotent readback through MCP. The temporary profile and
test account were removed, leaving existing profiles/defaults unchanged. No
LLM worker was active at update; the existing shell retained PID 67284 and its
runId. Neither terminal host was restarted. Production dist hashes and PIDs
40272/23036 matched the before/after audit. Artifacts: `rename-suite.json`,
`rename-native.json`, `rename-staging.json` under the verification directory.

## Production Deployment (2026-12-07)

The owner authorized production deployment. Released source revision
`4c20bffaea4b049145aeaab602c960918961b636` at approximately 09:09 MSK on 4011.
Built into a separate release directory, backed up the old dist/configuration,
and copied only HTTP-owned modules plus client assets. Terminal-host, native
worker, terminal transport/protocol files and settings.json5 were not changed.
Only the existing PM2 `yconhost` HTTP app was restarted: PID 40272 -> 28664.
Production terminal host stayed PID 23036. No PM2 recovery/startup/save operation
was performed; PM2 composition and the independent 4031 test instance stayed as-is.

All 27 previously running owned consoles retained their PID and runId. Health
reports both HTTP and terminal host available. Runtime catalog exposes five
providers; MCP tools/list exposes runtime, native session rename, generic panel
and legacy shell tools. The rename route was checked with a nonexistent ID,
without renaming a user's session or invoking a model. A separate temporary
AGENTS_TEMP native shell completed an echo command through MCP with exitCode 0;
its slot and process were removed afterward. No LLM inference was run.

Playwright on production loaded the new burger actions and LLM runtime settings
dialog without console errors. The dialog was closed without saving any settings;
the user's existing browser/app windows were not reloaded or controlled. Existing
hashed assets were retained so already-open pages can continue until refreshed.
Screenshot: `output/playwright/production-agent-runtime-settings.png`.

Backup and deployment audit:
`data/deploy-backups/agent-runtime-2026-12-07T06-09-25-668Z` contains the previous
dist, selected configuration snapshots, before/after console inventories, release
manifest, result.json and smoke.json. Rollback uses this old HTTP code/client only,
not terminal host or saved console state. Never restore old console state over
live processes. Future builds must still avoid restarting the terminal host.

### Nonfatal CLI Diagnostics Follow-Up (2026-12-07)

Garden production acceptance run `3a8c762f-44d8-4117-a24f-c5e01b6b6449`
failed incorrectly after Codex emitted configuration-warning error items and
then its successful final. Codex's JSONL implementation maps ConfigWarning and
DeprecationNotice to error items while remaining Running. The native session
journal contains task_complete at 06:24:48 UTC. The old adapter did not retain
the child's exit code or native completion marker; its run.exited=1 is only the
wrapper failure, not proof of a native CLI failure. No user setting or historical
run/task was changed to hide the issue.

The adapter now separates diagnostic items from terminal failures and records
provider.exited as described above. 222 tests in 31 files and TypeScript passed.
Regressions cover warnings before/after completion, arbitrary diagnostic text,
redaction, missing/empty final, missing completion, nonzero exit, and terminal
Codex/Claude errors that remain failures despite a later successful final.
Windows ConPTY and yopenconsole tests verify the persisted worker outcome and
distinct CLI/wrapper exit codes alongside existing resume/HTTP-reconnect tests.

Only test HTTP 4031 was updated, with no active runtime workers. Its existing
shell retained PID 67284 and runId. Compiled-worker HTTP/MCP smoke checks passed:
warning + final/completion + exit 0 -> completed; same output + exit 7 -> failed;
real turn.failed + exit 1 -> failed. Original provider.error and provider.exited
are available through both interfaces. The temporary smoke console was removed,
and neither broker nor profiles/settings were changed. Artifacts:
`data/agent-runtime-verification/warning-suite.json` and `warning-smoke.json`.
This follow-up is NOT deployed to production 4011; fresh owner confirmation is
required before an HTTP-only update in a window without active runtime workers.

### Production Follow-Up (2026-12-11)

The owner approved the subsequent HTTP/UI rollout. Source b9bcb75, including
the nonfatal CLI diagnostic fix and mandatory text-confirmation operation,
was deployed to 4011 without active runtime workers. HTTP PID 33160 -> 16672;
terminal-host stayed PID 25496 with unchanged infrastructure files/settings.
All 22 running owned consoles retained PID/runId and stayed alive. Shell and
isolated real-YCodex/local-mock text smoke tests passed; test slots were removed.
Details and backup path: `docs/reliable_console_write.md`, Production Deployment.
