import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { TerminalHost } from "../src/server/terminalHost.js";
import { RuntimeClient } from "../src/server/runtimeClient.js";
import { ConsoleManager } from "../src/server/consoleManager.js";
import { ConsoleStore } from "../src/server/consoleStore.js";
import { ProjectStore } from "../src/server/projectStore.js";
import { FolderService } from "../src/server/folderService.js";
import { AgentRuntime } from "../src/server/agentRuntime.js";
import { LogStore } from "../src/server/logStore.js";
import { loadSettings } from "../src/server/settings.js";

async function until(check: () => boolean | Promise<boolean>, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (!await check()) { if (Date.now() >= deadline) throw new Error("Agent runtime integration timed out"); await new Promise(resolve => setTimeout(resolve, 50)); }
}
function alive(pid: number) { try { process.kill(pid, 0); return true; } catch { return false; } }

for (const backend of ["standard", "yopenconsole"] as const) {
  const native = "D:\\b\\Mine\\GIT_Work\\yopenconsole\\bin\\x64\\Release\\yopenconsole.exe";
  it.runIf(process.platform === "win32" && (backend === "standard" || fs.existsSync(native)))(`preserves a new LLM worker through HTTP ownership loss on ${backend}, resumes exactly and closes its process tree`, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "yconhost-agent-win-"));
    const settings = { ...loadSettings(path.join(directory, "absent")), dataDir: directory };
    settings.terminal = { ...settings.terminal, host: backend, yopenconsolePath: native };
    const broker = new TerminalHost(settings); await broker.listen();
    let manager: ConsoleManager, client: RuntimeClient, folders: FolderService, agents: AgentRuntime;
    const connect = async () => {
      client = new RuntimeClient(directory); manager = new ConsoleManager(settings, new LogStore(settings), client, new ConsoleStore(settings), new ProjectStore(settings));
      await manager.initializeRuntime(); folders = new FolderService(manager); agents = new AgentRuntime(manager, folders);
    };
    await connect();
    try {
      const config = agents!.catalog.get();
      config.accounts.find(account => account.provider === "codex")!.executable = process.execPath;
      config.accounts.find(account => account.provider === "codex")!.args = [path.resolve("scripts/fixtures/agent-cli.mjs")];
      agents!.catalog.save(config);
      const slot = await agents!.create({ name: "Persisted LLM", cwd: directory, persistent: true, requestId: "create" });
      const first = await agents!.start(slot.id, { model: "slow", input: "before HTTP restart" }, "first");
      await until(() => {
        const state = agents!.get(first.id);
        if (["failed", "unknown"].includes(state.status)) throw new Error(JSON.stringify({ state, output: manager!.get(slot.id).outputTail }));
        return Boolean(state.pid && fs.existsSync(path.join(directory, "fixture-calls.jsonl")));
      });
      const pid = agents!.get(first.id).pid!; const consoleRunId = manager!.get(slot.id).runId;
      folders!.dispose(); manager!.dispose();
      await new Promise(resolve => setTimeout(resolve, 500)); expect(alive(pid)).toBe(true);
      await connect();
      expect(manager!.get(slot.id)).toMatchObject({ runId: consoleRunId, runtimeAgent: true });
      expect(agents!.operation("first").run?.id).toBe(first.id);
      await until(() => agents!.get(first.id).status === "completed");
      expect(agents!.get(first.id).result).toBe("fixture-result: before HTTP restart");
      await until(() => manager!.get(slot.id).status === "exited");
      const second = await agents!.input(first.id, "second turn", "second");
      await until(() => agents!.get(second.id).status === "completed");
      const calls = fs.readFileSync(path.join(directory, "fixture-calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(calls).toHaveLength(2); expect(calls[1].sessionId).toBe(calls[0].sessionId);
      expect(agents!.events(first.id).events.some(event => event.type === "turn.completed")).toBe(true);
      await until(() => manager!.get(slot.id).status === "exited");
      const third = await agents!.start(slot.id, { model: "hang", input: "test shutdown" }, "third");
      await until(() => fs.existsSync(path.join(directory, "fixture-child.pid")));
      const child = Number(fs.readFileSync(path.join(directory, "fixture-child.pid"), "utf8"));
      agents!.stop(third.id, "stop");
      await until(() => !alive(child));
      await until(() => agents!.get(third.id).status === "stopped");
    } finally {
      folders!.dispose(); manager!.dispose(); client!.disconnect(); await broker.close(); fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 45000);
}
