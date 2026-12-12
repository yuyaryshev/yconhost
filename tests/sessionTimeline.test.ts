import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionTimeline } from "../src/server/sessionTimeline.js";
import { collectEvidence, hash, locateTimelineLog } from "../src/server/timelineSource.js";

const id = "01a2686c-6a38-7ed1-ac38-c63321d88c85";
const at = (ms: number) => new Date(Date.UTC(2026, 11, 12) + ms).toISOString();
const event = (ms: number, type: string, payload: object) => JSON.stringify({ timestamp: at(ms), type, payload }) + "\n";
const user = (ms: number, text: string) => event(ms, "event_msg", { type: "user_message", message: text });
const turnStart = event(0, "event_msg", { type: "task_started" });
const turnEnd = event(90_000, "event_msg", { type: "task_complete" });
let root: string, file: string;
const output = (startMs: number, endMs: number, title: string) => JSON.stringify({ intervals: [{ startMs, endMs, title }] });
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), "timeline-test-")); file = path.join(root, `rollout-day-${id}.jsonl`); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

it("uses only visible evidence, relative timestamp boundaries, and unchanged SHA cache without analysis", async () => {
  const raw = turnStart + user(1000, "fix export") + event(3000, "response_item", { type: "reasoning", summary: [{ text: "SECRET_REASONING" }] })
    + event(4000, "event_msg", { type: "item_completed", item: { type: "Reasoning", content: [{ type: "text", text: "SECRET_REASONING_2" }] } })
    + event(5000, "response_item", { type: "message", role: "developer", content: [{ type: "input_text", text: "SECRET_DEVELOPER" }] })
    + event(15_000, "event_msg", { type: "item_completed", started_at_ms: Date.parse(at(12_000)), completed_at_ms: Date.parse(at(15_000)), item: { type: "CommandExecution", command: "pnpm test", exit_code: 1, aggregated_output: "failing assertion" } }) + turnEnd;
  await fs.writeFile(file, raw);
  const analyze = vi.fn(async (_prompt: string) => output(1000, 90000, "Export investigation"));
  const timeline = new SessionTimeline(async () => ({ file, provider: "codex" }), analyze);
  const result = await timeline.get(id);
  expect(result).toMatchObject({ startedAt: at(0), source: { sha256: hash(Buffer.from(raw)), processedSha256: hash(Buffer.from(raw)), processedBytes: Buffer.byteLength(raw), sizeBytes: Buffer.byteLength(raw) }, intervals: [{ startMs: 1000, endMs: 90000, title: "Export investigation" }] });
  expect(analyze.mock.calls[0][0]).toContain('"startMs":12000,"endMs":15000');
  expect(analyze.mock.calls[0][0]).toContain("failing assertion");
  expect(analyze.mock.calls[0][0]).not.toMatch(/SECRET_/);
  const restarted = new SessionTimeline(async () => ({ file, provider: "codex" }), analyze);
  expect(await restarted.get(id.toUpperCase())).toEqual(JSON.parse(JSON.stringify(result)));
  expect(analyze).toHaveBeenCalledTimes(1);
  expect(await fs.readFile(file, "utf8")).toBe(raw);
});

it("analyzes only the appended complete suffix and permits revising the final open interval", async () => {
  await fs.writeFile(file, turnStart + user(1000, "old source evidence"));
  const analyze = vi.fn<(prompt: string) => Promise<string>>().mockResolvedValueOnce(output(0, 1000, "In progress")).mockResolvedValueOnce(output(0, 90000, "Done"));
  const timeline = new SessionTimeline(async () => ({ file, provider: "codex" }), analyze);
  expect((await timeline.get(id)).intervals[0]).toMatchObject({ open: true });
  await fs.appendFile(file, user(2000, "new evidence") + turnEnd);
  const updated = await timeline.get(id);
  expect(analyze.mock.calls[1][0]).not.toContain("old source evidence");
  expect(analyze.mock.calls[1][0]).toContain("new evidence");
  expect(analyze.mock.calls[1][0]).toContain('"openStage":{"startMs":0');
  expect(updated.intervals).toMatchObject([{ startMs: 0, endMs: 90000, title: "Done" }]);
  expect(updated.intervals[0].open).toBeUndefined();
});

