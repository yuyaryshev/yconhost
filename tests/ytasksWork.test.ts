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
import { ClaudeSessions } from "../src/server/claudeSession.js";
import * as folders from "../src/server/freshProject.js";
import { prompt } from "./folderPrompt.fixture.js";

const hour = 3600000;
const id = "example";
const sessionId = randomUUID();
const mcpSignal = (deliveryId: string) =>
  `YTasks. Use local MCP ytasks_agent_read with deliveryId=${deliveryId} and follow the instructions.`;
const assignment = (status = "queued", wakeId?: string) => {
  const deliveryId = randomUUID();
  return { consoleId: id, sessionId, taskId: 1, deliveryId, wakeId, status, signal: taskSignal(deliveryId), cliSignal: undefined as string | undefined };
};
let cleanup: () => void;
afterEach(() => { vi.restoreAllMocks(); cleanup(); });

function fixture(claude = false, receiptDelay = 2500) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ytasks-work-"));
  const settings = { ...loadSettings(path.join(dataDir, "absent")), dataDir };
  settings.codexContexts.projectName = "codexes";
  const config = { url: "http://127.0.0.1:4349", tokenFile: path.join(dataDir, "fixture.token") };
  fs.writeFileSync(config.tokenFile, "test");
  const state = { time: Date.now(), items: [assignment()], status: "Ready", screenId: String(sessionId),
    draft: "", offline: false, duringRead: undefined as (() => void) | undefined,
    stuck: false, confirmed: false, current: true, observations: [] as string[], receipts: [] as any[] };
  class Factory extends FakeTerminalFactory {
    override spawn(shell: string, args: string[], opts: { cols: number; rows: number }) {
      const terminal = super.spawn(shell, args, opts);
      const session = this.sessions.at(-1)!;
      let history = "";
      terminal.snapshot = async () => ({ cols: 180, rows: 20, output:
        "\x1bc\x1b[?2004h" + history + "\x1b[16;1H\u203a " + state.draft + "\x1b[18;1HGPT \u00b7 " +
        state.screenId.slice(0, 20) + "\x1b[19;1H" + state.screenId.slice(20) + " \u00b7 " + state.status + "\x1b[16;" + (state.draft.length + 3) + "H" });
      if (claude) terminal.snapshot = async () => ({ cols: 175, rows: 20, output:
        "\x1bc\x1b[?2004h" + history + "\x1b[16;1H" + "─".repeat(140) +
        "\r\n❯\u00a0" + state.draft + "\r\n" + "─".repeat(140) +
        "\r\n" + (state.status === "Ready" ? "Claude" : "esc to interrupt") + "\x1b[17;" + (state.draft.length + 3) + "H" });
      session.write = data => {
        session.writes.push(data);
        if (data === "\r" && state.stuck) return;
        if (data === "\r") { history += (claude ? "❯ " : "\u203a ") + state.draft + "\r\n"; state.draft = ""; }
        else state.draft += data.replace(/\x1b\[(?:200|201)~/g, "");
      };
      return terminal;
    }
  }
  const factory = new Factory();
  const manager = new ConsoleManager(settings, new LogStore(settings), factory);
  manager.registerConsole({ id, name: id, project: "codexes", cwd: dataDir, shell: "cmd.exe",
    command: claude ? "cls && cd /d D:\\repo && claude --resume " + sessionId + " --dangerously-skip-permissions" : "ycodex resume " + sessionId,
    sourceKey: sessionId, sourceValues: { session_id: sessionId } });
  const dir = path.join(dataDir, "sessions");
  fs.mkdirSync(dir);
  const entry = { sessionId, kind: "interactive", procStart: "123", status: "idle", cwd: dataDir, pid: process.pid };
  const register = (patch = {}) => fs.writeFileSync(path.join(dir, process.pid + ".json"), JSON.stringify({ ...entry, ...patch }));
  const probe = vi.fn(async () => "123");
  const sessions = new ClaudeSessions(dir, probe);
  const clock = () => state.time;
  const control = new ExternalControl(manager, clock);
  let worker = new YTasksWork(manager, control, config, clock, sessions, receiptDelay);
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).endsWith("/receipt")) {
      const payload = JSON.parse(String(init?.body));
      if (payload.operation === "observe") {
        state.observations.push(payload.code);
        return Response.json({ ok: true });
      }
      state.receipts.push(payload);
      return Response.json({ ok: true, current: state.current, confirmed: state.confirmed,
        receipt: state.confirmed ? { channel: payload.channel, callId: "read", at: new Date().toISOString() } : null });
    }
    state.duringRead?.();
    if (state.offline) throw Error("offline");
    return Response.json({ observedAt: new Date(clock()).toISOString(), items: state.items });
  });
  cleanup = () => { worker.dispose(); control.dispose(); manager.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }); };
  return { manager, factory, control, state, fetch, dataDir, register, probe,
    restart() { worker.dispose(); worker = new YTasksWork(manager, control, config, clock, sessions, receiptDelay); },
    async step(ms = 5000) { state.time += ms; await worker.poll(); },
    enterCount() { return factory.sessions[0].writes.filter(w => w === "\r").length; }
  };
}

