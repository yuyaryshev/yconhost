# Reliable Console Text Input

Owner request: 2026-12-11. This is input confirmation, unrelated to
approval/sandbox policy. Production deployment needs separate permission.

## Shared API With llm_entry_mcp

`POST /api/consoles/:id/input` body:
`{data:string, waitForUserConfirmation:boolean}`.
YConsole MCP `write_console` has the same fields plus `id`.
llm_entry's `yconsole_write` should forward them in ONE upstream call.

- Required boolean, no default. Omitted/null/string/number is an error BEFORE
  any console write. The earlier optional/raw-compatibility proposal was
  explicitly withdrawn by the owner on 2026-12-11. No raw fallback exists.
- `true`: paste plain text and observe it in the Codex/YCodex composer. Leave
  it as a human-confirmed draft, without Enter. A later human Enter is manual.
- `false`: one server operation pastes multiline text, observes the draft,
  waits out the paste-burst window, rechecks it, sends ONE Enter, then observes
  the TUI outcome. Clients must NOT send a second confirming Enter.

Before forwarding explicit true/false, llm_entry must check upstream
`tools/list`: `write_console.inputSchema.properties.waitForUserConfirmation`
must exist with type boolean, be listed in required, and have no default.
An old server ignores unknown fields and only
writes raw bytes; silently using it would recreate the incident. Fail closed
when capability is absent. Every caller must send the boolean explicitly.
Boolean values are not coerced from strings/null/numbers.

Explicit-mode response (also the JSON text of the MCP result):

```json
{"status":"submitted","writeAcknowledged":true,"submitKeySent":true,
 "evidence":"tui_history","runId":"...","message":"..."}
```

- `draft` / `composer`: the inserted draft was observed; no Enter sent.
- `submitted` / `tui_history`: composer cleared and a user-message transcript
  entry was observed. NOT proof of model delivery, generation or execution.
- `queued` / `tui_queue`: composer cleared and the TUI queue shows the input.
  This is weaker than a committed native user message.
- `unconfirmed` / `none`: delivery/submit could not be established. Inspect
  the target TUI/session. Never automatically replay text or confirmation.
- `error` / `none`: safe preflight refusal, such as an existing draft or an
  unsupported/unready target. Read message; transport/validation failures may
  instead use the existing HTTP error/MCP isError envelope.

writeAcknowledged describes paste ACK only. submitKeySent means the server
attempted its one Enter write, not that the application consumed it. Neither
boolean substitutes for status/evidence. A post-write disconnect is uncertain.

## Boundaries

Explicit text mode currently recognizes Codex/YCodex composers only. It refuses
shell commands, slash commands, unknown TUIs, dialogs and disabled input BEFORE
writing. Shell commands use run_console_command. Text is up to
64 KiB UTF-8, with CRLF/CR normalized to LF. Terminal control characters and
tabs are refused, not interpreted as keys. Bracketed paste preserves newlines.
The WebUI's human keystrokes use the existing raw WebSocket input channel or
the separate, explicitly named HTTP `/api/consoles/:id/raw-input` channel.
This is NOT a fallback from the required-boolean text operation and claims
only terminal-write ACK. Browser fallback and raw diagnostic callers were
updated to use that separate route; write_console exposes no raw mode.

Existing drafts are never cleared, appended to, or submitted by a new call.
Explicit operations on one console cannot overlap; raw HTTP/WebSocket/MCP
input and run_console_command refuse during this short operation. No hidden
retry queue or durable dispatcher is added. A changed/stopped console aborts
before further input; it never redirects Enter to a replacement session.

Observation waits are bounded (6 seconds per phase). Only reads are polled;
paste and Enter are each written at most once. A failed observation is NOT
permission to retry. Other independent native input can race with automation;
the draft is rechecked before Enter, but this is not an application-level
transaction or a promise to control arbitrary terminal clients.

## Verification

Unit tests cover delayed paste, an existing draft, lost Enter/transport ACK,
changed drafts, queue/transcript evidence, control injection, and unsupported
targets. The opt-in Windows test starts the installed Codex/YCodex executable
with --no-daemon, a NEW temporary profile/work directory and a loopback mock
Responses provider. It never uses production profiles or paid inference.
An ephemeral HTTP port and separate terminal host are closed after each run.

The test verifies native user records exactly once (original user_message or
paginated YCodex item_completed/UserMessage), multiline auto-submit, human
confirmation, foreign-draft refusal, busy/delayed input through MCP and large
Unicode pastes. Audit: `data/console-submit-verification/native-smoke.json`.

Run: `YCONHOST_TEST_REAL_CODEX=1 pnpm exec vitest run tests/consoleSubmit.windows.test.ts`
(set the environment variable using the local shell syntax). Optionally set
YCONHOST_TEST_CODEX_EXE to an installed compatible executable. Normal regression
runs skip the real-CLI test. No production 4011 or active experiment is changed.
