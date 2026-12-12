import { promises as fs } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { redactAgentText } from "./agentProviders.js";

export class TimelineError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
  packet() { return { code: this.code, message: this.message }; }
}

export type TimelineProvider = "codex" | "claude";
export interface TimelineSource { file: string; provider: TimelineProvider }
export interface Evidence { startMs: number; endMs: number; kind: string; text: string }
export const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const maxSnapshot = 128 * 1024 * 1024;

export async function locateTimelineLog(sessionId: string, roots: Array<{ directory: string; provider: TimelineProvider }>): Promise<TimelineSource> {
  const directories = new Set<string>();
  const files = new Map<string, TimelineSource>();
  for (const { directory, provider } of roots) {
    let real: string;
    try { real = await fs.realpath(directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    if (directories.has(real.toLowerCase())) continue;
    directories.add(real.toLowerCase());
    const walk = async (dir: string, depth: number) => {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory() && depth > 0) await walk(file, depth - 1);
        if (!entry.isFile()) continue;
        const name = entry.name.toLowerCase();
        if (provider === "codex" ? !name.startsWith("rollout-") || !name.endsWith(`-${sessionId}.jsonl`) : name !== `${sessionId}.jsonl`) continue;
        const stat = await fs.stat(file, { bigint: true });
        files.set(stat.ino ? `${stat.dev}:${stat.ino}` : file, { file, provider });
      }
    };
    await walk(real, provider === "codex" ? 3 : 1);
  }
  if (!files.size) throw new TimelineError(404, "SESSION_LOG_NOT_FOUND", "No supported native session log was found");
  if (files.size > 1) throw new TimelineError(409, "AMBIGUOUS_SESSION", "Different native logs match this sessionId");
  return files.values().next().value!;
}

export async function captureTimeline(file: string, length?: number) {
  const handle = await fs.open(file, "r");
  try {
    const before = await handle.stat();
    const size = length ?? before.size;
    if (size > maxSnapshot) throw new TimelineError(422, "LOG_LIMIT", "Session log exceeds the 128 MiB snapshot limit");
    if (before.size < size) throw new TimelineError(409, "LOG_CHANGED", "Session log was truncated during analysis");
    const raw = Buffer.alloc(size);
    let at = 0;
    while (at < size) {
      const { bytesRead } = await handle.read(raw, at, size - at, at);
      if (!bytesRead) throw new TimelineError(409, "LOG_CHANGED", "Session log changed during capture");
      at += bytesRead;
    }
    const after = await handle.stat(), current = await fs.stat(file);
    if (current.ino !== before.ino || current.dev !== before.dev || after.size < before.size || after.size === before.size && after.mtimeMs !== before.mtimeMs) throw new TimelineError(409, "LOG_CHANGED", "Session log changed during capture");
    return { raw, mtimeMs: before.mtimeMs, processedBytes: raw.lastIndexOf(10) + 1 };
  } finally { await handle.close(); }
}

const blocks = (items: any, types: string[]) => Array.isArray(items) ? items.filter(i => types.includes(i?.type) && typeof i.text === "string").map(i => i.text).join("\n") : "";