it("retries only Enter once for an exact stuck technical prompt and reports a missing read", async () => {
  const f = fixture(false, 40);
  f.manager.start(id);
  const offer = f.state.items[0];
  offer.signal = mcpSignal(offer.deliveryId);
  offer.status = "running";
  offer.wakeId = randomUUID();
  f.state.stuck = true;
  await f.step();
  await vi.waitFor(() => expect(f.state.receipts.at(-1)?.code).toBe("signal_in_composer"));
  expect(f.state.receipts.at(-1)).toEqual({ taskId: 1, channel: "mcp", operation: "fail",
    code: "signal_in_composer", deliveryId: offer.deliveryId, wakeId: offer.wakeId });
  expect(f.factory.sessions[0].writes).toEqual(["\x1b[200~" + offer.signal + "\x1b[201~", "\r", "\r"]);
  expect(f.state.observations.filter(code => code === "sent")).toHaveLength(1);
  f.restart();
  await f.step();
  expect(f.enterCount()).toBe(2);
});

it.each(["receipt", "cleared", "changed", "manual", "busy", "other session", "withdrawn", "restarted", "aborted", "late read"])(
  "does not retry Enter when %s", async mode => {
    const f = fixture(false, 50);
    f.manager.start(id);
    f.state.stuck = mode !== "cleared";
    await f.step();
    const signal = f.state.draft;
    if (mode === "receipt") f.state.confirmed = true;
    if (mode === "changed") f.state.draft = signal.replace("Run node", "Run  node");
    if (mode === "manual") { await f.manager.write(id, "."); f.state.draft = signal; }
    if (mode === "busy") f.state.status = "Working";
    if (mode === "other session") f.state.screenId = randomUUID();
    if (mode === "withdrawn") f.state.items = [];
    if (mode === "restarted") { f.restart(); await f.step(); }
    if (mode === "aborted") f.state.current = false;
    if (mode === "late read") f.state.duringRead = () => { f.state.confirmed = true; };
    await vi.waitFor(() => expect(f.state.receipts.length).toBeGreaterThan(0));
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(f.enterCount()).toBe(1);
    if (["receipt", "late read", "aborted"].includes(mode)) expect(f.state.receipts.some(r => r.operation === "fail")).toBe(false);
    if (mode === "cleared") expect(f.state.receipts.at(-1)).toMatchObject({ channel: "cli", code: "read_timeout" });
  }
);

function folderFixture(wake = false) {
  const f = fixture();
  const row = f.manager.start(id);
  const screen = prompt(row.cwd, row.runId!);
  const session = f.factory.sessions[0];
  const original = folders.confirmLaunchFolder;
  const verify = vi.fn(async () => true);
  vi.spyOn(folders, "confirmLaunchFolder").mockImplementation((launch, record, term, current, reserve, authorize) =>
    original(launch, record, term, current, reserve, authorize, verify));
  Object.assign(session, { snapshot: async () => screen });
  const offer = Object.assign(assignment(wake ? "running" : "queued", wake ? randomUUID() : undefined),
    { autoTrustFolder: true as boolean | undefined });
  f.state.items = [offer];
  return { ...f, row, session, screen, offer, verify };
}

it.each([false, true])("confirms exact titleless startup only once without sending news on that screen (wake: %s)", async wake => {
  const f = folderFixture(wake);
  f.offer.signal = news;
  f.screen.cols = 173;
  f.screen.output = "\x1b[?1049h\x1b[H  \x1b[2m" + f.screen.output
    .replace("Folder access\r\n", "")
    .replace("\r\n\r\nTrust", "\x1b[0m\r\n\r\n  Trust")
    .replace("settings.\r\nFolder", "settings.\x1b[1CFolder")
    .replace("a model", "a\r\n  model")
    .replace("› 1. Trust and continue", "\x1b[7;1m› 1. Trust and continue\x1b[0m");
  await f.step();
  expect(f.verify).toHaveBeenCalledWith(f.row.pid, sessionId);
  expect(f.session.writes).toEqual(["\r"]);
  f.restart();
  await f.step();
  expect(f.session.writes).toEqual(["\r"]);
});

