import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/api.js";
import { ConsoleManager } from "../src/server/consoleManager.js";
import { LogStore } from "../src/server/logStore.js";
import { loadSettings } from "../src/server/settings.js";
import type { TaskDeliveryAuthority } from "../src/server/taskDelivery.js";
import { FakeTerminalFactory } from "../src/server/terminal.js";

const sessionId = "10000000-0000-7000-8000-000000000009";
const bearer = "Bearer fixture-not-a-secret";

function fixture(authority?: TaskDeliveryAuthority) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yconsole-task-delivery-"));
  const settings = { ...loadSettings(path.join(dir, "absent")), dataDir: dir, codexContexts: { ...loadSettings(path.join(dir, "absent")).codexContexts, projectName: "codexes" } };
  const factory = new FakeTerminalFactory();
  const manager = new ConsoleManager(settings, new LogStore(settings), factory);
  const tokenFile = path.join(dir, "token");
  const bindingsFile = path.join(dir, "bindings.json");
  fs.writeFileSync(tokenFile, bearer.slice(7));
  fs.writeFileSync(bindingsFile, JSON.stringify([{ consoleId: "fixture", sessionId }]));
  const config = { tokenFile, bindingsFile, authority };
  const app = createApp(manager, { taskDelivery: config });
  manager.registerConsole({ id: "fixture", name: "fixture", project: "codexes", cwd: dir, command: `ycodex resume ${sessionId}`, sourceValues: { session_id: sessionId } });
  const client = request(app);
  const route = "/api/task-delivery/consoles/fixture";
  const status = () => client.get(route).set("Authorization", bearer).expect(200);
  const post = (body: object) => client.post(route).set("Authorization", bearer).send(body);
  const dispose = () => { app.locals.folders.dispose(); app.locals.control.dispose(); manager.dispose(); };
  return { app, manager, factory, dir, config, client, status, post, dispose };
}

