import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import request from "supertest";
import { ConsoleManager } from "../src/server/consoleManager.js";
import { ExternalControl } from "../src/server/externalControl.js";
import { LogStore } from "../src/server/logStore.js";
import { loadSettings } from "../src/server/settings.js";
import { FakeTerminalFactory } from "../src/server/terminal.js";
import { taskSignal, workSession, YTasksWork } from "../src/server/ytasksWork.js";
import { createApp } from "../src/server/api.js";

const hour = 3600000;
const id = "example";
const sessionId = randomUUID();
const assignment = (status = "queued") => {
  const deliveryId = randomUUID();
  return { consoleId: id, sessionId, taskId: 1, deliveryId, status, signal: taskSignal(deliveryId) };
};
let cleanup: () => void;
afterEach(() => { vi.restoreAllMocks(); cleanup(); });

function fixture() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ytasks-work-"));
  const settings = { ...loadSettings(path.join(dataDir, "absent")), dataDir };
  settings.codexContexts.projectName = "codexes";
  const config = { url: "http://127.0.0.1:4349", tokenFile: path.join(dataDir, "fixture.token") };
  fs.writeFileSync(config.tokenFile, "test");
  const state = { time: Date.now(), items: [assignment()], status: "Ready", screenId: String(sessionId),
    draft: "", offline: false, duringRead: undefined as (() => void) | undefined };
  class Factory extends FakeTerminalFactory {
    override spawn(shell: string, args: string[], opts: { cols: number; rows: number }) {
      const terminal = super.spawn(shell, args, opts);
      const session = this.sessions.at(-1)!;
      let history = "";
      terminal.snapshot = async () => ({ cols: 180, rows: 20, output:
        "\x1bc\x1b[?2004h" + history + "\x1b[16;1H\u203a " + state.draft + "\x1b[18;1HGPT \u00b7 " +
        state.screenId.slice(0, 20) + "\x1b[19;1H" + state.screenId.slice(20) + " \u00b7 " + state.status + "\x1b[16;3H" });
      session.write = data => {
        session.writes.push(data);
        if (data === "\r") { history += "\u203a " + state.draft + "\r\n"; state.draft = ""; }
        else state.draft += data.replace(/\x1b\[(?:200|201)~/g, "");
      };
      return terminal;
    }
  }
  const factory = new Factory();
  const manager = new ConsoleManager(settings, new LogStore(settings), factory);
  manager.registerConsole({ id, name: id, project: "codexes", cwd: dataDir, shell: "cmd.exe",
    command: "ycodex resume " + sessionId, sourceKey: sessionId, sourceValues: { session_id: sessionId } });
  const clock = () => state.time;
  const control = new ExternalControl(manager, clock);
  let worker = new YTasksWork(manager, control, config, clock);
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    state.duringRead?.();
    if (state.offline) throw Error("offline");
    return Response.json({ observedAt: new Date(clock()).toISOString(), items: state.items });
  });
  cleanup = () => { worker.dispose(); control.dispose(); manager.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }); };
  return { manager, factory, control, state, fetch, dataDir,
    restart() { worker.dispose(); worker = new YTasksWork(manager, control, config, clock); },
    async step(ms = 5000) { state.time += ms; await worker.poll(); },
    enterCount() { return factory.sessions[0].writes.filter(w => w === "\r").length; }
  };
}

it("auto-closes only its own run at one hour, across a service restart, keeping the permanent slot", async () => {
  const f = fixture();
  await f.step();
  expect(f.enterCount()).toBe(1);
  const first = f.state.items;
  f.restart();
  await f.step();
  expect(f.enterCount()).toBe(1);
  f.state.items = [];
  await f.step();
  f.restart();
  const terminal = f.factory.sessions[0];
  await f.step(hour - 1);
  expect(terminal.killed).toBe(false);
  await f.step(1);
  expect(terminal.killed).toBe(true);
  expect(f.manager.list()[0]).toMatchObject({ id, persistent: true, status: "exited" });
  f.state.items = first;
  await f.step();
  expect(f.factory.sessions).toHaveLength(1);
});

it("rechecks the assignment after reading the screen and renews the whole window on return", async () => {
  const f = fixture();
  await f.step();
  f.state.items = [];
  await f.step();
  let reads = 0;
  f.state.duringRead = () => { if (++reads === 2) f.state.items = [assignment()]; };
  await f.step(hour);
  expect(reads).toBe(2);
  expect(f.factory.sessions[0].killed).toBe(false);
  await f.step();
  expect(f.enterCount()).toBe(2);
  for (const status of ["running", "waiting", "blocked"]) {
    f.state.items[0].status = status;
    await f.step(hour);
    expect(f.factory.sessions[0].killed).toBe(false);
    expect(f.enterCount()).toBe(2);
  }
  f.state.items = [];
  await f.step();
  await f.step(hour - 1);
  expect(f.factory.sessions[0].killed).toBe(false);
  await f.step(1);
  expect(f.factory.sessions[0].killed).toBe(true);
});