// Allowlist visible evidence. Never serialize arbitrary payloads or thinking blocks.
export function collectEvidence(lines: Buffer, provider: TimelineProvider, baseline?: string) {
  const events: Evidence[] = [];
  let startedAt = baseline, ongoing: boolean | undefined;
  let lastMs = 0;
  const secrets = Object.entries(process.env).filter(([key]) => /TOKEN|PASSWORD|API_KEY/i.test(key)).map(([, value]) => value ?? "");
  const clean = (text: unknown, limit: number) => {
    const value = typeof text === "string" ? text : text === undefined ? "" : JSON.stringify(text);
    return redactAgentText(value, secrets).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\t\r\n ]+/g, " ").trim().slice(0, limit);
  };
  for (const line of lines.toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    let row: any;
    try { row = JSON.parse(line.replace(/^\uFEFF/, "")); }
    catch { throw new TimelineError(422, "INVALID_LOG", "A complete session log line is not valid JSON"); }
    const at = Date.parse(row?.timestamp ?? "");
    if (!Number.isFinite(at)) continue;
    startedAt ??= new Date(at).toISOString();
    const base = Date.parse(startedAt);
    const push = (kind: string, value: unknown, from = at, to = at) => {
      const text = clean(value, kind === "user" ? 1400 : kind === "assistant" ? 850 : 420);
      if (!text) return;
      const startMs = Math.max(0, Math.round(from - base)), endMs = Math.max(startMs, Math.round(to - base));
      lastMs = Math.max(lastMs, endMs);
      events.push({ startMs, endMs, kind, text });
    };
    if (provider === "claude") {
      if (!["user", "assistant"].includes(row.type) || row.isMeta || row.isSidechain) continue;
      const content = row.message?.content;
      push(row.type, typeof content === "string" ? content : blocks(content, ["text"]));
      for (const part of Array.isArray(content) ? content : []) {
        if (part.type === "tool_use") push("tool", { id: part.id, name: part.name, input: part.input });
        if (part.type === "tool_result") push(part.is_error ? "tool_error" : "tool_result", { id: part.tool_use_id, text: typeof part.content === "string" ? part.content : blocks(part.content, ["text"]) });
      }
      continue;
    }
    const p = row.payload;
    if (!p || typeof p !== "object") continue;
    if (row.type === "response_item") {
      if (p.type === "message" && ["user", "assistant"].includes(p.role)) push(p.role, blocks(p.content, ["input_text", "output_text", "text"]));
      if (p.type === "function_call" || p.type === "custom_tool_call") {
        // Native CommandExecution/FileChange records carry more useful timing.
        if (!["exec_command", "apply_patch"].includes(p.name)) push("tool", { id: p.call_id, name: p.name, input: p.arguments ?? p.input });
      }
      if (p.type === "function_call_output") push("tool_result", { id: p.call_id, output: typeof p.output === "string" ? p.output : blocks(p.output, ["text"]) });
    } else if (row.type === "event_msg") {
      if (p.type === "task_started") { ongoing = true; push("turn_started", "Turn started"); }
      if (["task_complete", "turn_aborted", "error"].includes(p.type)) {
        if (p.type !== "error") ongoing = false;
        push(p.type, p.message ?? p.reason ?? p.type);
      }
      if (p.type === "user_message") push("user", p.message);
      if (p.type === "agent_message") push("assistant", p.message);
      if (p.type === "exec_command_end") push("command", { command: p.command, exitCode: p.exit_code, output: clean(p.aggregated_output, 175) });
      if (p.type === "item_completed") {
        const item = p.item;
        const start = Number.isSafeInteger(p.started_at_ms) ? p.started_at_ms : at;
        const end = Number.isSafeInteger(p.completed_at_ms) ? p.completed_at_ms : at;
        if (item?.type === "UserMessage" || item?.type === "AgentMessage") push(item.type === "UserMessage" ? "user" : "assistant", blocks(item.content, ["text"]), start, end);
        if (item?.type === "CommandExecution") push("command", { command: clean(item.command, 230), exitCode: item.exit_code, output: clean(item.aggregated_output, 220) }, start, end);
        if (item?.type === "FileChange") push("file_change", { files: Array.isArray(item.changes) ? item.changes.slice(0, 12).map((c: any) => ({ path: c.path, kind: c.kind })) : Object.keys(item.changes ?? {}).slice(0, 12), status: item.status, error: clean(item.stderr, 100) }, start, end);
        if (item?.type === "McpToolCall") push("mcp", { server: item.server, tool: item.tool, status: item.status, error: clean(item.error, 100) }, start, end);
      }
    }
  }
  const unique = new Map<string, number>();
  const kept: Evidence[] = [];
  for (const event of events) {
    const key = `${event.kind}|${event.text}`, old = unique.get(key);
    if (old !== undefined && Math.abs(event.endMs - old) < 1000) continue;
    unique.set(key, event.endMs);
    kept.push(event);
  }
  return { startedAt, lastMs, ongoing, events: kept.sort((a,b) => a.startMs - b.startMs || a.endMs - b.endMs) };
}
