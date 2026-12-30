import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import xtermHeadless from "@xterm/headless";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TerminalHost } from "../src/server/terminalHost.js";
import { RuntimeClient } from "../src/server/runtimeClient.js";
import { FakeTerminalFactory } from "../src/server/terminal.js";
import { ConsoleManager } from "../src/server/consoleManager.js";
import { ConsoleStore } from "../src/server/consoleStore.js";
import { ProjectStore } from "../src/server/projectStore.js";
import { LogStore } from "../src/server/logStore.js";
import { loadSettings } from "../src/server/settings.js";
import { runtimeTokenPath } from "../src/server/runtimeProtocol.js";
import { createApp } from "../src/server/api.js";

async function until(check: () => boolean, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Runtime condition timed out");
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

describe("Persistent terminal host", () => {
  let dir: string;
  let settings: ReturnType<typeof loadSettings>;
  let host: TerminalHost;
  let factory: FakeTerminalFactory;
  let client: RuntimeClient;
  let manager: ConsoleManager;

  async function connect() {
    client = new RuntimeClient(dir);
    manager = new ConsoleManager(settings, new LogStore(settings), client, new ConsoleStore(settings), new ProjectStore(settings));
    await manager.initializeRuntime();
  }
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "yconhost-runtime-"));
    settings = { ...loadSettings(path.join(dir, "absent")), dataDir: dir };
    factory = new FakeTerminalFactory();
    host = new TerminalHost(settings, factory);
    await host.listen();
    await connect();
  });
  afterEach(async () => { manager?.dispose(); client?.disconnect(); await host?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  it("does not overwrite a ready event received before the start promise continuation", async () => {
    const request = client.request.bind(client);
    const spy = vi.spyOn(client, "request").mockImplementation(async (method, args) => {
      const state = await request(method, args);
      // Simulate an older starting reply buffered with the running broadcast.
      return method === "start" ? { ...state, status: "starting", pid: undefined } : state;
    });
    try {
      const row = manager.create({ project: "Tasks", name: "Race", command: "echo test" });
      await manager.terminalScreen(row.id);
      expect(row.status).toBe("running");
      expect(row.pid).toBe(factory.sessions[0].pid);
    } finally { spy.mockRestore(); }
  });

  it("reattaches existing runs, preserves partial input and read marks, logs offline output once and never starts idle slots", async () => {
    const idle = manager.registerConsole({ project: "Tasks", name: "Idle", noRun: true });
    const running = manager.create({ project: "Tasks", name: "Live", command: "echo live" });
    await until(() => manager.get(running.id).status === "running");
    await manager.write(running.id, "partial-input");
    factory.sessions[0].push("\r\nError: before restart\r\n");
    await until(() => manager.get(running.id).outputTail.includes("before restart"));
    manager.markRead(running.id);
    const before = manager.get(running.id);
    manager.dispose();
    expect(factory.sessions[0].killed).toBe(false);
    factory.sessions[0].push("Warning: while HTTP offline\r\n");
    await new Promise(resolve => setTimeout(resolve, 130));
    await connect();
    const after = manager.get(running.id);
    expect(after).toMatchObject({ pid: before.pid, runId: before.runId, lastStartedAt: before.lastStartedAt, lastInputAt: before.lastInputAt, status: "running" });
    expect(after.cards.find(card => card.message.includes("before restart"))?.read).toBe(true);
    expect(after.outputTail.match(/while HTTP offline/g)).toHaveLength(1);
    expect(manager.get(idle.id).status).toBe("idle");
    expect(factory.sessions).toHaveLength(1);
    expect((await manager.terminalScreen(running.id)).output).toContain("partial-input");
    await manager.write(running.id, " after-reconnect");
    expect(factory.sessions[0].writes).toEqual(["partial-input", " after-reconnect"]);
    manager.stop(running.id);
    await until(() => factory.sessions[0].killed);
  });

  it("restores alternate-buffer contents, styles, cursor and input modes from canonical xterm state", async () => {
    const running = manager.create({ name: "TUI" });
    await until(() => manager.get(running.id).status === "running");
    factory.sessions[0].push("normal screen\x1b[?1049h\x1b[2J\x1b[3;5H\x1b[31mTUI\x1b[0m\x1b[?2004h\x1b[?1000h");
    await until(() => manager.get(running.id).outputTail.includes("TUI"));
    manager.dispose();
    await connect();
    const snapshot = await manager.terminalScreen(running.id);
    const mirror = new xtermHeadless.Terminal({ cols: snapshot.cols, rows: snapshot.rows, allowProposedApi: true });
    try {
      await new Promise<void>(resolve => mirror.write(snapshot.output, resolve));
      expect(mirror.buffer.active.type).toBe("alternate");
      expect(mirror.buffer.active.getLine(2)?.translateToString(true)).toBe("    TUI");
      expect(mirror.buffer.active.cursorX).toBe(7);
      expect(mirror.buffer.active.cursorY).toBe(2);
      expect(mirror.modes.bracketedPasteMode).toBe(true);
      expect(mirror.modes.mouseTrackingMode).toBe("vt200");
      expect(mirror.buffer.active.getLine(2)?.getCell(4)?.getFgColor()).toBe(1);
    } finally { mirror.dispose(); }
  });

  it("restarts only the requested run without stale close messages killing its replacement", async () => {
    const running = manager.create({ project: "Tasks", name: "Restart" });
    await until(() => manager.get(running.id).status === "running");
    const before = manager.get(running.id);
    manager.restart(running.id);
    await until(() => factory.sessions.length === 2 && manager.get(running.id).status === "running");
    expect(factory.sessions[0].killed).toBe(true);
    expect(factory.sessions[1].killed).toBe(false);
    expect(manager.get(running.id).runId).not.toBe(before.runId);
    await expect(client.request("close", { consoleId: running.id, runId: before.runId })).rejects.toThrow("superseded");
    expect(factory.sessions[1].killed).toBe(false);
  });

  it("returns a delivery error when host connectivity is lost, and never retries input on reconnect", async () => {
    const running = manager.create({ name: "Connectivity" });
    await until(() => manager.get(running.id).status === "running");
    client.disconnect();
    await until(() => !manager.runtimeAvailable());
    await request(createApp(manager)).post(`/api/consoles/${running.id}/raw-input`).send({ data: "must-not-execute" }).expect(400);
    await request(createApp(manager)).get("/api/health").expect(503);
    expect(factory.sessions[0].writes).toEqual([]);
    expect(factory.sessions[0].killed).toBe(false);
    manager.dispose();
    await connect();
    expect(factory.sessions[0].writes).toEqual([]);
    await manager.write(running.id, "once");
    expect(factory.sessions[0].writes).toEqual(["once"]);
  });

  it("keeps naturally exited runs stopped during recovery and does not respawn after a fresh host", async () => {
    const running = manager.create({ name: "Exit" });
    await until(() => manager.get(running.id).status === "running");
    factory.sessions[0].kill();
    await until(() => manager.get(running.id).status === "exited");
    manager.dispose();
    await connect();
    expect(manager.get(running.id).status).toBe("exited");
    expect(factory.sessions).toHaveLength(1);
    manager.dispose();
    await host.close();
    factory = new FakeTerminalFactory();
    host = new TerminalHost(settings, factory);
    await host.listen();
    await connect();
    expect(manager.get(running.id).status).toBe("idle");
    expect(factory.sessions).toHaveLength(0);
  });

  it("automatically recovers a broken pipe and resynchronizes offline output without duplicating the process", async () => {
    const running = manager.create({ name: "Reconnect" });
    await until(() => manager.get(running.id).status === "running");
    const before = manager.get(running.id);
    (client as unknown as { socket: net.Socket }).socket.destroy();
    await until(() => !manager.runtimeAvailable());
    factory.sessions[0].push("OUTPUT_DURING_PIPE_LOSS\r\n");
    await until(() => manager.runtimeAvailable() && manager.get(running.id).outputTail.includes("OUTPUT_DURING_PIPE_LOSS"));
    expect(manager.get(running.id)).toMatchObject({ pid: before.pid, runId: before.runId, runtimeConnected: true });
    expect(factory.sessions).toHaveLength(1);
    await manager.write(running.id, "after-reconnect");
    expect(factory.sessions[0].writes).toEqual(["after-reconnect"]);
  });

  it("recovers an already-started process after its original start acknowledgement is lost", async () => {
    const rpc = client.request.bind(client);
    client.request = async (method, args, handshake) => {
      const result = await rpc(method, args, handshake);
      if (method === "start") {
        await new Promise(resolve => setTimeout(resolve, 100));
        throw new Error("Simulated lost start acknowledgement");
      }
      return result;
    };
    const running = manager.create({ name: "Lost start acknowledgement" });
    await until(() => factory.sessions.length === 1);
    const pid = factory.sessions[0].pid;
    (client as unknown as { socket: net.Socket }).socket.destroy();
    await until(() => !manager.runtimeAvailable());
    await until(() => manager.runtimeAvailable() && manager.get(running.id).pid === pid && manager.get(running.id).status === "running");
    await manager.write(running.id, "only-once");
    expect(factory.sessions).toHaveLength(1);
    expect(factory.sessions[0].writes).toEqual(["only-once"]);
    expect(factory.sessions[0].killed).toBe(false);
  });

  it("applies log rotation policy to the owning host without restarting its process", async () => {
    const running = manager.create({ name: "Policy" });
    await until(() => manager.get(running.id).status === "running");
    const before = manager.get(running.id);
    manager.updateSettings({ ...settings, log: { ...settings.log, maxBytes: 2048 } });
    await manager.configureRuntime();
    factory.sessions[0].push("x".repeat(3000));
    const rotated = path.join(dir, "logs", `${running.id}.log.1`);
    await until(() => fs.existsSync(rotated));
    expect(fs.readFileSync(rotated, "utf8")).toContain("x".repeat(3000));
    expect(manager.get(running.id)).toMatchObject({ pid: before.pid, runId: before.runId });
    await expect(client.configure({ ...settings, log: { ...settings.log, rotateFiles: -1 } })).rejects.toThrow("limits");
  });

  it("removes an expired temporary slot rather than retaining it for another TTL after its exit marker", async () => {
    manager.updateSettings({ ...settings, temporaryConsoles: { ttlHours: 1 / 3600, cleanupIntervalMs: 1000 } });
    await manager.configureRuntime();
    const temporary = manager.create({ name: "Expiring", persistent: false });
    await until(() => manager.get(temporary.id).status === "running");
    await until(() => !manager.list().some(item => item.id === temporary.id));
    expect(factory.sessions[0].killed).toBe(true);
    expect(new ConsoleStore(settings).load().some(item => item.id === temporary.id)).toBe(false);
  });

  it("extends a silent terminal's broker TTL through input and targeted access, then expires it with HTTP disconnected", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const hour = 3600000;
    const start = Date.parse("2026-12-12T08:00:00Z");
    try {
      vi.setSystemTime(start);
      const console = manager.create({ project: "Temp", name: "silent", persistent: false });
      await until(() => manager.list().find(row => row.id === console.id)?.status === "running");
      const session = factory.sessions[0];
      vi.spyOn(session, "write").mockImplementation(() => {});
      vi.setSystemTime(start + 3 * hour);
      await manager.write(console.id, "silent input");
      vi.setSystemTime(start + 6 * hour);
      host["sweep"]();
      expect(session.killed).toBe(false);
      manager.getState(console.id);
      await Promise.resolve();
      const [run] = await client.listRuns();
      expect(run.lastAccessedAt).toBe(new Date().toISOString());
      manager.dispose(); client.disconnect();
      vi.setSystemTime(start + 9 * hour);
      host["sweep"]();
      expect(session.killed).toBe(false);
      vi.setSystemTime(start + 10 * hour + 1);
      host["sweep"]();
      expect(session.killed).toBe(true);
    } finally { vi.useRealTimers(); vi.restoreAllMocks(); }
  });

  it("authenticates pipe clients, rejects stale operations and deduplicates a repeated acknowledged input request", async () => {
    const running = manager.create({ name: "Dedup" });
    await until(() => manager.get(running.id).status === "running");
    const socket = net.createConnection(host.address);
    const replies = new Map<string, any>();
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", chunk => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) { const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1); if (message.id) replies.set(message.id, message); }
    });
    const rpc = async (id: string, method: string, args: unknown, expiresAt = Date.now() + 50_000) => {
      replies.delete(id); socket.write(`${JSON.stringify({ id, method, args, expiresAt })}\n`);
      await until(() => replies.has(id)); return replies.get(id);
    };
    try {
      const token = JSON.parse(fs.readFileSync(runtimeTokenPath(dir), "utf8")).token;
      expect((await rpc("auth", "hello", { token, version: 1 })).result.version).toBe(1);
      const id = crypto.randomUUID();
      const args = { consoleId: running.id, runId: manager.get(running.id).runId, data: "unique" };
      await rpc(id, "input", args);
      await rpc(id, "input", args);
      expect(factory.sessions[0].writes).toEqual(["unique"]);
      expect((await rpc("expired", "input", args, Date.now() - 1)).error).toContain("Expired");
    } finally { socket.destroy(); }
    const bad = net.createConnection(host.address);
    try {
      const message = new Promise<string>(resolve => bad.once("data", chunk => resolve(chunk.toString())));
      bad.write(JSON.stringify({ id: "bad", method: "hello", args: { version: 1, token: "я".repeat(64) } }) + "\n");
      expect(await message).toContain("authentication/protocol mismatch");
    } finally { bad.destroy(); }
  });
});