it.each(["path", "warning", "selection", "alternative", "footer", "transcript", "extra"])(
  "rejects a titleless trust dialog with unexpected %s", async mode => {
    const f = folderFixture();
    const output = f.screen.output.replace("Folder access\r\n", "");
    f.screen.output = {
      path: output.replace(f.row.cwd, f.row.cwd + "-other"),
      warning: output.replace("Your trust decision will be saved.", ""),
      selection: output.replace("› 1.", "1.").replace("2. Back", "› 2. Back"),
      alternative: output.replace("2. Back", "2. Go"),
      footer: output.replace("ctrl+c quit", ""),
      transcript: "Previous turn\r\n" + output,
      extra: output + "\r\nExtra content"
    }[mode]!;
    await f.step();
    expect(f.verify).not.toHaveBeenCalled();
    expect(f.session.writes).toEqual([]);
  });

it.each([false, true])("confirms the exact folder once per run before delivery (wake: %s)", async wake => {
  const f = folderFixture(wake);
  await f.step();
  expect(f.verify).toHaveBeenCalledWith(f.row.pid, sessionId);
  expect(f.session.writes).toEqual(["\r"]);
  expect(f.state.receipts).toEqual([]);
  expect(f.control.get(id).binding).toBeFalsy();
  f.restart();
  await f.step();
  expect(f.session.writes).toEqual(["\r"]);
});

it.each(["withdrawn", "missing flag", "false flag", "changed wake", "other screen", "manual", "pid", "run", "offline"])
  ("refuses folder confirmation if the final check changes: %s", async mode => {
    const f = folderFixture(true);
    let reads = 0;
    f.state.duringRead = () => {
      if (++reads !== 2) return;
      if (mode === "withdrawn") f.state.items = [];
      if (mode === "missing flag") f.offer.autoTrustFolder = undefined;
      if (mode === "false flag") f.offer.autoTrustFolder = false;
      if (mode === "changed wake") f.offer.wakeId = randomUUID();
      if (mode === "other screen") f.screen.output = "Approve command?";
      if (mode === "manual") void f.manager.write(id, "x");
      if (mode === "pid") f.row.pid = 321;
      if (mode === "run") f.row.runId = randomUUID();
      if (mode === "offline") f.state.offline = true;
    };
    await f.step();
    expect(reads).toBe(2);
    expect(f.session.writes).toEqual(mode === "manual" ? ["x"] : []);
  });

it("reserves before an uncertain Enter and never confirms again on reconnect", async () => {
  const f = folderFixture();
  f.session.write = data => { f.session.writes.push(data); throw Error("lost reply"); };
  await f.step();
  f.restart();
  await f.step();
  expect(f.session.writes).toEqual(["\r"]);
});

it("does not start an independent fresh-folder watcher on a task wake", async () => {
  const f = fixture();
  const row = f.manager.list().find(r => r.id === id)!;
  f.manager.expectFreshFolder(id, { cwd: row.cwd, guid: sessionId, command: row.command, unchanged: () => true });
  const confirm = vi.spyOn(f.manager, "confirmFolder");
  f.state.status = "Working";
  await f.step();
  expect(f.factory.sessions).toHaveLength(1);
  expect(confirm).not.toHaveBeenCalled();
});

it("reports a folder prompt without submitting it", async () => {
  const f = fixture();
  f.manager.start(id);
  Object.assign(f.factory.sessions[0], { snapshot: async () => ({
    cols: 120, rows: 20, output: "Folder access\r\nD:\\test\r\n› 1. Trust and continue"
  }) });
  await f.step();
  expect(f.state.receipts[0]).toMatchObject({ operation: "fail", code: "folder_access" });
  expect(f.factory.sessions[0].writes).toEqual([]);
});

it("recovers starting without PID from the same host run only, never from a screen", async () => {
  const f = fixture();
  const row = f.manager.start(id);
  row.status = "starting"; row.pid = undefined;
  const run = { consoleId: id, pid: 5678, status: "running", runId: String(randomUUID()) };
  Object.assign(f.factory, { listRuns: async () => [run] });
  await f.step();
  expect(row.pid).toBeUndefined();
  expect(f.state.receipts[0]).toMatchObject({ code: "starting_without_pid" });
  run.runId = row.runId!;
  await f.step();
  expect(row.pid).toBe(5678);
  expect(f.enterCount()).toBe(0);
  await f.step();
  expect(f.enterCount()).toBe(1);
});