it.each(["raw", "MCP", "disconnect", "restart"])("relinquishes the run permanently after %s", async mode => {
  const f = fixture();
  await f.step();
  f.state.items = [];
  await f.step();
  const binding = f.control.get(id).binding!;
  if (mode === "raw") await f.manager.write(id, "manual");
  if (mode === "MCP") await f.manager.writeText(id, "manual", true);
  if (mode === "disconnect") f.control.disconnect(id, binding.runId, binding.id);
  if (mode === "restart") f.manager.restart(id);
  f.state.draft = "";
  f.restart();
  await f.step(hour);
  f.state.items = [assignment()];
  await f.step();
  expect(f.enterCount()).toBe(1);
  expect(f.factory.sessions.at(-1)?.killed).toBe(false);
  expect(f.control.get(id).binding).toBeUndefined();
});

it("requires a fresh window after a failed poll and never closes a busy or mismatched TUI", async () => {
  const f = fixture();
  await f.step();
  f.state.items = [];
  await f.step();
  f.state.offline = true;
  await f.step(hour);
  f.state.offline = false;
  await f.step();
  await f.step(hour - 1);
  const terminal = f.factory.sessions[0];
  expect(terminal.killed).toBe(false);
  f.state.status = "Working";
  await f.step(1);
  expect(terminal.killed).toBe(false);
  f.state.status = "Ready";
  f.state.screenId = randomUUID();
  await f.step();
  expect(terminal.killed).toBe(false);
  f.state.screenId = sessionId;
  await f.step();
  expect(terminal.killed).toBe(true);
});

it("does not start held tasks, unverifiable targets or arbitrary signals and ignores already live terminals", async () => {
  const f = fixture();
  for (const status of ["running", "waiting", "blocked"]) { f.state.items = [assignment(status)]; await f.step(); }
  f.state.items = [{ ...assignment(), sessionId: randomUUID() }];
  await f.step();
  f.state.items = [{ ...assignment(), signal: "unexpected" }];
  await f.step();
  expect(f.factory.sessions).toHaveLength(0);
  f.manager.start(id);
  f.state.items = [assignment()];
  await f.step();
  f.state.items = [];
  await f.step();
  await f.step(hour);
  expect(f.factory.sessions[0].writes).toEqual([]);
  expect(f.factory.sessions[0].killed).toBe(false);
});

it("only resolves unambiguous current YCodex names and the actual resume target", () => {
  const f = fixture();
  const command = "ycodex --no-daemon resume alias";
  const row = { ...f.manager.list()[0], command, args: ["/K", command], sourceKey: "alias", sourceValues: { session_id: "alias" } };
  const file = path.join(f.dataDir, "session_index.jsonl");
  const write = (id: string, thread_name: string) => fs.appendFileSync(file, JSON.stringify({ id, thread_name }) + "\n");
  write(sessionId, "alias");
  expect(workSession(row, "alias", f.dataDir)).toBe(sessionId);
  const other = randomUUID();
  write(other, "alias");
  expect(workSession(row, "alias", f.dataDir)).toBeUndefined();
  write(other, "different");
  expect(workSession(row, "alias", f.dataDir)).toBe(sessionId);
  expect(workSession({ ...row, args: ["/K", "ycodex resume other"] }, "alias", f.dataDir)).toBeUndefined();
});

it("observes the wrapped status line and drafts in the sidebar and wait API without touching TTL", async () => {
  const f = fixture();
  const app = createApp(f.manager);
  try {
    const api = request(app);
    const url = "/api/ytasks/consoles/example/occupancy";
    expect((await api.get(url)).body.occupancy).toBe("sleeping");
    f.manager.start(id);
    const before = f.manager.list()[0].lastAccessedAt;
    for (const [status, draft, expected] of [["Ready", "", "free"], ["Ready", "manual", "draft"], ["Working", "manual", "draft"], ["Working", "", "busy"], ["Thinking", "", "busy"], ["???", "", "unknown"]]) {
      Object.assign(f.state, { status, draft });
      expect((await api.get(url)).body.occupancy).toBe(expected);
      expect((await api.get("/api/ytasks/occupancy")).body.example).toBe(expected);
    }
    expect(f.manager.list()[0].lastAccessedAt).toBe(before);
    Object.assign(f.state, { status: "Ready", draft: "personal draft" });
    for (const wait of [false, true]) await expect(f.manager.runCommand(id, "echo test", { wait })).rejects.toThrow("write_console");
    expect(f.factory.sessions[0].writes).toEqual([]);
  } finally { app.locals.control.dispose(); app.locals.folders.dispose(); }
});
