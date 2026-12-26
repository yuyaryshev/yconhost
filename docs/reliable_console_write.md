# Reliable Console Text Input

Owner request: 2026-12-11. This is input confirmation, unrelated to
approval/sandbox policy. For assigning work, prefer YTasks. The published
MCP hint is **Для задач агентам лучше ytasks!**

## Shared API With llm_entry_mcp

`POST /api/consoles/:id/input` body:
`{data:string, waitForUserConfirmation:boolean}`.
YConsole MCP `write_console` has the same fields plus `id`.
llm_entry's `yconsole_write` should forward them in ONE upstream call.

- Required boolean, no default. Omitted/null/string/number is an error BEFORE
  any console write. The earlier optional/raw-compatibility proposal was
  explicitly withdrawn by the owner on 2026-12-11. No raw fallback exists.
- `true`: refuse an existing draft. Otherwise paste plain text and observe it in the Codex/YCodex composer. Leave
  it as a human-confirmed draft, without Enter. A later human Enter is manual.
- `false`: one server operation pastes multiline text, observes the draft,
  waits out the paste-burst window, rechecks it, sends ONE Enter, then observes
  the TUI outcome. Clients must NOT send a second confirming Enter. When a
  supported draft already exists, temporarily park it and restore it without
  a second Enter. See below for the verification limits.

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

## Existing drafts (26 December 2026)

For an explicit `false` write, require a stable Codex composer, status line
with native session UUID, and verifiable line boundaries. Ctrl+A/E check
logical line ends before any cut. Ctrl+U parks text in the editor. Wait
for an empty same-session composer, perform the ordinary observed submission,
then restore only into an empty composer in that same run and session.
Use Ctrl+Y for one line or one bracketed paste for plain multiline drafts.
No OS clipboard, logging of draft content or extra Enter. This uses the
editor's kill buffer and does not restore its previous contents or cursor.

The optional boolean `draftRestored` describes restoration separately from
submission. False means inspect the console manually, **not** retry delivery.
A changed session, concurrent native input or lost connection can prevent
restoration. No automatic replay. Ambiguous drafts (including collapsed
pastes, images, empty lines, unverifiable wraps, or multiline drafts over
900 characters) are refused. Navigation during preflight may move the cursor.
Automatic YTasks delivery still requires empty Ready; it never borrows a draft.
Shell-command methods reject a recognized Codex composer, including drafts.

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
confirmation, refusal to replace a draft in confirmation mode, restoration
of single and multiline drafts, busy/delayed input through MCP and large
Unicode pastes. Audit: `data/console-submit-verification/native-smoke.json`.

Run: `YCONHOST_TEST_REAL_CODEX=1 pnpm exec vitest run tests/consoleSubmit.windows.test.ts`
(set the environment variable using the local shell syntax). Optionally set
YCONHOST_TEST_CODEX_EXE to an installed compatible executable. Normal regression
runs skip the real-CLI test. No production 4011 or active experiment is changed.

## Verified 2026-12-11

- Required boolean is enforced by MCP schema, HTTP, manager and text-operation
  validation. Missing/invalid values have no console read/write side effects.
- Regression suite: 245 passed, 1 opt-in native test skipped, 34 files. The
  opt-in test passed separately with installed YCodex 0.167.2+ycodex.psfix1.
  One initial default-parallel run timed out in the pre-existing yopenconsole
  runtime test; it passed separately and in the complete --maxWorkers=2 rerun.
  No old assertion was relaxed to hide that timeout.
- Real isolated HTTP on port 61537 verified missing-boolean refusal, multiline
  submit, a draft without native user input until a human Enter, foreign-draft
  refusal, busy/delayed generation, and a collapsed large Unicode paste. Every
  submitted message has exactly one canonical native UserMessage record.
- Imported the ACTUAL `llm_entry_mcp/src/yconsole-write.ts` client read-only
  into that isolated test: required-boolean capability discovery, auto-submit,
  human-confirmed draft and missing-boolean refusal all passed. Its status,
  evidence and ACK fields match this shared contract; it never appends Enter.
  Set YCONHOST_TEST_ENTRY_CLIENT to that file to repeat this interoperability
  check. No neighbor source/configuration was modified by the test.
- TypeScript and Vite production build passed into the separate directory
  `data/console-submit-verification/dist`. Vite reports its existing large-chunk
  advisory. Temporary test HTTP/mock servers, broker and CLI trees are stopped
  in teardown; isolated profiles/native evidence are retained for diagnosis.

No production HTTP, terminal-host, other console, PM2 recovery or Symcode
experiment was restarted/updated. This change deliberately breaks missing-mode
write_console callers; llm_entry and other callers must supply true/false and
must not silently use the old live host. Only an owner-approved HTTP/UI rollout
may enable it on 4011; the terminal-host protocol/executable is unchanged.

## Production Deployment 2026-12-11

After explicit owner approval, deployed source `b9bcb75` to 4011 at approximately
19:19 MSK. Built in a separate release directory, backed up the old dist and
configuration, and copied only the HTTP-owned allowlist plus UI assets. The new
consoleInput module is included. No runtime LLM workers were active at cutover.

Only PM2 yconhost HTTP restarted: PID 33160 -> 16672. Terminal-host retained PID
25496, its files/protocol stayed unchanged, and settings.json5 was not modified.
All 22 existing owned running consoles retained their PID/runId and remained
alive after both smoke tests. No PM2 save/recovery/startup operation was used.

Production tools/list requires the boolean with no default. A temporary native
shell roundtrip completed with exitCode 0. A second temporary YCodex used a new
profile, --no-daemon and a local mock Responses endpoint: multiline false was
submitted; true stayed a draft until simulated human Enter via raw-input;
foreign drafts and missing booleans were refused. Each intended message has
exactly one canonical native UserMessage. Both temporary slots/process trees
were removed afterward, and the mock HTTP server was closed. User profiles,
existing tasks, source folders and Symcode consoles were not manipulated.

2026-12-12: fixed YCodex's collapsed paste when ConPTY delivers the first
glyph separately. For a known empty composer, match the requested leading
glyph followed by a placeholder whose count covers the whole paste or its
remaining text. Unrelated or pre-existing text still refuses submission.
Recheck the unchanged draft and send Enter only once. The 1205-character
case reproduced with a 1204-character token and passed with one exact
native UserMessage after the fix. Deployed in `84b10b9`; a fresh production
1205-character smoke also committed once.

Backup/audit: `data/deploy-backups/agent-runtime-2026-12-11T16-19-29-184Z`
contains before/after inventories, manifest/result.json, shell smoke.json and
text-smoke.json. Rollback restores only its old HTTP/UI files, NEVER saved
console state or the running broker. LLM Entry received DEPLOY_DONE in its
existing CR; its own worker/gateway rollout remains with that project's owner.

## Draft rollout, 26 December 2026

YConsole b35affb: 307 tests passed, 3 skipped. Real isolated YCodex
e783d55 also passed the opt-in HTTP/MCP test. Playwright verified that
Draft shows three dots and no spinner. LLM Entry reported 1.18.2 / 523eab3
published and verified the hint in native tools/list and both Fluent views.

Production UI deployed. At staging time the unmanaged HTTP PID 23888 still
owned 4011 and advertised the old tools; the updated PM2 process PID 38548
was waiting for the listener. All 11 active PID/runId pairs and terminal-host
7096 remained unchanged. Handover completed on 26 December with 7251710:
PM2 and the 4011 listener matched (PID 9080), health was OK, all 16 runs
active at handover survived, and tools/list showed the YTasks hint on all
five input methods.
Backup: `data/deploy-backups/draft-b35affb`.