it.each([true, false])("delivers Claude CLI only once on a matching idle user run (cliSignal supplied: %s)", async explicit => {
  const f = fixture(true);
  const row = f.manager.start(id);
  const offer = f.state.items[0];
  const cli = taskSignal(offer.deliveryId);
  offer.signal = mcpSignal(offer.deliveryId);
  offer.cliSignal = explicit ? cli : undefined;
  f.register();
  f.state.status = "Working";
  await f.step();
  f.state.status = "Ready";
  f.state.draft = "my draft";
  await f.step();
  expect(f.probe).not.toHaveBeenCalled();
  expect(f.factory.sessions[0].writes).toEqual([]);
  f.state.draft = "";
  await f.step();
  expect(f.probe).toHaveBeenCalledWith(process.pid, row.pid);
  f.restart();
  await f.step();
  expect(f.factory.sessions[0].writes).toEqual(["\x1b[200~" + cli + "\x1b[201~", "\r"]);
  expect(f.state.observations).toEqual(["busy", "draft", "ready", "sent"]);
  offer.status = "running";
  offer.wakeId = randomUUID();
  await f.step();
  await f.step();
  expect(f.enterCount()).toBe(2);
  f.state.items = [];
  await f.step(hour * 2);
  expect(f.factory.sessions[0].killed).toBe(false);
});

it("refuses missing, ambiguous, stale, busy or wrong Claude identities and altered signals", async () => {
  const f = fixture(true);
  const row = f.manager.start(id);
  const item = f.state.items[0];
  const cmd = row.command;
  for (const suffix of [" --fork-session", " && echo hi", " --resume " + randomUUID()]) {
    expect(workSession({ ...row, command: cmd + suffix }, sessionId)).toBeUndefined();
  }
  expect(workSession({ ...row, args: ["/K", "claude --resume " + randomUUID()] }, sessionId)).toBeUndefined();
  await f.step();
  for (const patch of [{ sessionId: randomUUID() }, { pid: 1 }, { cwd: "wrong" }, { status: "busy" }, { procStart: "999" }, { kind: "background" }]) {
    f.register(patch);
    await f.step();
  }
  f.register();
  item.cliSignal = taskSignal(randomUUID());
  await f.step();
  item.cliSignal = taskSignal(item.deliveryId) + "\n";
  await f.step();
  item.cliSignal = undefined;
  item.signal = mcpSignal(randomUUID());
  await f.step();
  expect(f.factory.sessions[0].writes).toEqual([]);
});

it.each(["identity", "signal", "draft", "busy"])("never presses Enter or retries Claude after a change to %s during paste", async mode => {
  const f = fixture(true);
  f.manager.start(id);
  f.register();
  f.state.duringRead = () => {
    if (!f.state.draft) return;
    if (mode === "identity") f.register({ sessionId: randomUUID() });
    if (mode === "signal") f.state.items[0].cliSignal = "wrong";
    if (mode === "draft") f.state.draft += " user text";
    if (mode === "busy") f.state.status = "Working";
  };
  await f.step();
  f.state.duringRead = undefined;
  f.state.items[0].cliSignal = undefined;
  f.state.status = "Ready";
  f.state.draft = "";
  f.register();
  f.restart();
  await f.step();
  expect(f.factory.sessions[0].writes).toHaveLength(1);
  expect(f.enterCount()).toBe(0);
});

it("wakes only unclaimed Claude sessions and closes only its verified idle run after an hour", async () => {
  const f = fixture(true);
  f.register();
  await f.step();
  expect(f.factory.sessions).toHaveLength(0);
  fs.unlinkSync(path.join(f.dataDir, "sessions", process.pid + ".json"));
  await f.step();
  f.register();
  await f.step();
  expect(f.enterCount()).toBe(1);
  f.state.items = [];
  await f.step();
  f.register({ status: "busy" });
  await f.step(hour);
  expect(f.factory.sessions[0].killed).toBe(false);
  f.register();
  await f.step();
  expect(f.factory.sessions[0].killed).toBe(true);
});

it("wakes only explicitly provisioned temporary agents in AGENTS_TEMP", async () => {
  const f = fixture();
  const row = f.manager.list()[0];
  row.project = "AGENTS_TEMP";
  row.persistent = false;
  await f.step();
  expect(f.factory.sessions).toHaveLength(0);
  row.ytasksAgent = true;
  await f.step();
  await f.step();
  expect(f.enterCount()).toBe(1);
  expect(row.persistent).toBe(false);
});

