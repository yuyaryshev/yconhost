import { expect, it } from "vitest";
import { codexComposer, writeConsoleText } from "../src/server/consoleInput.js";

function screen(draft = "", history = "", options: { dim?: boolean; disabled?: boolean; mode?: boolean } = {}) {
  return { cols: 100, rows: 20, output: `\x1bc${options.mode === false ? "" : "\x1b[?2004h"}${history}\x1b[17;1H\u203a ${options.dim ? "\x1b[2m" : ""}${draft}\x1b[0m\x1b[20;1H${options.disabled ? "Input disabled" : "? for shortcuts"}\x1b[17;3H` };
}

it("distinguishes an empty dim suggestion, a real draft, multiline draft and a modal/unready terminal", async () => {
  expect(await codexComposer(screen("Ask Codex to do anything", "", { dim: true }))).toMatchObject({ ready: true, empty: true });
  expect(await codexComposer(screen("foreign draft"))).toMatchObject({ ready: true, empty: false, draft: "foreign draft" });
  expect(await codexComposer(screen("first\r\n  second"))).toMatchObject({ ready: true, empty: false, draft: "first\nsecond" });
  expect((await codexComposer(screen("", "", { mode: false }))).ready).toBe(false);
  expect((await codexComposer(screen("", "", { disabled: true }))).ready).toBe(false);
  expect((await codexComposer({ ...screen(), output: "\x1bc\x1b[?2004h\u203a 1. Trust this folder\x1b[17;2H" })).ready).toBe(false);
});

it.each([true, false])("refuses a foreign draft without writing or clearing it (wait=%s)", async waitForUserConfirmation => {
  const writes: string[] = [];
  const result = await writeConsoleText({ data: "new task", waitForUserConfirmation, codex: true, read: async () => screen("foreign draft"), write: async data => { writes.push(data); } });
  expect(result).toMatchObject({ status: "error", writeAcknowledged: false, submitKeySent: false });
  expect(writes).toEqual([]);
});

it("waits for a delayed multiline paste and leaves a draft without Enter", async () => {
  const writes: string[] = []; let reads = 0;
  const result = await writeConsoleText({ data: "first\r\nsecond", waitForUserConfirmation: true, codex: true,
    read: async () => screen(writes.length && ++reads > 2 ? "first\r\n  second" : ""), write: async data => { writes.push(data); } });
  expect(result).toMatchObject({ status: "draft", writeAcknowledged: true, submitKeySent: false, evidence: "composer" });
  expect(writes).toEqual(["\x1b[200~first\nsecond\x1b[201~"]);
});

it.each([false, true])("sends one confirmation and observes transcript/queue (queued=%s)", async queued => {
  const writes: string[] = [];
  const text = "new task";
  const result = await writeConsoleText({ data: text, waitForUserConfirmation: false, codex: true, runId: "run",
    read: async () => writes.length < 2 ? screen(writes.length ? text : "") : screen("", `${queued ? "Queued follow-up inputs\r\n  ->" : "\u203a"} ${text}`),
    write: async data => { writes.push(data); } });
  expect(result).toMatchObject({ status: queued ? "queued" : "submitted", writeAcknowledged: true, submitKeySent: true, evidence: queued ? "tui_queue" : "tui_history", runId: "run" });
  expect(writes).toEqual([`\x1b[200~${text}\x1b[201~`, "\r"]);
});

it("does not send Enter when a paste is not observed, and never retries input", async () => {
  const writes: string[] = [];
  const result = await writeConsoleText({ data: "delayed", waitForUserConfirmation: false, codex: true, timeoutMs: 50, read: async () => screen(), write: async data => { writes.push(data); } });
  expect(result).toMatchObject({ status: "unconfirmed", writeAcknowledged: true, submitKeySent: false });
  expect(writes).toEqual(["\x1b[200~delayed\x1b[201~"]);
});

