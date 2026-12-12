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

## Production Verification

2026-12-12, 08:07 MSK: deployed `7673f11` to 4011. The first hot-update
rolled back when an old HTTP fork was still answering 4011. PM2 logs showed
EADDRINUSE and pre-existing Windows EPERM on replacement of console state.
The successful retry stopped only the HTTP app, released its verified
orphan HTTP listener and started the app again under the existing PM2 entry.
HTTP PID 41492 is serving the new API; terminal-host PID 25496 and all 22
existing live console PID/runId pairs were preserved. The HTTP fix avoids
partial state writes during load and retries transient atomic rename locks.
No PM2 recovery or startup settings were changed.

Production cold analysis of `01a2686c-6a38-7ed1-ac38-c63321d88c85` returned
8 intervals in 20.7 seconds. One explicit append request took 7.2 seconds
and passed just 3 new evidence records with the prior 8 intervals. The
source prefix and both SHA-256 fields matched the file; only the sidecar
was written. The active source advanced during the requests, so production
did not re-invoke it to try for a cache hit. An isolated durable-Runtime
integration test verified the cache hit via MCP with no second worker and
identical HTTP/MCP payloads. Unit tests cover rewritten/truncated logs,
partial rows, concurrent requests, and exclusion of hidden reasoning.

Final regression: 263 passed, 3 unrelated opt-in native tests skipped, 37
files; TypeScript and Vite builds passed. Artifacts:
`data/session-timeline-verification/final-suite.json` and
`data/deploy-backups/agent-runtime-2026-12-12T05-06-35-251Z` result and smoke
reports. The exact deployed contract and verification were sent to the
LLM Entry agent via its YConsole terminal. No LLM Entry service was restarted.