const news = "Call MCP ytask_news";
const cliNews = "node D:/b/Mine/GIT_Work/YTasks/scripts/agent.js news";

it.each([false, true])("sends only the exact news invitation and keeps receipts scoped to each wake (Claude: %s)", async claude => {
  const f = fixture(claude);
  f.manager.start(id);
  if (claude) f.register();
  const item = f.state.items[0];
  item.signal = news;
  item.cliSignal = cliNews;
  f.state.draft = " ";
  await f.step();
  expect(f.factory.sessions[0].writes).toEqual([]);
  f.state.draft = "";
  await f.step();
  const text = claude ? cliNews : news;
  expect(f.factory.sessions[0].writes).toEqual(["\x1b[200~" + text + "\x1b[201~", "\r"]);
  expect(f.state.receipts[0]).toMatchObject({ operation: "check", deliveryId: item.deliveryId, channel: claude ? "cli" : "mcp" });
  f.restart();
  await f.step();
  expect(f.enterCount()).toBe(1);
  item.status = "running";
  item.wakeId = randomUUID();
  await f.step();
  await f.step();
  expect(f.enterCount()).toBe(2);
  expect(f.state.receipts.some(x => x.wakeId === item.wakeId)).toBe(true);
});

it.each(["snapshot", "receipt"])("does not wake or paste after news was read first (%s), including on restart", async source => {
  const f = fixture();
  const item = Object.assign(f.state.items[0], { signal: news, delivered: source === "snapshot" });
  f.state.confirmed = source === "receipt";
  await f.step();
  expect(f.factory.sessions).toHaveLength(0);
  f.restart();
  item.delivered = false;
  f.state.confirmed = false;
  await f.step();
  expect(f.factory.sessions).toHaveLength(0);
  f.manager.start(id);
  await f.step();
  expect(f.factory.sessions[0].writes).toEqual([]);
  Object.assign(item, { status: "running", wakeId: randomUUID(), delivered: true });
  await f.step();
  f.restart();
  item.delivered = false;
  await f.step();
  expect(f.factory.sessions[0].writes).toEqual([]);
  item.wakeId = randomUUID();
  await f.step();
  expect(f.enterCount()).toBe(1);
});

it.each([2, 3])("blocks a news receipt arriving during recheck %i before paste or Enter", async phase => {
  const f = fixture();
  f.manager.start(id);
  const item = Object.assign(f.state.items[0], { signal: news, delivered: false });
  let reads = 0;
  f.state.duringRead = () => { if (++reads === phase) item.delivered = true; };
  await f.step();
  expect(f.factory.sessions[0].writes).toEqual(phase === 2 ? [] : ["\x1b[200~" + news + "\x1b[201~"]);
  expect(f.state.receipts.some(r => r.operation === "fail")).toBe(false);
});

it("does not wake for modified news, malformed delivered, or missing and altered Claude CLI", async () => {
  const f = fixture(true);
  const item = Object.assign(f.state.items[0], { delivered: "true" as unknown, signal: news, cliSignal: cliNews });
  await f.step();
  item.delivered = false;
  item.signal = news + ".";
  await f.step();
  item.signal = news;
  f.state.items[0].cliSignal = undefined;
  await f.step();
  item.cliSignal = cliNews + " ";
  await f.step();
  expect(f.factory.sessions).toHaveLength(0);
});

it.each([false, true])("validates the exact short number and preserves the channel and delivery identity (Claude: %s)", async claude => {
  const f = fixture(claude);
  f.manager.start(id);
  if (claude) f.register();
  const offer = f.state.items[0];
  const mcp = mcpSignal(offer.deliveryId);
  const cli = taskSignal(offer.deliveryId);
  Object.assign(offer, { taskId: 101, shortId: 7, signal: mcp.replace("YTasks.", "YTasks #8."), cliSignal: cli });
  await f.step();
  expect(f.enterCount()).toBe(0);
  offer.signal = mcp.replace("YTasks.", "YTasks #7.");
  if (claude) {
    await f.step();
    expect(f.enterCount()).toBe(0);
  }
  offer.cliSignal = cli.replace("YTasks.", "YTasks #7.");
  await f.step();
  expect(f.factory.sessions[0].writes).toEqual(["\x1b[200~" + (claude ? offer.cliSignal : offer.signal) + "\x1b[201~", "\r"]);
  expect(f.fetch.mock.calls.some(([, init]) => {
    if (!init?.body) return false;
    const receipt = JSON.parse(String(init.body));
    return receipt.code === "sent" && receipt.taskId === 101 && receipt.channel === (claude ? "cli" : "mcp");
  })).toBe(true);
  Object.assign(offer, { shortId: undefined, signal: mcp, cliSignal: cli });
  f.restart();
  await f.step();
  expect(f.enterCount()).toBe(1);
});

