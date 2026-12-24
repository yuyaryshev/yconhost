import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import request from "supertest";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ConsoleManager } from "../src/server/consoleManager.js";
import { ConsoleStore } from "../src/server/consoleStore.js";
import { FakeTerminalFactory } from "../src/server/terminal.js";
import { loadSettings } from "../src/server/settings.js";
import { LogStore } from "../src/server/logStore.js";
import { createApp } from "../src/server/api.js";
import type { AgentRuntime } from "../src/server/agentRuntime.js";
import { writeAgentJson } from "../src/server/agentFiles.js";
import { hash } from "../src/server/timelineSource.js";

let directory: string, manager: ConsoleManager, factory: FakeTerminalFactory, app: ReturnType<typeof createApp>, agents: AgentRuntime;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "yconhost-agents-"));
  const settings = { ...loadSettings(path.join(directory, "absent")), dataDir: directory };
  factory = new FakeTerminalFactory(); manager = new ConsoleManager(settings, new LogStore(settings), factory, new ConsoleStore(settings));
  app = createApp(manager); agents = app.locals.agents;
});
afterEach(() => { app.locals.control.dispose(); app.locals.folders.dispose(); manager.dispose(); fs.rmSync(directory, { recursive: true, force: true }); });
async function slot(name = "agent") { return agents.create({ name, cwd: directory, project: "Default", persistent: true, requestId: `create-${name}` }); }
function complete(id: string, index = 0) {
  const run = agents.get(id);
  writeAgentJson(path.join(directory, "agent-runs", id, "state.json"), { ...run, status: "completed", result: "done" });
  writeAgentJson(path.join(directory, "agent-runs", id, "session.json"), { nativeSessionId: "11111111-2222-3333-4444-555555555555" });
  factory.sessions[index].kill();
}

it("exposes identical cached timeline results over HTTP and MCP and rejects unknown IDs", async () => {
  const sessionId = "01a2686c-6a38-7ed1-ac38-c63321d88c85";
  const config = agents.catalog.get();
  const home = path.join(directory, "timeline-home");
  config.accounts = config.accounts.map(account => account.home ? { ...account, home } : account);
  agents.catalog.save(config);
  const file = path.join(home, "sessions", `rollout-test-${sessionId}.jsonl`);
  const data = Buffer.from('{"timestamp":"2026-12-12T00:00:00Z","type":"event_msg","payload":{"type":"task_started"}}\n');
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data);
  const cached = { schemaVersion: 1, provider: "codex", sessionId, startedAt: "2026-12-12T00:00:00.000Z",
    source: { sizeBytes: data.length, processedBytes: data.length, mtimeMs: fs.statSync(file).mtimeMs, sha256: hash(data), processedSha256: hash(data) },
    intervals: [{ startMs: 0, endMs: 0, title: "Start", open: true }] };
  fs.writeFileSync(file + ".timeline.json", JSON.stringify(cached));
  const api = await request(app).post("/api/runtime/session-timeline").send({ sessionId }).expect(200);
  const mcp = await request(app).post("/mcp").send({ method: "tools/call", params: { name: "session_timeline", arguments: { sessionId } } }).expect(200);
  expect(api.body).toEqual(cached);
  expect(JSON.parse(mcp.body.result.content[0].text)).toEqual(cached);
  await request(app).post("/api/runtime/session-timeline").send({ sessionId: "../../config" }).expect(400);
  await request(app).post("/api/runtime/session-timeline").send({ sessionId: "01a2686c-6a38-7ed1-ac38-c63321d88c86" }).expect(404);
  expect(factory.sessions).toHaveLength(0);
});

it("freezes phase MCP at Runtime start and refuses incomplete Mimic before spawning", async () => {
  const rec = await slot("phase");
  const mcpConfigFile = path.join(directory, "phase.json"), manifestFile = path.join(directory, "manifest.json");
  fs.writeFileSync(mcpConfigFile, JSON.stringify({ mcpServers: { phase: { command: process.execPath, args: ["one"] } } }));
  fs.writeFileSync(manifestFile, "{}");
  await request(app).post(`/api/runtime/consoles/${rec.id}/runs`).send({ requestId: "no-mimic", launch: { provider: "mimic", input: "test", mcpConfigFile, manifestFile } }).expect(400);
  expect(factory.sessions).toHaveLength(0);
  const launch = { provider: "codex", account: "codexes", input: "test", manifestFile, mcpConfigFile };
  const { body: run } = await request(app).post(`/api/runtime/consoles/${rec.id}/runs`).send({ requestId: "phase", launch }).expect(200);
  fs.writeFileSync(mcpConfigFile, '{"mcpServers":{}}');
  const saved = JSON.parse(fs.readFileSync(path.join(directory, "agent-runs", run.id, "launch.json"), "utf8"));
  expect(saved.provider).toMatchObject({ manifestFile, phaseMcp: { mcpServers: { phase: { args: ["one"] } } }, selection: { account: "codexes" } });
  expect((await agents.start(rec.id, launch as any, "phase")).id).toBe(run.id);
});