it("does not retry a lost Enter or claim an old transcript proves submission while the draft remains", async () => {
  const writes: string[] = [];
  const result = await writeConsoleText({ data: "same message", waitForUserConfirmation: false, codex: true, timeoutMs: 50,
    read: async () => screen(writes.length ? "same message" : "", "\u203a same message"), write: async data => { writes.push(data); } });
  expect(result).toMatchObject({ status: "unconfirmed", submitKeySent: true }); expect(writes).toHaveLength(2);
});

it("does not confirm a draft that changed during the paste-burst cooldown", async () => {
  let reads = 0; const writes: string[] = [];
  const result = await writeConsoleText({ data: "own text", waitForUserConfirmation: false, codex: true,
    read: async () => screen(++reads < 2 ? "" : reads === 2 ? "own text" : "own text plus human edit"), write: async data => { writes.push(data); } });
  expect(result).toMatchObject({ status: "unconfirmed", submitKeySent: false }); expect(writes).toHaveLength(1);
});

it.each(["[Pasted Content 1205 chars]", "\u0417[Pasted Content 1205 chars]", "\u0417[Pasted Content 1204 chars]"])("sends a collapsed 1205-character paste once: %j", async draft => {
  const text = "\u0417" + "a".repeat(1204);
  const history = "\u203a " + [...text].join("").match(/.{1,90}/gu)!.join("\r\n  ");
  const writes: string[] = [];
  const result = await writeConsoleText({ data: text, waitForUserConfirmation: false, codex: true,
    read: async () => writes.length === 2 ? screen("", history) : screen(writes.length ? draft : ""),
    write: async data => { writes.push(data); }, timeoutMs: 50 });
  expect(result).toMatchObject({ status: "submitted", submitKeySent: true });
  expect(writes).toEqual([`\x1b[200~${text}\x1b[201~`, "\r"]);
});

it("does not submit a collapsed token preceded by unrelated or pre-existing draft text", async () => {
  const text = "\u0417" + "a".repeat(1204);
  for (const preExisting of [false, true]) {
    const writes: string[] = [];
    const result = await writeConsoleText({ data: text, waitForUserConfirmation: false, codex: true,
      read: async () => screen(preExisting ? "\u0417" : writes.length ? "X[Pasted Content 1205 chars]" : ""),
      write: async data => { writes.push(data); }, timeoutMs: 50 });
    expect(result.submitKeySent).toBe(false);
    expect(writes).toHaveLength(preExisting ? 0 : 1);
  }
});

it("reports uncertain transport failure honestly without retrying the paste", async () => {
  let writes = 0;
  const result = await writeConsoleText({ data: "task", waitForUserConfirmation: false, codex: true, read: async () => screen(), write: async () => { writes++; throw new Error("disconnected; delivery unknown"); } });
  expect(result).toMatchObject({ status: "unconfirmed", writeAcknowledged: false, submitKeySent: false }); expect(writes).toBe(1);
});

it.each(["\x1b[201~injection", "task\x03", "\t", "/quit", "!run", " "])("refuses controls, commands and empty text: %j", async data => {
  let writes = 0;
  const result = await writeConsoleText({ data, waitForUserConfirmation: false, codex: true, read: async () => screen(), write: async () => { writes++; } });
  expect(result.status).toBe("error"); expect(writes).toBe(0);
});

it("does not claim arbitrary-shell command execution or append to its unknown input line", async () => {
  const result = await writeConsoleText({ data: "echo test", waitForUserConfirmation: false, codex: false, read: async () => screen(), write: async () => { throw new Error("Must not write"); } });
  expect(result).toMatchObject({ status: "error", writeAcknowledged: false });
});

it.each([undefined, null, "false", 0])("refuses missing or invalid confirmation before reading/writing: %s", async value => {
  let accessed = false;
  const result = await writeConsoleText({ data: "must not send", waitForUserConfirmation: value as any, codex: true,
    read: async () => { accessed = true; return screen(); }, write: async () => { accessed = true; } });
  expect(result.status).toBe("error"); expect(accessed).toBe(false);
});
