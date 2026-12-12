# Session Timeline

On-demand, read-only analysis of an existing native session log. The target
session is not resumed, stopped or sent input. The analysis itself uses a
temporary YConsole Runtime worker, not an independent process or a background
scan of sessions.

## HTTP And MCP

- HTTP `POST /api/runtime/session-timeline` with JSON `{"sessionId":"<native UUID>"}`.
- MCP `session_timeline({sessionId})`. Parse the JSON text in
  `result.content[0].text` exactly as the HTTP response. Both return the same
  structure. MCP errors use `result.isError=true` and JSON error text.
- This is the native Codex/YCodex or Claude UUID, not a YConsole console ID,
  Runtime run ID or sessionRef. Lookup is limited to configured local profile
  homes (Codex sessions/archived_sessions and Claude projects), not arbitrary
  paths. Aliases to the same file are deduplicated. Different matching files
  give an ambiguity error. Remote/API sessions without native logs are not
  supported. Append/rewrite checks operate on the log, not terminal output.

```json
{
  "schemaVersion": 1,
  "sessionId": "01a2686c-6a38-7ed1-ac38-c63321d88c85",
  "provider": "codex",
  "startedAt": "2026-12-12T04:04:25.000Z",
  "source": {
    "sha256": "<64 hex digits>",
    "mtimeMs": 1797048266792,
    "sizeBytes": 123456,
    "processedBytes": 123430,
    "processedSha256": "<64 hex digits>"
  },
  "intervals": [
    { "startMs": 1000, "endMs": 115000, "title": "Review replay inputs",
      "result": "Found session logs", "blocker": "MCP config unavailable", "open": true }
  ]
}
```

`startMs/endMs` are integer milliseconds from the first recorded session
timestamp. Result/blocker are omitted if absent. Optional `open:true` means
the last interval may be refined on append; it is not a running-process
status. `startedAt:null` and empty intervals are valid when there are no usable
events. A roughly 40-minute cold snapshot targets 10–20 compact rows, with
fewer when evidence is sparse. Do not fabricate rows in the UI to fill gaps.

HTTP errors: `{error:{code,message}}`. Codes include 400 INVALID_SESSION_ID,
404 SESSION_LOG_NOT_FOUND, 409 AMBIGUOUS_SESSION/LOG_CHANGED, 422
INVALID_LOG/LOG_LIMIT, 429 ANALYZER_BUSY, 502 ANALYZER_FAILED/INVALID_ANALYSIS,
504 ANALYZER_TIMEOUT, 500 TIMELINE_FAILED. Allow up to 120 seconds per request
(including a 110-second analysis wait); do not retry a lost response automatically.
On-demand UI should distinguish error/loading/empty, format relative times,
and show the captured snapshot rather than polling cold requests automatically.

## Snapshot And Inference

Sidecar: `<native-log>.timeline.json`, atomically replaced using the existing
JSON writer. The source log is never written. `sha256` covers the entire fixed
snapshot including a trailing partial line, and `processedSha256` covers
`[0,processedBytes)` ending at the last LF. Source mtime/size refer to the
captured snapshot, not a later stat. Same digest returns the saved result:
no model call. Append verifies the processed prefix digest and analyzes only
new complete evidence with prior stages; closed earlier intervals are fixed.
Truncation or a changed prefix rebuilds. Before saving, verify captured bytes
still match the log; later appended bytes remain for the next request.
Concurrent requests for the same ID share one invocation in the HTTP process.
No analysis of partial lines, and no polling worker is started for a session.

Only visible user/assistant text, tool calls/results and execution/turn events
are admitted. Reasoning, developer text, system/prelude and usage records are
not sent. Tool/message evidence is redacted, deduplicated and size-bounded;
long histories keep representative events across time windows. Interval
boundaries must come from the supplied timestamp evidence or prior open stage.

The analyzer uses `codex/codexes` and `gpt-6.2-sol`. The installed profile's
model catalog does not advertise an Instant effort; `low` is the minimum
supported effort and is explicit. No Fast/priority tier, effort upgrade or
model fallback. Ephemeral exec uses read-only sandbox, no approvals or
user config, disabled shell/code-mode/apps/plugins/web access, and a clean
temporary cwd. No native session log is created for this analyzer.
