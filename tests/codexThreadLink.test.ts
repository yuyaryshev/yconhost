import { describe, expect, it } from "vitest";
import { codexThreadLink } from "../src/client/codexThreadLink.js";

const shownId = "12345678-1234-7234-8234-123456789abc";
const otherId = "98765432-4321-7321-8321-cba987654321";
const pinnedVariables = { session_id: shownId };

describe("Open in Codex GUI", () => {
  it.each([
    "codex resume --last",
    "cd /d D:\\project && title Example & YCodex resume --last",
    'set "LABEL=YConsole & tools" & call "D:\\Program Files\\YCodex.cmd" resume --last',
    "D:\\Tools\\codex.exe resume --last"
  ])("uses the displayed session ID for %s", command => {
    expect(codexThreadLink({ command, pinnedVariables })).toBe(`codex://threads/${shownId}`);
  });

  it("uses the console settings value when the pinned text doesn't expose variables", () => {
    expect(codexThreadLink({ command: "ycodex", sourceValues: pinnedVariables })).toBe(`codex://threads/${shownId}`);
    expect(codexThreadLink({ command: `codex resume ${otherId}`, sourceValues: { session_id: otherId }, pinnedVariables })).toBe(`codex://threads/${shownId}`);
  });

  it.each(["", "not-an-id", `${shownId}/other`, `${shownId}?query=value`])("hides the link for invalid metadata %s", session_id => {
    expect(codexThreadLink({ command: "ycodex", sourceValues: pinnedVariables, pinnedVariables: { session_id } })).toBeUndefined();
  });

  it("does not guess the session ID from the command or a different console", () => {
    expect(codexThreadLink({ command: `codex resume ${otherId}` })).toBeUndefined();
    expect(codexThreadLink({ command: "ycodex", pinnedVariables, pendingRestart: true })).toBeUndefined();
    expect(codexThreadLink({ command: "ycodex", pinnedVariables, readonly: true })).toBeUndefined();
  });

  it.each(["claude --resume abc", "echo codex", 'echo "test & codex"', "codex-backup.exe"])("does not link a non-Codex console: %s", command => {
    expect(codexThreadLink({ command, pinnedVariables })).toBeUndefined();
  });
});