it("rebuilds truncation and same-size rewrite rather than reusing processed history", async () => {
  const analyze = vi.fn(async (_prompt: string) => output(0, 1000, "Work"));
  const timeline = new SessionTimeline(async () => ({ file, provider: "codex" }), analyze);
  await fs.writeFile(file, turnStart + user(1000, "old"));
  await timeline.get(id);
  await fs.writeFile(file, turnStart + user(1000, "new"));
  await timeline.get(id);
  expect(analyze.mock.calls[1][0]).toContain('"previous":[]');
  await fs.writeFile(file, user(0, "trim"));
  analyze.mockResolvedValue(output(0, 0, "Trimmed"));
  expect((await timeline.get(id)).intervals[0].title).toBe("Trimmed");
  expect(analyze.mock.calls[2][0]).toContain('"previous":[]');
});

it("deduplicates concurrent calls and does not mark data appended during model execution as processed", async () => {
  const first = turnStart + user(1000, "first");
  const pendingLine = user(2000, "late complete");
  const initial = first + pendingLine.slice(0, -3);
  await fs.writeFile(file, initial);
  const analyze = vi.fn(async (prompt: string) => {
    if (!prompt.includes("late complete")) { await fs.appendFile(file, pendingLine.slice(-3)); return output(0, 1000, "First"); }
    return output(0, 2000, "Updated");
  });
  const timeline = new SessionTimeline(async () => ({ file, provider: "codex" }), analyze);
  const pending = timeline.get(id);
  expect(timeline.get(id)).toBe(pending);
  const captured = await pending;
  expect(captured.source).toMatchObject({ sha256: hash(Buffer.from(initial)), processedBytes: Buffer.byteLength(first), sizeBytes: Buffer.byteLength(initial) });
  expect((await timeline.get(id)).intervals[0].title).toBe("Updated");
  expect(analyze).toHaveBeenCalledTimes(2);
});

it("refuses publishing when the source prefix is rewritten while analyzing or evidence times are fabricated", async () => {
  const raw = user(0, "visible");
  await fs.writeFile(file, raw);
  const source = async () => ({ file, provider: "codex" as const });
  await expect(new SessionTimeline(source, async () => output(0, 500, "Invalid")).get(id)).rejects.toMatchObject({ code: "INVALID_ANALYSIS" });
  await expect(new SessionTimeline(source, async () => { await fs.writeFile(file, user(0, "changed")); return output(0, 0, "Valid"); }).get(id)).rejects.toMatchObject({ code: "LOG_CHANGED" });
  await expect(fs.stat(file + ".timeline.json")).rejects.toMatchObject({ code: "ENOENT" });
});

it("locates real logs under provider roots, deduplicates root aliases, and rejects ambiguous/unknown IDs", async () => {
  const codex = { directory: root, provider: "codex" as const };
  const nested = path.join(root, "archived");
  await fs.mkdir(nested);
  await fs.writeFile(file, user(0, "one"));
  expect(await locateTimelineLog(id, [codex, codex])).toMatchObject({ file: await fs.realpath(file), provider: "codex" });
  await fs.writeFile(path.join(nested, path.basename(file)), user(0, "different"));
  await expect(locateTimelineLog(id, [codex])).rejects.toMatchObject({ code: "AMBIGUOUS_SESSION" });
  await expect(locateTimelineLog("no", [codex])).rejects.toMatchObject({ code: "SESSION_LOG_NOT_FOUND" });
});

it("reads Claude visible tool events without thinking, system and sidechain contents", () => {
  const lines = [
    { type: "assistant", message: { content: [{ type: "thinking", thinking: "hidden thought" }, { type: "text", text: "visible" }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "pass" }] } },
    { type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "unrelated" }] } }
  ].map((row, i) => JSON.stringify({ ...row, timestamp: at(i * 1000) })).join("\n");
  const result = collectEvidence(Buffer.from(lines), "claude");
  expect(result.events.map(e => e.kind)).toEqual(["assistant", "tool", "tool_result"]);
  expect(JSON.stringify(result)).not.toMatch(/hidden|unrelated/);
  expect(result.events.at(-1)?.text).toContain("pass");
});