it("creates idle slots with explicit persistence, without touching file/scripted folders", async () => {
  await request(app).post("/api/runtime/consoles").send({ name: "bad", cwd: directory, requestId: "bad" }).expect(400);
  const created = await slot();
  expect(created).toMatchObject({ runtimeAgent: true, status: "idle", persistent: true });
  expect(factory.sessions).toHaveLength(0);
  expect(() => manager.start(created.id)).toThrow("runtime_start");
  expect(() => manager.restart(created.id)).toThrow("runtime_start");
  expect(created.noRun).toBe(true);
  const old = manager.create({ name: "ordinary", project: "Default", command: "echo unchanged" });
  manager.restart(old.id);
  expect(factory.sessions).toHaveLength(2);
});

it("keeps a completed LLM turn's panel until explicit close, not until worker exit", async () => {
  const console_ = await slot();
  const run = await agents.start(console_.id, { input: "work" }, "work");
  const binding = app.locals.control.acquire(console_.id, run.consoleRunId, "generic", { text: "Next action", actions: [] });
  complete(run.id);
  expect(app.locals.control.get(console_.id).binding.id).toBe(binding.id);
  await request(app).post("/mcp").send({ method: "tools/call", params: { name: "close_console", arguments: { id: console_.id } } }).expect(200);
  expect(app.locals.control.get(console_.id).binding).toBeUndefined();
});

it("disconnects service control without stopping a turn or preventing a subsequent UI turn", async () => {
  const console_ = await slot();
  const path = `/api/runtime/consoles/${console_.id}/runs`;
  const controlPath = `/api/consoles/${console_.id}/control`;
  const start = { requestId: "first", launch: { input: "work" } };
  const { body: run } = await request(app).post(path).send(start).expect(200);
  const binding = app.locals.control.acquire(console_.id, run.consoleRunId, "generic");
  const ids = { runId: run.consoleRunId, controlId: binding.id };
  const ui = { Host: "127.0.0.1:4011", Origin: "http://127.0.0.1:4011", "Sec-Fetch-Site": "same-origin" };
  await request(app).post(`${controlPath}/disconnect`).send(ids).expect(403);
  await request(app).post(`${controlPath}/disconnect`).set(ui).set("Origin", "http://other.local").send(ids).expect(403);
  const { body: view } = await request(app).post(`${controlPath}/disconnect`).set(ui).send(ids).expect(200);
  expect(view.disconnected.controlId).toBe(binding.id);
  expect(view.binding).toBeUndefined();
  expect(factory.sessions[0].killed).toBe(false);
  expect((await request(app).post(path).send(start).expect(200)).body.id).toBe(run.id);
  complete(run.id);

  const next = { requestId: "next", launch: { input: "next" } };
  expect((await request(app).post(path).send(next).expect(400)).body.error).toBe("CONTROL_DISCONNECTED");
  const input = `/api/runtime/runs/${run.id}/input`;
  expect((await request(app).post(input).send({ requestId: "input-next", input: "next" }).expect(400)).body.error).toBe("CONTROL_DISCONNECTED");
  const mcp = await request(app).post("/mcp").send({ method: "tools/call", params: { name: "runtime_start", arguments: { consoleId: console_.id, ...next } } }).expect(200);
  expect(mcp.body.result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("CONTROL_DISCONNECTED") }] });
  expect(factory.sessions).toHaveLength(1);
  await request(app).post(path).set(ui).send(next).expect(200);
  await request(app).post(`${controlPath}/allow-reconnect`).set(ui).send({ controlId: binding.id }).expect(200);
  expect(factory.sessions).toHaveLength(2);
});

it("reports an early worker exit as failed rather than an indefinitely active unknown run", async () => {
  const console_ = await slot(); const run = await agents.start(console_.id, { input: "work" }, "work");
  factory.sessions[0].kill();
  expect(agents.get(run.id)).toMatchObject({ status: "failed", error: "Agent process exited before initializing" });
});