it("deduplicates both signal formats by delivery and wake IDs across restarts", async () => {
  const f = fixture();
  f.manager.start(id);
  const offer = f.state.items[0];
  const legacy = offer.signal;
  const mcp = mcpSignal(offer.deliveryId);
  offer.signal = mcp;
  await f.step();
  offer.signal = legacy;
  f.restart();
  await f.step();
  expect(f.enterCount()).toBe(1);
  offer.status = "running";
  offer.wakeId = randomUUID();
  await f.step();
  offer.signal = mcp;
  f.restart();
  await f.step();
  expect(f.enterCount()).toBe(2);
  offer.wakeId = randomUUID();
  await f.step();
  await f.step();
  expect(f.factory.sessions[0].writes).toEqual([mcp, legacy, mcp].flatMap(s => ["\x1b[200~" + s + "\x1b[201~", "\r"]));
});

it("rejects altered MCP signals before waking a slot and accepts only the exact matching offer", async () => {
  const f = fixture();
  const item = f.state.items[0];
  const exact = mcpSignal(item.deliveryId);
  for (const signal of [mcpSignal(randomUUID()), exact + "\n", exact + " extra", "`" + exact + "`",
    exact.replace("ytasks_agent_read", "ytasks_agent_act"), exact.replace("deliveryId=", "deliveryId =")]) {
    item.signal = signal;
    await f.step();
  }
  expect(f.factory.sessions).toHaveLength(0);
  item.signal = exact;
  await f.step();
  await f.step();
  expect(f.factory.sessions[0].writes).toEqual(["\x1b[200~" + exact + "\x1b[201~", "\r"]);
});

it("rechecks the selected signal before pasting when the service switches formats", async () => {
  const f = fixture();
  f.manager.start(id);
  const item = f.state.items[0];
  let reads = 0;
  f.state.duringRead = () => { if (++reads === 2) item.signal = mcpSignal(item.deliveryId); };
  await f.step();
  expect(f.factory.sessions[0].writes).toEqual([]);
  await f.step();
  expect(f.factory.sessions[0].writes).toEqual(["\x1b[200~" + item.signal + "\x1b[201~", "\r"]);
});

it("reports a single space as a draft, not a queue, and does not write or spam observations", async () => {
  const f = fixture();
  f.manager.start(id);
  f.state.status = "Working";
  await f.step();
  await f.step();
  f.state.status = "Ready";
  f.state.draft = " ";
  await f.step();
  await f.step();
  expect(f.factory.sessions[0].writes).toEqual([]);
  expect(f.state.draft).toBe(" ");
  f.state.draft = "";
  await f.step();
  expect(f.state.observations).toEqual(["busy", "draft", "ready", "sent"]);
  expect(f.enterCount()).toBe(1);
});

it.each(["running", "review", "waiting"])("delivers each %s wake once, never taking ownership of a user run", async status => {
  const f = fixture();
  f.manager.start(id);
  const offer = f.state.items[0];
  await f.step();
  offer.status = status;
  await f.step();
  offer.wakeId = randomUUID();
  f.state.status = "Working";
  await f.step();
  f.state.status = "Ready";
  f.state.draft = "mine";
  await f.step();
  expect(f.enterCount()).toBe(1);
  f.state.draft = "";
  await f.step();
  f.restart();
  await f.step();
  expect(f.enterCount()).toBe(2);
  offer.wakeId = randomUUID();
  await f.step();
  expect(f.enterCount()).toBe(3);
  expect(f.factory.sessions[0].writes.filter(w => w.includes(offer.signal))).toHaveLength(3);
  expect(f.control.get(id).binding).toBeUndefined();
  f.state.items = [];
  await f.step();
  await f.step(hour);
  expect(f.factory.sessions[0].killed).toBe(false);
});

