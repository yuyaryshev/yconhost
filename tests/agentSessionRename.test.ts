import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApp } from "../src/server/api.js";
import { ConsoleManager } from "../src/server/consoleManager.js";
import { FakeTerminalFactory } from "../src/server/terminal.js";
import { loadSettings } from "../src/server/settings.js";
import { LogStore } from "../src/server/logStore.js";
import type { AgentRuntime } from "../src/server/agentRuntime.js";

let directory: string, home: string, manager: ConsoleManager, app: ReturnType<typeof createApp>, agents: AgentRuntime, factory: FakeTerminalFactory;
const nativeId = "11111111-2222-3333-4444-555555555555";
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "yconhost-rename-"));
  home = path.join(directory, "profile & (named)"); fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, "fixture-native-sessions.json"), JSON.stringify({ sessions: { [nativeId]: { name: "before" } } }));
  const settings = { ...loadSettings(path.join(directory, "absent")), dataDir: directory };
  factory = new FakeTerminalFactory(); manager = new ConsoleManager(settings, new LogStore(settings), factory);
  app = createApp(manager); agents = app.locals.agents;
  const config = agents.catalog.get();
  config.accounts.push({ provider: "codex", id: "named", home, executable: process.execPath, args: [path.resolve("scripts/fixtures/codex-metadata.mjs")] });
  agents.catalog.save(config);
});
afterEach(() => { app.locals.control.dispose(); app.locals.folders.dispose(); manager.dispose(); fs.rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
const session = () => agents.importSession({ provider: "codex", account: "named", input: "" }, nativeId);
const calls = () => fs.readFileSync(path.join(home, "fixture-metadata-calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));

it("renames the exact native profile through HTTP/MCP without inference and reports actual idempotent state", async () => {
  const imported = session();
  const config = agents.catalog.get(); config.principal = { provider: "claude", account: "default", model: "sonnet" }; agents.catalog.save(config);
  const name = 'Native name & "quoted"';
  const renamed = await request(app).post(`/api/runtime/sessions/${imported.id}/rename`).send({ name }).expect(200);
  expect(renamed.body).toEqual({ sessionRef: imported.id, provider: "codex", account: "named", home, nativeSessionId: nativeId, name, supported: true, renamed: true, message: "Native Codex session renamed and verified." });
  const same = await request(app).post("/mcp").send({ method: "tools/call", params: { name: "runtime_rename_session", arguments: { sessionRef: imported.id, name } } }).expect(200);
  expect(JSON.parse(same.body.result.content[0].text)).toMatchObject({ supported: true, renamed: false });
  expect((await agents.renameSession(imported.id, "before")).renamed).toBe(true);
  expect(agents.sessions().find(item => item.id === imported.id)).toEqual(imported);
  const log = calls();
  expect(log.every(call => call.home === home && call.yhome === home)).toBe(true);
  expect(log.every(call => ["initialize", "initialized", "thread/read", "thread/name/set"].includes(call.method))).toBe(true);
  expect(log.filter(call => call.params?.threadId).every(call => call.params.threadId === nativeId)).toBe(true);
  expect(log.some(call => call.args.includes("--bypass-safety-y"))).toBe(false);
  for (const pid of new Set<number>(log.map(call => call.pid))) expect(() => process.kill(pid, 0)).toThrow();
  expect(factory.sessions).toHaveLength(0);
  const catalog = await request(app).get("/api/runtime/catalog").expect(200);
  expect(catalog.body.providers.find((item: any) => item.id === "codex").capabilities.renameSession).toBe(true);
});

it("does not follow a changed account home or a new default into another profile", async () => {
  const imported = session();
  const other = path.join(directory, "different-profile"); fs.mkdirSync(other);
  const config = agents.catalog.get(); config.accounts.find(item => item.id === "named")!.home = other; agents.catalog.save(config);
  expect(await agents.renameSession(imported.id, "not elsewhere")).toMatchObject({ home, supported: true, renamed: false, message: expect.stringContaining("exact original") });
  expect(fs.existsSync(path.join(home, "fixture-metadata-calls.jsonl"))).toBe(false);
  expect(fs.readdirSync(other)).toEqual([]);
});

it("renames native metadata without stopping or replacing an active console execution", async () => {
  const imported = session();
  const slot = await agents.create({ name: "active", project: "Default", cwd: directory, persistent: true, requestId: "active-slot" });
  const run = await agents.start(slot.id, { provider: "codex", account: "named", sessionRef: imported.id, input: "fake running turn" }, "active-run");
  const before = manager.get(slot.id);
  expect(await agents.renameSession(imported.id, "renamed while active")).toMatchObject({ supported: true, renamed: true });
  expect(manager.get(slot.id)).toMatchObject({ status: "running", runId: before.runId, pid: before.pid });
  expect(agents.get(run.id).sessionRef).toBe(imported.id);
  expect(factory.sessions).toHaveLength(1);
  expect(factory.sessions[0].killed).toBe(false);
});

it("returns explicit unsupported for Claude and HTTP providers, without spawning metadata or inference", async () => {
  for (const provider of ["claude", "chatgpt", "ollama", "jev"] as const) {
    const slot = await agents.create({ name: provider, cwd: directory, persistent: false, requestId: provider });
    const run = await agents.start(slot.id, { provider, model: "fixture", input: "fake terminal only" }, `start-${provider}`);
    const before = factory.sessions.length;
    const result = await request(app).post(`/api/runtime/sessions/${run.sessionRef}/rename`).send({ name: "new name" }).expect(200);
    expect(result.body).toMatchObject({ provider, supported: false, renamed: false });
    expect(factory.sessions).toHaveLength(before);
  }
  expect(fs.existsSync(path.join(home, "fixture-metadata-calls.jsonl"))).toBe(false);
});

it.each(["unsupported", "wrong-identity", "no-readback"])("never reports a false rename for native protocol failure: %s", async mode => {
  const file = path.join(home, "fixture-native-sessions.json");
  fs.writeFileSync(file, JSON.stringify({ mode, sessions: { [nativeId]: { name: "before" } } }));
  const result = await agents.renameSession(session().id, "after");
  expect(result).toMatchObject({ renamed: false, supported: mode !== "unsupported", nativeSessionId: nativeId, home });
  expect(result.message.length).toBeGreaterThan(0);
  if (mode === "wrong-identity") expect(calls().some(call => call.method === "thread/name/set")).toBe(false);
});

it("reports a missing native thread rather than creating a replacement", async () => {
  fs.writeFileSync(path.join(home, "fixture-native-sessions.json"), JSON.stringify({ sessions: {} }));
  expect(await agents.renameSession(session().id, "after")).toMatchObject({ renamed: false, supported: true, message: expect.stringContaining("not found") });
  expect(calls().map(call => call.method)).toEqual(["initialize", "initialized", "thread/read"]);
});

it("validates name/sessionRef and reports an as-yet unbound native identity without execution", async () => {
  const imported = session();
  for (const name of ["", "  ", "a\nb", "a\0b", "x".repeat(201), 42]) await request(app).post(`/api/runtime/sessions/${imported.id}/rename`).send({ name }).expect(400);
  await request(app).post("/api/runtime/sessions/absent/rename").send({ name: "a name" }).expect(404);
  expect(fs.existsSync(path.join(home, "fixture-metadata-calls.jsonl"))).toBe(false);
  const slot = await agents.create({ name: "unbound", project: "Default", cwd: directory, persistent: true, requestId: "create" });
  const run = await agents.start(slot.id, { input: "fake terminal only" }, "start");
  expect(await agents.renameSession(run.sessionRef, "a name")).toMatchObject({ renamed: false, supported: true, message: expect.stringContaining("identity is not known") });
});
