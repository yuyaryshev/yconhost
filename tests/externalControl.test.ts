import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ConsoleManager } from "../src/server/consoleManager.js";
import { ExternalControl } from "../src/server/externalControl.js";
import { FakeTerminalFactory } from "../src/server/terminal.js";
import { loadSettings } from "../src/server/settings.js";
import { LogStore } from "../src/server/logStore.js";
import { createApp } from "../src/server/api.js";

let directory: string, manager: ConsoleManager, control: ExternalControl, factory: FakeTerminalFactory, now: number;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "yconhost-control-"));
  const settings = { ...loadSettings(path.join(directory, "absent")), dataDir: directory };
  factory = new FakeTerminalFactory(); manager = new ConsoleManager(settings, new LogStore(settings), factory);
  now = Date.parse("2026-12-06T12:00:00Z"); control = new ExternalControl(manager, () => now);
});
afterEach(() => { control.dispose(); manager.dispose(); fs.rmSync(directory, { recursive: true, force: true }); });
const panel = { text: "Any service <script>literal</script>", actions: [{ id: "one", label: "One" }, { id: "two", label: "Two", dialog: { title: "Reason", required: true } }] };

it("releases the lease at 60 seconds, permits manual input and multiple MCP clients, and rejects a second service while bound", async () => {
  const record = manager.create({ project: "Tests", persistent: true });
  const binding = control.acquire(record.id, record.runId!, "service-a", panel);
  expect(() => control.acquire(record.id, record.runId!, "service-b", panel)).toThrow("CONTROL_CONFLICT");
  await manager.write(record.id, "user input"); await manager.write(record.id, "mcp input");
  now += 20_000; expect(control.update(record.id, record.runId!, binding.id).revision).toBe(binding.revision);
  now += 59_999; expect(control.get(record.id).binding?.panel?.text).toBe(panel.text);
  now++; expect(control.get(record.id).binding).toBeUndefined();
  expect(manager.get(record.id).status).toBe("running"); expect(factory.sessions[0].killed).toBe(false);
  expect(factory.sessions[0].writes).toEqual(["user input", "mcp input"]);
  expect(() => control.update(record.id, record.runId!, binding.id)).toThrow("not found");
  const next = control.acquire(record.id, record.runId!, "service-b");
  expect(next.id).not.toBe(binding.id);
  expect(next.panel).toBeUndefined();
  now += 59_000; expect(control.acquire(record.id, record.runId!, "service-b").id).toBe(next.id);
  now += 59_999; expect(control.get(record.id).binding?.id).toBe(next.id);
  now++; expect(control.get(record.id).binding).toBeUndefined();
});

it("preserves explicit disconnect across HTTP restarts until the owner allows reconnection", async () => {
  const record = manager.create({ project: "Tests" });
  const binding = control.acquire(record.id, record.runId!, "service-a");
  expect(() => control.disconnect(record.id, "old-run", binding.id)).toThrow("STALE_RUN");
  expect(() => control.disconnect(record.id, record.runId!, "old-control")).toThrow("not found");
  const view = control.disconnect(record.id, record.runId!, binding.id);
  expect(view.binding).toBeUndefined();
  expect(view.disconnected).toEqual({ consoleId: record.id, serviceId: "service-a", controlId: binding.id });
  expect(control.disconnect(record.id, record.runId!, binding.id)).toEqual(view);
  expect(() => control.update(record.id, record.runId!, binding.id)).toThrow("not found");
  await manager.write(record.id, "manual");
  expect(factory.sessions[0].writes).toEqual(["manual"]);
  expect(factory.sessions[0].killed).toBe(false);

  control.dispose(); now += 60_000; control = new ExternalControl(manager, () => now);
  expect(control.get(record.id).disconnected).toEqual(view.disconnected);
  for (const service of ["service-a", "service-b"]) {
    expect(() => control.acquire(record.id, record.runId!, service)).toThrow("CONTROL_DISCONNECTED");
  }
  expect(() => control.allowReconnect(record.id, "old-control")).toThrow("not found");
  const allowed = control.allowReconnect(record.id, binding.id);
  expect(allowed.disconnected).toBeUndefined();
  expect(allowed.binding).toBeUndefined();
  const next = control.acquire(record.id, record.runId!, "service-b");
  expect(next.id).not.toBe(binding.id);
  expect(() => control.disconnect(record.id, record.runId!, binding.id)).toThrow("not found");
});