it.each(["running", "review", "waiting"])("wakes a sleeping slot only on an explicit %s wake, retaining its temporary lifecycle", async status => {
  const f = fixture();
  const item = assignment(status);
  f.state.items = [item];
  await f.step();
  item.wakeId = "bad-id";
  await f.step();
  item.wakeId = randomUUID();
  item.status = "blocked";
  await f.step();
  expect(f.factory.sessions).toHaveLength(0);
  item.status = status;
  await f.step();
  expect(f.enterCount()).toBe(1);
  f.restart();
  await f.step();
  expect(f.enterCount()).toBe(1);
  f.state.items = [];
  await f.step();
  await f.step(hour);
  expect(f.factory.sessions[0].killed).toBe(true);
  f.state.items = [item];
  await f.step();
  expect(f.factory.sessions).toHaveLength(1);
});

it.each([2, 3])("rechecks the wake ID at read %i and never retries a paste with uncertain outcome", async phase => {
  const f = fixture();
  f.manager.start(id);
  const item = assignment("running", randomUUID());
  f.state.items = [item];
  let reads = 0;
  f.state.duringRead = () => { if (++reads === phase) f.state.items = [{ ...item, wakeId: randomUUID() }]; };
  await f.step();
  expect(f.enterCount()).toBe(0);
  expect(f.factory.sessions[0].writes).toHaveLength(phase === 2 ? 0 : 1);
  f.restart();
  f.state.items = [item];
  f.state.draft = "";
  await f.step();
  expect(f.enterCount()).toBe(phase === 2 ? 1 : 0);
});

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