describe("task delivery boundary", () => {
  it("wakes only the exact bound idle slot, journals requests, and never pastes into an unsupported live TUI", async () => {
    const f = fixture();
    try {
      await f.client.get("/api/task-delivery/consoles/fixture").expect(403);
      const state = (await f.status()).body;
      expect(state).toMatchObject({ occupancy: "sleeping", sessionId, canWake: true, canAccept: false });
      const wake = { operationId: "wake", expectedSession: sessionId, expectedGeneration: state.generation, condition: "ifSleeping" };
      expect((await f.post({ ...wake, operationId: "stale-wake", expectedGeneration: "old" }).expect(200)).body.status).toBe("refused");
      const [a, b] = await Promise.all([f.post(wake).expect(200), f.post(wake).expect(200)]);
      expect(a.body).toEqual(b.body);
      expect(a.body.status).toBe("waking");
      expect(f.factory.sessions).toHaveLength(1);
      await f.post({ ...wake, expectedGeneration: "other" }).expect(409);
      const live = (await f.status()).body;
      expect(live).toMatchObject({ occupancy: "unknown", canAccept: false, canWake: false });
      expect((await f.post({ operationId: "signal", expectedSession: sessionId, expectedGeneration: live.generation, condition: "ifFree", text: "YTasks offer" }).expect(200)).body.status).toBe("refused");
      expect(f.factory.sessions[0].writes).toEqual([]);
      const restored = createApp(f.manager, { taskDelivery: f.config });
      try { expect((await request(restored).get("/api/task-delivery/operations/wake").set("Authorization", bearer).expect(200)).body).toEqual(a.body); }
      finally { restored.locals.folders.dispose(); restored.locals.control.dispose(); }
    } finally { f.dispose(); }
  });

  it("requires authoritative conditional admission and preserves uncertain results without retry", async () => {
    const observe = vi.fn().mockResolvedValue({ occupancy: "busy", canAccept: false, turnId: "turn-1", correlation: "attempt-1" });
    const admit = vi.fn<TaskDeliveryAuthority["admit"]>().mockImplementation(async (_target, input) => {
      if (input.condition !== "ifSameTurn" || input.turnId !== "turn-1" || input.correlation !== "attempt-1") return { status: "refused", reason: "wrong_turn" };
      throw new Error("Lost response after possible effect");
    });
    const f = fixture({ observe, admit });
    try {
      f.manager.start("fixture").runtimeConnected = true;
      const state = (await f.status()).body;
      expect(state).toMatchObject({ occupancy: "busy", canAccept: false, turnId: "turn-1", correlation: "attempt-1" });
      expect(state.reason).toBeUndefined();
      const common = { expectedSession: sessionId, expectedGeneration: state.generation, text: "YTasks update" };
      expect((await f.post({ ...common, operationId: "not-free", condition: "ifFree", correlation: "new-attempt" }).expect(200)).body.status).toBe("refused");
      expect((await f.post({ ...common, operationId: "not-same-task", condition: "ifSameTurn", turnId: "turn-1", correlation: "another-attempt" }).expect(200)).body.status).toBe("refused");
      const action = { ...common, operationId: "correction", condition: "ifSameTurn", turnId: "turn-1", correlation: "attempt-1" };
      for (let count = 0; count < 2; count++) expect((await f.post(action).expect(200)).body.status).toBe("unconfirmed");
      expect(admit).toHaveBeenCalledTimes(1);
      expect(f.factory.sessions[0].writes).toEqual([]);
    } finally { f.dispose(); }
  });

  it("blocks unbound or conflicting owners before any start", async () => {
    const f = fixture();
    try {
      const state = (await f.status()).body;
      f.manager.create({ name: "existing owner", project: "Default", cwd: f.dir, command: `codex resume ${sessionId}` });
      expect((await f.status()).body).toMatchObject({ occupancy: "unknown", reason: "conflicting_or_unavailable_host" });
      const refused = await f.post({ operationId: "duplicate-owner", expectedSession: sessionId, expectedGeneration: state.generation, condition: "ifSleeping" }).expect(200);
      expect(refused.body.status).toBe("refused");
      expect(f.factory.sessions).toHaveLength(1);
    } finally { f.dispose(); }
  });

  it("does not treat a quoted mention of Codex as a verified resume command", async () => {
    const f = fixture();
    try {
      f.manager.list().find(row => row.id === "fixture")!.command = `echo "text & ycodex resume ${sessionId}"`;
      expect((await f.status()).body).toMatchObject({ occupancy: "unknown", reason: "unverified_launch", canWake: false });
      expect(f.factory.sessions).toHaveLength(0);
    } finally { f.dispose(); }
  });
});

it("keeps the YTasks owner token on the server and forwards denials unchanged", async () => {
  const f = fixture();
  const calls: Array<{ path?: string; token?: string; body: unknown }> = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ path: req.url, token: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
    res.writeHead(403, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { code: "denied", message: "Lite owns the phase" } }));
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("missing upstream address");
  const app = createApp(f.manager, { ytasks: { url: `http://127.0.0.1:${address.port}`, tokenFile: f.config.tokenFile } });
  try {
    const client = request(app);
    await client.get("/api/ytasks/status").expect(200, { enabled: true });
    const body = { action: "accept", requestId: "check-denial", taskId: 135, expectedRevision: 1 };
    await client.post("/api/ytasks/act").send(body).expect(403);
    await client.post("/api/ytasks/act").set("Host", "127.0.0.1").set("Origin", "http://127.0.0.1").set("Sec-Fetch-Site", "same-origin").send(body).expect(403, { error: { code: "denied", message: "Lite owns the phase" } });
    expect(calls).toEqual([{ path: "/api/ytasks/act", token: bearer, body }]);
    const block = { taskId: 1, expectedRevision: 2, requestId: "test", reason: "Question", text: "Ready?" };
    await client.post("/api/ytasks/blocked-by").send(block).expect(403);
    await client.post("/api/ytasks/blocked-by").set("Host", "127.0.0.1").set("Origin", "http://127.0.0.1").set("Sec-Fetch-Site", "same-origin").send(block).expect(403, { error: { code: "denied", message: "Lite owns the phase" } });
    expect(calls.slice(1)).toEqual([{ path: "/api/ytasks/blocked-by", token: bearer, body: block }]);
  } finally {
    upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
    app.locals.folders.dispose(); app.locals.control.dispose(); f.dispose();
  }
});
