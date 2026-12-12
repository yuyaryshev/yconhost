import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import request from "supertest";
import { TerminalHost } from "../src/server/terminalHost.js";
import { RuntimeClient } from "../src/server/runtimeClient.js";
import { ConsoleManager } from "../src/server/consoleManager.js";
import { LogStore } from "../src/server/logStore.js";
import { loadSettings } from "../src/server/settings.js";
import { createApp } from "../src/server/api.js";

it.runIf(process.platform === "win32")("analyzes a cold snapshot through an actual durable Runtime worker then hits cache through MCP", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yconhost-timeline-api-"));
  const settings = { ...loadSettings(path.join(dir, "absent")), dataDir: path.join(dir, "state") };
  const broker = new TerminalHost(settings); await broker.listen();
  const client = new RuntimeClient(settings.dataDir), manager = new ConsoleManager(settings, new LogStore(settings), client);
  await manager.initializeRuntime();
  const app = createApp(manager);
  try {
    const config = app.locals.agents.catalog.get();
    const home = path.join(dir, "isolated-home");
    const account = config.accounts.find((r: any) => r.provider === "codex" && r.id === "codexes");
    Object.assign(account, { home, executable: process.execPath, args: [path.resolve("scripts/fixtures/timeline-analyzer.mjs")] });
    app.locals.agents.catalog.save(config);
    const sessionId = crypto.randomUUID(), file = path.join(home, "sessions", `rollout-test-${sessionId}.jsonl`);
    const raw = [
      { timestamp: "2026-12-12T00:00:00Z", type: "event_msg", payload: { type: "user_message", message: "Help verify this run" } },
      { timestamp: "2026-12-12T00:00:10Z", type: "response_item", payload: { type: "reasoning", text: "hidden reasoning" } },
      { timestamp: "2026-12-12T00:00:20Z", type: "event_msg", payload: { type: "task_complete" } }
    ].map(row => JSON.stringify(row)).join("\n") + "\n";
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, raw);
    const result = await request(app).post("/api/runtime/session-timeline").send({ sessionId }).expect(200);
    expect(result.body.intervals).toEqual([{ startMs: 0, endMs: 20000, title: "Observed work" }]);
    expect(app.locals.agents.list()).toMatchObject([{ status: "completed", selection: { provider: "codex", model: "gpt-6.2-sol", reasoningEffort: "low" } }]);
    const mcp = await request(app).post("/mcp").send({ method: "tools/call", params: { name: "session_timeline", arguments: { sessionId } } }).expect(200);
    expect(JSON.parse(mcp.body.result.content[0].text)).toEqual(result.body);
    expect(app.locals.agents.list()).toHaveLength(1);
    expect(manager.list().some(c => c.name === "Session Timeline analyzer")).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe(raw);
  } finally {
    app.locals.control.dispose(); app.locals.folders.dispose(); manager.dispose(); client.disconnect(); await broker.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
}, 35000);