it.each(["raw", "MCP", "disconnect", "restart"])("relinquishes temporary ownership after %s and never closes the user run", async mode => {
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
  expect(f.enterCount()).toBe(mode === "raw" || mode === "MCP" ? 2 : 1);
  expect(f.factory.sessions.at(-1)?.killed).toBe(false);
  expect(f.control.get(id).binding).toBeUndefined();
  f.state.items = [];
  await f.step();
  await f.step(hour);
  expect(f.factory.sessions.at(-1)?.killed).toBe(false);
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

it("does not start held tasks, unverifiable targets or arbitrary signals and never writes held tasks", async () => {
  const f = fixture();
  for (const status of ["running", "waiting", "blocked"]) { f.state.items = [assignment(status)]; await f.step(); }
  f.state.items = [{ ...assignment(), sessionId: randomUUID() }];
  await f.step();
  f.state.items = [{ ...assignment(), signal: "unexpected" }];
  await f.step();
  expect(f.factory.sessions).toHaveLength(0);
  f.manager.start(id);
  f.state.items = [assignment("waiting")];
  await f.step();
  f.state.items = [];
  await f.step();
  await f.step(hour);
  expect(f.factory.sessions[0].writes).toEqual([]);
  expect(f.factory.sessions[0].killed).toBe(false);
});

it("waits for busy, draft, other owner, unknown and mismatched live sessions; delivers once without adopting the console", async () => {
  const f = fixture();
  const run = f.manager.start(id);
  const session = f.factory.sessions[0];
  const offer = f.state.items[0];
  for (const status of ["Working", "Thinking", "???"]) {
    f.state.status = status;
    await f.step();
  }
  f.state.status = "Ready";
  await f.manager.write(id, "personal");
  await f.step();
  expect(f.state.draft).toBe("personal");
  f.state.draft = "";
  const binding = f.control.acquire(id, run.runId!, "Other");
  await f.step();
  f.control.release(id, run.runId!, binding.id);
  f.state.screenId = randomUUID();
  await f.step();
  expect(session.writes).toEqual(["personal"]);
  f.state.screenId = sessionId;
  await Promise.all([f.step(), f.step()]);
  await f.step();
  f.restart();
  await f.step();
  expect(session.writes).toEqual(["personal", "\x1b[200~" + offer.signal + "\x1b[201~", "\r"]);
  expect(JSON.parse(fs.readFileSync(path.join(f.dataDir, "ytasks-work.json"), "utf8"))).toEqual({
    leases: [], consumed: [offer.deliveryId]
  });
  expect(f.control.get(id).binding).toBeUndefined();
  f.state.items = [];
  await f.step();
  await f.step(2 * hour);
  expect(f.manager.list()[0].runId).toBe(run.runId);
  expect(session.killed).toBe(false);
  expect(f.factory.sessions).toHaveLength(1);
});

it.each(["cancel", "different offer", "manual", "restart", "busy", "lost assignment"])("does not consume an offer if %s happens before paste", async mode => {
  const f = fixture();
  f.manager.start(id);
  const offer = f.state.items[0];
  let calls = 0;
  f.state.duringRead = () => {
    if (++calls !== 2) return;
    if (mode === "cancel") f.state.items = [];
    if (mode === "different offer") f.state.items = [assignment()];
    if (mode === "manual") void f.manager.write(id, "typing");
    if (mode === "restart") f.manager.restart(id);
    if (mode === "busy") f.state.status = "Working";
    if (mode === "lost assignment") f.state.offline = true;
  };
  await f.step();
  expect(f.factory.sessions.flatMap(s => s.writes)).toEqual(mode === "manual" ? ["typing"] : []);
  f.state.items = [offer];
  f.state.status = "Ready";
  f.state.offline = false;
  f.state.draft = "";
  f.restart();
  await f.step();
  expect(f.factory.sessions.at(-1)?.writes.slice(-2)).toEqual(["\x1b[200~" + offer.signal + "\x1b[201~", "\r"]);
});

it.each([2, 3])("rejects an offer replaced by edit/confirm during assignment read %i", async read => {
  const f = fixture();
  f.manager.start(id);
  const old = f.state.items[0];
  const replacement = assignment();
  let calls = 0;
  f.state.duringRead = () => { if (++calls === read) f.state.items = [replacement]; };
  await f.step();
  expect(f.enterCount()).toBe(0);
  expect(f.factory.sessions[0].writes).toHaveLength(read === 2 ? 0 : 1);
  if (read === 3) {
    expect(f.state.draft).toBe(old.signal);
    await f.step();
    expect(f.enterCount()).toBe(0);
    f.state.draft = ""; // A human cleared the unsubmitted paste.
  }
  await f.step();
  f.restart();
  await f.step();
  expect(f.enterCount()).toBe(1);
  expect(f.factory.sessions[0].writes.at(-2)).toContain(replacement.signal);
});

it("does not send Enter after offer withdrawal, or retry after restart even if the draft disappears", async () => {
  const f = fixture();
  f.manager.start(id);
  const offer = f.state.items[0];
  let calls = 0;
  f.state.duringRead = () => { if (++calls === 3) f.state.items = []; };
  await f.step();
  f.state.items = [offer];
  f.state.draft = "";
  f.restart();
  await f.step();
  expect(f.factory.sessions[0].writes).toEqual(["\x1b[200~" + offer.signal + "\x1b[201~"]);
  expect(f.state.observations).not.toContain("sent");
});

it("preserves historical consumed IDs even without a lease and even if the agent is free", async () => {
  const f = fixture();
  f.manager.start(id);
  fs.writeFileSync(path.join(f.dataDir, "ytasks-work.json"), JSON.stringify({ leases: [], consumed: [f.state.items[0].deliveryId] }));
  f.restart();
  await f.step();
  expect(f.factory.sessions[0].writes).toEqual([]);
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

it("reports Claude Code occupancy to both UI and wait without sending input or touching TTL", async () => {
  const f = fixture();
  const app = createApp(f.manager);
  try {
    const api = request(app);
    const url = "/api/ytasks/consoles/example/occupancy";
    f.manager.list()[0].command = "cd /d D:\\repo && title example && claude --resume " + sessionId;
    expect((await api.get(url)).body.occupancy).toBe("sleeping");
    const row = f.manager.start(id);
    const before = row.lastAccessedAt;
    const snapshot = vi.spyOn(f.manager, "terminalScreen");
    const bar = "─".repeat(50);
    for (const [draft, footer, expected] of [
      ["", "auto mode on", "free"], ["", "esc to interrupt", "busy"],
      ["user input", "esc to interrupt", "draft"], ["user input", "", "draft"]
    ]) {
      snapshot.mockResolvedValue({ cols: 80, rows: 20, output: "\x1bc\x1b[?2004h\x1b[16;1H" +
        bar + " example ─\r\n❯\u00a0" + draft + "\r\n" + bar + "\r\nClaude\r\n" + footer + "\x1b[17;3H" });
      expect((await api.get(url)).body.occupancy).toBe(expected);
      expect((await api.get("/api/ytasks/occupancy")).body.example).toBe(expected);
    }
    row.command = '"C:\\Program Files\\Claude\\claude.exe"';
    expect((await api.get(url)).body.occupancy).toBe("draft");
    row.command = "echo claude";
    expect((await api.get(url)).body.occupancy).toBe("unknown");
    expect(row.lastAccessedAt).toBe(before);
    expect(f.factory.sessions[0].writes).toEqual([]);
  } finally { app.locals.control.dispose(); app.locals.folders.dispose(); }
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
