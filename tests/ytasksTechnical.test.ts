import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ConsoleManager } from "../src/server/consoleManager.js";
import { ExternalControl } from "../src/server/externalControl.js";
import { LogStore } from "../src/server/logStore.js";
import { loadSettings } from "../src/server/settings.js";
import { FakeTerminalFactory } from "../src/server/terminal.js";
import { YTasksTechnical } from "../src/server/ytasksTechnical.js";
import { YTasksWork } from "../src/server/ytasksWork.js";
import { writeAgentJson } from "../src/server/agentFiles.js";
import { ClaudeSessions } from "../src/server/claudeSession.js";

let cleanup: () => void;
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); cleanup(); });

function fixture(model?: string, claude = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "technical-"));
  const cfg = { url: "http://127.0.0.1:4349", tokenFile: path.join(dir, "token") };
  fs.writeFileSync(cfg.tokenFile, "test");
  vi.stubEnv("YCODEX_HOME", dir);
  fs.writeFileSync(path.join(dir, "models_cache.json"), JSON.stringify({ models: [
    { slug: "new", display_name: "New", visibility: "list" }, { slug: "hidden", visibility: "hide" }
  ] }));
  const settings = { ...loadSettings(path.join(dir, "none")), dataDir: dir };
  const id = "fixture", sessionId = randomUUID();
  const item = { consoleId: id, sessionId, taskId: 42, operationId: randomUUID(), status: "queued",
    operation: model ? { kind: "changeModel", model } : { kind: "restart" } };
  const state = { now: Date.now(), status: "Ready", draft: "", model: "old", sessionId, stale: false, available: true, pending: true,
    intercept: async (_phase: string) => {}, reports: [] as string[], staleScreen: false, denied: false };
  const launches: string[][] = [];
  class Factory extends FakeTerminalFactory {
    override spawn(shell: string, args: string[], options: { cols: number; rows: number }) {
      launches.push(args);
      const t = super.spawn(shell, args, options);
      const runId = randomUUID();
      return Object.assign(t, { position: { runId, sequence: 0 }, pid: 4000 + launches.length, snapshot: async () => ({
        runId: state.staleScreen ? randomUUID() : runId, cols: 150, rows: 20,
        output: claude ? "\x1bc\x1b[?2004h\x1b[16;1H──────\r\n❯ \r\n──────\r\nClaude\x1b[17;3H" :
          "\x1bc\x1b[?2004h\x1b[16;1H\u203a " + state.draft + "\x1b[18;1H" + state.model +
          " high \u00b7 folder \u00b7 " + state.sessionId + " \u00b7 " + state.status + "\x1b[16;" + (3 + state.draft.length) + "H"
      }) });
    }
  }
  const factory = new Factory();
  const manager = new ConsoleManager(settings, new LogStore(settings), factory);
  const command = claude ? "claude --resume " + sessionId :
    'cd /d "D:\\repo" && title example && ycodex resume ' + sessionId + ' --model old -c model_reasoning_effort=high';
  const row = manager.registerConsole({ id, project: settings.codexContexts.projectName, sourceKey: sessionId, sourceValues: {session_id: sessionId},
    name: "fixture", cwd: dir, shell: "cmd.exe", command, start: true });
  const control = new ExternalControl(manager);
  const worker = () => new YTasksTechnical(manager, control, cfg, () => state.now);
  const service = worker();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).endsWith("/work")) return Response.json({ observedAt: new Date(state.now).toISOString(), items: [] });
    expect(String(url)).toBe(cfg.url + "/internal/yconsole/technical");
    if (!state.available) throw Error("offline");
    if (!init?.body) return Response.json({ observedAt: new Date(state.now - (state.stale ? 12000 : 0)).toISOString(), items: state.pending ? [item] : [] });
    const payload = JSON.parse(String(init.body));
    state.reports.push(payload.state);
    await state.intercept(payload.state);
    if (state.denied) return Response.json({ error: "STALE_OPERATION" }, { status: 409 });
    if (payload.state === "running") item.status = "running";
    return Response.json({ ok: true, status: payload.state });
  });
  let leased: YTasksWork | undefined;
  function lease() {
    writeAgentJson(path.join(dir, "ytasks-work.json"), { consumed: [], leases: [{
      consoleId: id, runId: row.runId, deliveryId: randomUUID(), sessionId, nativeId: sessionId, closeAt: state.now
    }] });
    leased = new YTasksWork(manager, control, cfg, () => state.now);
    leased.start(service);
    return leased;
  }
  cleanup = () => { leased?.dispose(); service.dispose(); control.dispose(); manager.dispose(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { state, item, manager, service, worker, factory, launches, row, command, control, lease };
}

it("changes only the process model and verifies the replacement after reconnect, without typing", async () => {
  const f = fixture("new");
  await f.service.poll();
  expect(f.state.reports).toEqual(["running"]);
  expect(f.launches[1]).toEqual(["/K", f.command.replace(" --model old", "") + " --model new"]);
  expect(f.manager.list()[0].command).toBe(f.command);
  f.service.dispose();
  const next = f.worker();
  await next.poll();
  expect(f.state.reports).toEqual(["running"]);
  f.state.model = "New";
  await next.poll();
  expect(f.state.reports).toEqual(["running", "done"]);
  expect(f.factory.sessions.flatMap(t => t.writes)).toEqual([]);
});

it.each(["busy", "draft", "foreign", "stale", "unknown", "runId", "binding", "disconnected"])("waits without intervention for %s", async reason => {
  const f = fixture();
  if (reason === "busy") f.state.status = "Working";
  if (reason === "draft") f.state.draft = " ";
  if (reason === "foreign") f.state.sessionId = randomUUID();
  if (reason === "stale") f.state.stale = true;
  if (reason === "unknown") f.state.status = "Waiting";
  if (reason === "runId") f.state.staleScreen = true;
  if (reason === "binding") f.control.acquire(f.row.id, f.row.runId!, "other");
  if (reason === "disconnected") f.row.runtimeConnected = false;
  await f.service.poll();
  expect(f.state.reports).toEqual([]);
  expect(f.factory.sessions[0].killed).toBe(false);
});

it.each(["hidden", "missing", "bad & echo", "--model"])("never restarts for unknown or invalid model %s", async model => {
  const f = fixture(model);
  await f.service.poll();
  expect(f.state.reports).toEqual(["hidden","missing"].includes(model) ? ["failed"] : []);
  expect(f.factory.sessions[0].killed).toBe(false);
});

it.each(["input", "session", "run", "pid", "busy", "draft"])("rechecks %s after the running reservation", async change => {
  const f = fixture();
  f.state.intercept = async phase => {
    if (phase !== "running") return;
    if (change === "input") await f.manager.write(f.row.id, "manual");
    if (change === "session") f.state.sessionId = randomUUID();
    if (change === "run") f.row.runId = randomUUID();
    if (change === "pid") f.row.pid = 100;
    if (change === "busy") f.state.status = "Working";
    if (change === "draft") f.state.draft = "manual";
  };
  await f.service.poll();
  expect(f.state.reports).toEqual(["running", "failed"]);
  expect(f.factory.sessions[0].killed).toBe(false);
});

it("does not launch a stopped console", async () => {
  const f = fixture();
  f.manager.stop(f.row.id);
  await f.service.poll();
  expect(f.state.reports).toEqual(["failed"]);
  expect(f.launches).toHaveLength(1);
});

it("requires the matching Claude registry both before restart and on the new PID", async () => {
  const f = fixture(undefined, true);
  const idle = vi.spyOn(ClaudeSessions.prototype, "idle").mockResolvedValue(undefined);
  await f.service.poll();
  expect(f.state.reports).toEqual([]);
  idle.mockResolvedValue(() => true);
  await f.service.poll();
  expect(f.state.reports).toEqual(["running"]);
  idle.mockResolvedValue(undefined);
  await f.service.poll();
  expect(f.state.reports).toEqual(["running"]);
  idle.mockResolvedValue(() => true);
  await f.service.poll();
  expect(f.state.reports).toEqual(["running", "done"]);
  expect(idle.mock.calls.map(c => c[1])).toEqual([4001, 4001, 4001, 4002, 4002]);
});

it("never uses a lost grant as permission to restart", async () => {
  const f = fixture();
  f.state.intercept = async phase => {
    if (phase === "running") { f.item.status = "running"; throw Error("response lost"); }
  };
  await f.service.poll();
  await f.worker().poll();
  expect(f.state.reports).toEqual(["running", "unconfirmed"]);
  expect(f.factory.sessions[0].killed).toBe(false);
});

it("does not touch the console on a stale grant", async () => {
  const f = fixture();
  f.state.denied = true;
  await f.service.poll();
  expect(f.state.reports).toEqual(["running"]);
  expect(f.factory.sessions[0].killed).toBe(false);
});

it("recovers the pre-effect journal without another restart", async () => {
  const f = fixture();
  vi.spyOn(f.manager, "restartForTask").mockImplementation(() => { throw Error("lost connection"); });
  await f.service.poll();
  await f.worker().poll();
  expect(f.state.reports).toEqual(["running", "unconfirmed"]);
  expect(f.manager.restartForTask).toHaveBeenCalledTimes(1);
});

it("reports a missing screen after restart even if the snapshot transport throws", async () => {
  const f = fixture();
  await f.service.poll();
  vi.spyOn(f.manager, "terminalScreen").mockRejectedValue(Error("offline"));
  f.state.now += 61000;
  await f.worker().poll();
  expect(f.state.reports).toEqual(["running", "unconfirmed"]);
  expect(f.launches).toHaveLength(2);
});

it("retries the final report only, including after process loss and stale queued snapshots", async () => {
  const f = fixture();
  await Promise.all([f.service.poll(), f.service.poll()]);
  f.state.intercept = async () => { throw Error("offline"); };
  await f.service.poll();
  f.state.intercept = async () => {};
  f.item.status = "queued";
  await f.worker().poll();
  expect(f.state.reports).toEqual(["running", "done", "done"]);
  expect(f.launches).toEqual([["/K", f.command], ["/K", f.command]]);
});

it("blocks instead of guessing success or relaunching when the model is not confirmed", async () => {
  const f = fixture("new");
  await f.service.poll();
  f.state.now += 61000;
  await f.service.poll();
  f.item.status = "blocked";
  await f.worker().poll();
  expect(f.state.reports).toEqual(["running", "unconfirmed"]);
  expect(f.launches).toHaveLength(2);
});

it.each(["unavailable", "blocked", "running", "stale"])("does not expire an idle lease with a %s technical queue", async mode => {
  const f = fixture();
  const work = f.lease();
  if (mode === "unavailable") f.state.available = false;
  else if (mode === "stale") f.state.stale = true;
  else f.item.status = mode;
  await work.poll();
  expect(f.factory.sessions[0].killed).toBe(false);
});

it("transfers a lease at its old deadline and grants the replacement a full new hour", async () => {
  const f = fixture();
  const work = f.lease();
  await work.poll();
  expect(f.factory.sessions).toHaveLength(2);
  f.state.now += 5000;
  await work.poll();
  expect(f.state.reports).toEqual(["running", "done"]);
  f.state.pending = false;
  f.state.now += 3599999;
  await work.poll();
  expect(f.factory.sessions[1].killed).toBe(false);
  f.state.now++;
  await work.poll();
  expect(f.factory.sessions[1].killed).toBe(true);
});
