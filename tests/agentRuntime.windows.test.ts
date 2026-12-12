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
      const slot = await agents!.create({ name: "Persisted LLM", project: "Default", cwd: directory, persistent: true, requestId: "create" });
      const first = await agents!.start(slot.id, { model: "slow", input: "before HTTP restart" }, "first");
      await until(() => {
        const state = agents!.get(first.id);
        if (["failed", "unknown"].includes(state.status)) throw new Error(JSON.stringify({ state, output: manager!.get(slot.id).outputTail }));
        return Boolean(state.pid && fs.existsSync(path.join(directory, "fixture-calls.jsonl")) && agents!.events(first.id).events.some(event => event.type === "session.bound"));
      });
      const pid = agents!.get(first.id).pid!; const consoleRunId = manager!.get(slot.id).runId;
      const activityCount = agents!.events(first.id).events.filter(event => event.type === "provider.activity").length;
      await manager!.write(slot.id, "MANUAL_TERMINAL_INPUT_NOT_PROVIDER_ACTIVITY\r");
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(agents!.events(first.id).events.filter(event => event.type === "provider.activity")).toHaveLength(activityCount);
      expect(JSON.stringify(agents!.events(first.id))).not.toContain("MANUAL_TERMINAL_INPUT_NOT_PROVIDER_ACTIVITY");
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
      const telemetry = await agents!.start(slot.id, { model: "telemetry", input: "protocol events" }, "telemetry");
      await until(() => agents!.get(telemetry.id).status === "completed");
      await until(() => agents!.events(telemetry.id).events.some(event => event.type === "run.exited"));
      const events = agents!.events(telemetry.id).events;
      expect(events.filter(event => event.type === "provider.activity").map(event => event.data)).toEqual(expect.arrayContaining([{ channel: "stdout" }, { channel: "stderr" }]));
      expect(events.filter(event => event.type.startsWith("tool.")).map(event => event.type)).toEqual(["tool.started", "tool.output", "tool.completed"]);
      expect(events.find(event => event.type === "tool.output")?.data).toEqual({ id: "fixture-tool", command: "inspect", output: "partial output" });
      expect(events.every(event => event.runId === telemetry.id && event.requestId === "telemetry")).toBe(true);
      for (const model of ["warning", "warning-nonzero"]) {
        await until(() => manager!.get(slot.id).status === "exited");
        const run = await agents!.start(slot.id, { model, input: "warning acceptance" }, model);
        await until(() => agents!.get(run.id).status === (model === "warning" ? "completed" : "failed"));
        await until(() => agents!.events(run.id).events.some(event => event.type === "run.exited"));
        const evidence = agents!.events(run.id).events;
        expect(evidence.find(event => event.type === "provider.error")?.data).toMatchObject({ type: "item.completed", item: { type: "error", message: expect.stringContaining("unrecognized configuration") } });
        expect(evidence.find(event => event.type === "provider.exited")?.data).toEqual({ exitCode: model === "warning" ? 0 : 7, signal: null, completionType: "turn.completed" });
        expect(evidence.find(event => event.type === "run.exited")?.data).toMatchObject({ exitCode: model === "warning" ? 0 : 1 });
        if (model === "warning") expect(agents!.get(run.id).result).toBe("fixture-result: warning acceptance");
        else expect(agents!.get(run.id).error).toContain("CLI exited 7");
      }
      await until(() => manager!.get(slot.id).status === "exited");
      const failure = await agents!.start(slot.id, { model: "telemetry-error", input: "provider evidence" }, "telemetry-error");
      await until(() => agents!.get(failure.id).status === "failed");
      expect(agents!.events(failure.id).events.find(event => event.type === "provider.error")?.data).toEqual({ type: "turn.failed", error: { code: "rate_limit_exceeded", http_status: 429, message: "fixture limit", window_minutes: 300, resets_at: 1800000000 } });
      await until(() => manager!.get(slot.id).status === "exited");
      const third = await agents!.start(slot.id, { model: "hang", input: "test shutdown" }, "third");
      await until(() => fs.existsSync(path.join(directory, "fixture-child.pid")));
      const child = Number(fs.readFileSync(path.join(directory, "fixture-child.pid"), "utf8"));
      agents!.stop(third.id, "stop");
      await until(() => !alive(child));
      await until(() => agents!.get(third.id).status === "stopped");
      await until(() => manager!.get(slot.id).status === "exited");
      config.accounts.find(account => account.provider === "mimic")!.executable = process.execPath;
      config.accounts.find(account => account.provider === "mimic")!.args = [path.resolve("scripts/fixtures/phase-agent.mjs")];
      agents!.catalog.save(config);
      const manifestFile = path.join(directory, "manifest.json");
      const mcpConfigFile = path.join(directory, "phase.json");
      fs.writeFileSync(mcpConfigFile, JSON.stringify({ mcpServers: { replay: { command: process.execPath, args: ["phase"] } } }));
      fs.writeFileSync(manifestFile, JSON.stringify({ tag: "phase", servers: ["replay"] }));
      const launch = { provider: "mimic" as const, input: "test replay", manifestFile, mcpConfigFile, recordingFile: manifestFile };
      const replay = await agents!.start(slot.id, launch, "replay");
      await until(() => agents!.get(replay.id).status === "completed");
      await until(() => agents!.events(replay.id).events.some(event => event.type === "run.exited"));
      expect(agents!.get(replay.id).result).toBe("phase: test replay");
      expect(agents!.events(replay.id).events.map(event => event.type)).toEqual(expect.arrayContaining(["mcp.ready", "tool.completed", "message.completed", "run.exited"]));
      await until(() => manager!.get(slot.id).status === "exited");
      fs.writeFileSync(manifestFile, JSON.stringify({ tag: "phase", servers: ["replay"], hang: true }));
      const replayStop = await agents!.start(slot.id, launch, "replay-stop");
      await until(() => agents!.events(replayStop.id).events.some(event => event.type === "mcp.ready"));
      const replayPid = agents!.get(replayStop.id).pid!;
      agents!.stop(replayStop.id, "stop-replay");
      await until(() => agents!.get(replayStop.id).status === "stopped" && !alive(replayPid));
    } finally {
      folders!.dispose(); manager!.dispose(); client!.disconnect(); await broker.close(); fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 65000);
}