it("idempotently starts one execution, freezes selection and reconciles the same request across API instances", async () => {
  const console_ = await slot();
  const run = await agents.start(console_.id, { input: "private initial prompt" }, "start-once");
  expect(run.selection).toMatchObject({ provider: "codex", model: "gpt-6.1-sol", reasoningEffort: "medium" });
  expect((await agents.start(console_.id, { input: "private initial prompt" }, "start-once")).id).toBe(run.id);
  await expect(agents.start(console_.id, { input: "different" }, "start-once")).rejects.toThrow("conflict");
  await expect(agents.start(console_.id, { input: "next" }, "another-start")).rejects.toThrow("RUN_ACTIVE");
  expect(factory.sessions).toHaveLength(1);
  const other = createApp(manager, { folders: app.locals.folders });
  try {
    expect(other.locals.agents.operation("start-once").run.id).toBe(run.id);
    const config = agents.catalog.get(); config.principal.model = "next-default"; agents.catalog.save(config);
    expect(agents.get(run.id).selection.model).toBe("gpt-6.1-sol");
    expect(JSON.stringify(agents.operation("start-once"))).not.toContain("private initial prompt");
  } finally { other.locals.control.dispose(); }
});

it("resumes the exact session only after completion, rejects live and stale input, and prevents concurrent writers", async () => {
  const console_ = await slot();
  const first = await agents.start(console_.id, { input: "first" }, "first");
  expect(() => agents.input(first.id, "live", "live")).toThrow("INPUT_UNSUPPORTED");
  complete(first.id);
  const second = await agents.input(first.id, "next", "next");
  expect((await agents.input(first.id, "next", "next")).id).toBe(second.id);
  expect(() => agents.input(first.id, "modified", "next")).toThrow("conflict");
  expect(second.sessionRef).toBe(first.sessionRef);
  const launch = JSON.parse(fs.readFileSync(path.join(directory, "agent-runs", second.id, "launch.json"), "utf8"));
  expect(launch.provider).toMatchObject({ resume: true, nativeSessionId: "11111111-2222-3333-4444-555555555555" });
  const other = await slot("other");
  await expect(agents.start(other.id, { input: "duplicate", sessionRef: first.sessionRef }, "duplicate")).rejects.toThrow("SESSION_BUSY");
  complete(second.id, 1);
  expect(() => agents.input(first.id, "stale", "stale")).toThrow("STALE_RUN");
});

it("exposes the same runtime lifecycle in MCP and HTTP, imports references without inference and never fabricates HTTP resume", async () => {
  const created = await request(app).post("/api/runtime/consoles").send({ requestId: "create", name: "API agent", cwd: directory, persistent: false }).expect(200);
  const reply = await request(app).post("/mcp").send({ method: "tools/call", params: { name: "runtime_start", arguments: { consoleId: created.body.id, requestId: "start", launch: { provider: "claude", input: "hi" } } } }).expect(200);
  expect(reply.body.result.isError).not.toBe(true);
  const run = JSON.parse(reply.body.result.content[0].text);
  manager.list().find(item => item.id === created.body.id)!.lastAccessedAt = "2000-01-01T00:00:00Z";
  const state = await request(app).get(`/api/runtime/runs/${run.id}`).expect(200);
  expect(state.body.selection.provider).toBe("claude");
  expect(state.body.capabilities.inputWhileRunning).toBe(false);
  expect(manager.list().find(item => item.id === created.body.id)!.lastAccessedAt).not.toBe("2000-01-01T00:00:00Z");
  const nativeSessionId = "11111111-2222-3333-4444-555555555555";
  const imported = await request(app).post("/api/runtime/sessions").send({ selection: { provider: "codex" }, nativeSessionId }).expect(200);
  expect(imported.body.nativeSessionId).toBe(nativeSessionId);
  expect(factory.sessions).toHaveLength(1);
  await request(app).post("/api/runtime/sessions").send({ selection: { provider: "chatgpt" }, nativeSessionId }).expect(400);
  expect(agents.events(run.id)).toEqual({ events: [], cursor: 0 });
  await request(app).get(`/api/runtime/runs/${run.id}/events?after=999`).expect(400);
});

it.runIf(process.platform === "win32")("refuses to resume a session already owned by an external CLI process", async () => {
  const nativeSessionId = "11111111-2222-3333-4444-555555555555";
  const external = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "--", "--resume", nativeSessionId], { windowsHide: true, stdio: "ignore" });
  await new Promise<void>((resolve, reject) => { external.once("spawn", resolve); external.once("error", reject); });
  try {
    const console_ = await slot();
    const session = agents.importSession({ provider: "claude", input: "" }, nativeSessionId);
    await expect(agents.start(console_.id, { provider: "claude", sessionRef: session.id, input: "not a second writer" }, "external-busy")).rejects.toThrow("SESSION_BUSY");
    expect(factory.sessions).toHaveLength(0);
  } finally { external.kill(); await new Promise<void>(resolve => external.once("close", () => resolve())); }
});