it("keeps action IDs stable through retries and connection loss, ACK is not completion, and forgets ALL actions at 3 minutes", () => {
  const record = manager.create({ project: "Tests", persistent: true });
  const binding = control.acquire(record.id, record.runId!, "service-a", panel);
  const body = { runId: record.runId!, controlId: binding.id, revision: binding.revision, actionId: "two", text: "because", requestId: "click-1" };
  const action = control.submit(record.id, body);
  expect(control.submit(record.id, body).id).toBe(action.id);
  expect(() => control.submit(record.id, { ...body, text: "changed" })).toThrow("conflict");
  now += 70_000;
  expect(control.get(record.id).binding?.panel).toBeUndefined();
  expect(control.events("service-a")).toHaveLength(1);
  control.dispose(); control = new ExternalControl(manager, () => now);
  expect(control.events("service-a")[0]).toMatchObject({ id: action.id, text: "because" });
  expect(control.result(action.id, "service-a", "accepted").status).toBe("accepted");
  expect(control.events("service-a")).toEqual([]);
  expect(control.result(action.id, "service-a", "completed", "done").status).toBe("completed");
  now += 110_000;
  expect(control.get(record.id).requests).toEqual([]);
  expect(() => control.result(action.id, "service-a", "completed")).toThrow("expired");
  expect(fs.readFileSync(path.join(directory, "control-actions.json"), "utf8").trim()).toBe("[]");
  expect(fs.existsSync(path.join(directory, "control-actions.json.bak"))).toBe(false);
});

it("rejects stale runs and dialog revisions and never turns action names into commands", () => {
  const record = manager.create({ project: "Tests" }); const oldRun = record.runId!;
  const binding = control.acquire(record.id, oldRun, "service-a", panel);
  control.update(record.id, oldRun, binding.id, panel);
  const body = { runId: oldRun, controlId: binding.id, revision: binding.revision, actionId: "two", text: "why", requestId: "old-click" };
  expect(() => control.submit(record.id, body)).toThrow("changed");
  manager.restart(record.id);
  expect(() => control.submit(record.id, body)).toThrow("STALE_RUN");
  expect(control.get(record.id).binding).toBeUndefined();
  expect(factory.sessions[1].writes).toEqual([]);
});

it("never extends the delivery window when a lost click is retried after expiry", () => {
  const record = manager.create({ project: "Tests" });
  const binding = control.acquire(record.id, record.runId!, "service-a", panel);
  const body = { runId: record.runId!, controlId: binding.id, revision: binding.revision, actionId: "one", requestId: "delayed-click", clickedAt: new Date(now).toISOString() };
  const first = control.submit(record.id, body);
  now += 179_999;
  expect(control.submit(record.id, body).expiresAt).toBe(first.expiresAt);
  now++;
  const next = control.acquire(record.id, record.runId!, "service-a", panel);
  expect(() => control.submit(record.id, { ...body, controlId: next.id, revision: next.revision })).toThrow("expired");
  expect(control.events("service-a")).toEqual([]);
});

it("removes expired disk entries immediately on restart even when newer actions remain", () => {
  const record = manager.create({ project: "Tests" });
  let binding = control.acquire(record.id, record.runId!, "service-a", panel);
  const body = { runId: record.runId!, controlId: binding.id, revision: binding.revision, actionId: "one", requestId: "early" };
  control.submit(record.id, body);
  now += 120_000;
  binding = control.acquire(record.id, record.runId!, "service-a", panel);
  control.submit(record.id, { ...body, controlId: binding.id, revision: binding.revision, requestId: "late" });
  control.dispose(); now += 60_000;
  control = new ExternalControl(manager, () => now);
  const stored = JSON.parse(fs.readFileSync(path.join(directory, "control-actions.json"), "utf8"));
  expect(stored.map((item: any) => item.requestId)).toEqual(["late"]);
});

it("has equivalent HTTP/MCP control operations without changing existing input APIs", async () => {
  const app = createApp(manager);
  try {
    const record = manager.create({ project: "Tests" });
    const acquired = await request(app).post(`/api/consoles/${record.id}/control`).send({ runId: record.runId, serviceId: "generic", panel }).expect(200);
    const result = await request(app).post(`/api/consoles/${record.id}/control/actions`).send({ runId: record.runId, controlId: acquired.body.id, revision: acquired.body.revision, actionId: "one", requestId: "button" }).expect(200);
    const polled = await request(app).post("/mcp").send({ method: "tools/call", params: { name: "console_control_events", arguments: { serviceId: "generic" } } }).expect(200);
    expect(JSON.parse(polled.body.result.content[0].text).events[0].id).toBe(result.body.id);
    await request(app).post(`/api/consoles/${record.id}/raw-input`).send({ data: "still works" }).expect(200);
    expect(factory.sessions[0].writes.at(-1)).toBe("still works");
  } finally { app.locals.control.dispose(); app.locals.folders.dispose(); }
});
