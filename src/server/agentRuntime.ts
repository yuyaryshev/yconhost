import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import type { AgentEvent, AgentLaunch, AgentRun, ModelSelection, SessionRenameResult } from "../shared/agentRuntime.js";
import type { ConsoleManager } from "./consoleManager.js";
import type { FolderService } from "./folderService.js";
import { AgentCatalog, providerCapabilities } from "./agentCatalog.js";
import { readAgentJson, runtimeId, writeAgentJson } from "./agentFiles.js";
import { renameCodexSession } from "./folders/codexSession.mjs";
import { agentAccountEnvironment, redactAgentText } from "./agentProviders.js";
import { readPhaseMcp, requireLocalFile } from "./agentPhase.js";

interface AgentSlot { consoleId: string; externalKey?: string; lastLaunch?: AgentLaunch; closedAt?: string }
interface AgentSession { id: string; selection: ModelSelection; home?: string; nativeSessionId?: string; runIds: string[] }
interface Operation { requestId: string; signature: string; kind: "create" | "start" | "stop"; consoleId: string; runId?: string }
interface Registry { slots: AgentSlot[]; sessions: AgentSession[]; operations: Operation[]; runs: Array<{ id: string; consoleId: string }> }

function signature(value: unknown): string {
  const normalize = (item: any): any => Array.isArray(item) ? item.map(normalize) : item && typeof item === "object" ? Object.fromEntries(Object.keys(item).sort().filter(key => item[key] !== undefined).map(key => [key, normalize(item[key])])) : item;
  return crypto.createHash("sha256").update(JSON.stringify(normalize(value))).digest("hex");
}

function checkExternalSession(nativeId: string): void {
  if (process.platform !== "win32") return;
  const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new(); Get-CimInstance Win32_Process -Filter \"Name='codex.exe' OR Name='claude.exe' OR Name='node.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"
  ], { encoding: "utf8", windowsHide: true, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
  const parsed = output.trim() ? JSON.parse(output) : [];
  const rows: Array<{ ProcessId: number; CommandLine?: string }> = Array.isArray(parsed) ? parsed : [parsed];
  const escaped = nativeId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?:\\bresume|--resume|--session-id|-r)(?:=|\\s+)["']?${escaped}(?:["']|\\s|$)`, "i");
  if (rows.some(row => row.ProcessId !== process.pid && pattern.test(row.CommandLine ?? ""))) throw new Error("SESSION_BUSY: an existing CLI owns this session");
}

export class AgentRuntime {
  readonly catalog: AgentCatalog;
  private readonly root: string;
  private readonly registryFile: string;
  private registry: Registry;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly manager: ConsoleManager, private readonly folders: FolderService) {
    this.root = path.join(manager.getSettings().dataDir, "agent-runs");
    this.registryFile = path.join(manager.getSettings().dataDir, "agent-registry.json");
    this.registry = readAgentJson(this.registryFile, { slots: [], sessions: [], operations: [], runs: [] });
    this.catalog = new AgentCatalog(manager.getSettings().dataDir);
  }
  private save(): void { writeAgentJson(this.registryFile, this.registry); }
  private directory(id: string): string { return path.join(this.root, runtimeId(id)); }
  private serial<T>(operation: () => Promise<T>): Promise<T> { const next = this.queue.catch(() => undefined).then(operation); this.queue = next.catch(() => undefined); return next; }
  private slot(id: string): AgentSlot { const slot = this.registry.slots.find(slot => slot.consoleId === id); if (!slot) throw new Error("Agent console not found"); return slot; }
  private previous(requestId: string, signature: string): Operation | undefined {
    runtimeId(requestId, "requestId");
    const old = this.registry.operations.find(item => item.requestId === requestId);
    if (old && old.signature !== signature) throw new Error("Request id conflict");
    return old;
  }

  create(body: { requestId: string; name: string; project?: string; cwd: string; persistent: boolean; externalKey?: string; tags?: string[] }) {
    return this.serial(async () => {
      const project = this.folders.manualConsoleProject(body.project, body.persistent);
      const key = signature(["create", body]);
      const before = this.previous(body.requestId, key);
      if (before) return this.manager.get(before.consoleId);
      if (typeof body.persistent !== "boolean" || typeof body.name !== "string" || !body.name.trim() || !body.cwd || !path.isAbsolute(body.cwd) || !fs.statSync(body.cwd).isDirectory()) throw new Error("name, existing absolute cwd and explicit persistent boolean are required");
      if (body.externalKey !== undefined) runtimeId(body.externalKey, "externalKey");
      const existing = body.externalKey && this.registry.slots.find(slot => slot.externalKey === body.externalKey && this.manager.list().some(record => record.id === slot.consoleId));
      if (existing) { this.registry.operations.push({ requestId: body.requestId, signature: key, kind: "create", consoleId: existing.consoleId }); this.save(); return this.manager.get(existing.consoleId); }
      const record = this.manager.registerConsole({ name: body.name.trim(), project, cwd: body.cwd, persistent: body.persistent, tags: body.tags, command: "", shell: process.execPath, args: [], noRun: true, gatherErrors: false, runtimeAgent: true });
      this.registry.slots.push({ consoleId: record.id, externalKey: body.externalKey });
      this.registry.operations.push({ requestId: body.requestId, signature: key, kind: "create", consoleId: record.id }); this.save();
      return record;
    });
  }

  start(consoleId: string, launch: AgentLaunch, requestId: string, purpose?: "timeline", authorize?: (consoleId: string) => void) {
    return this.serial(async () => {
      const key = signature(purpose ? ["start", consoleId, launch, purpose] : ["start", consoleId, launch]);
      const before = this.previous(requestId, key);
      if (before) return this.get(before.runId!);
      const slot = this.slot(consoleId);
      authorize?.(consoleId);
      const record = this.manager.get(consoleId);
      if (["starting", "running", "ready"].includes(record.status)) throw new Error("RUN_ACTIVE");
      if (!launch || typeof launch.input !== "string" && (!launch.input || typeof launch.input !== "object" || Array.isArray(launch.input)) || JSON.stringify(launch.input).length > 512 * 1024) throw new Error("Text or structured input up to 512 KiB is required");
      const { selection, account } = this.catalog.resolve(launch);
      if (launch.alias !== undefined && (selection.provider !== "claude" || typeof launch.alias !== "string" || !launch.alias.trim() || launch.alias.length > 200)) throw new Error("alias is a Claude CLI session name up to 200 characters; use the console name for other providers");
      if (launch.instructions !== undefined && (typeof launch.instructions !== "string" || launch.instructions.length > 65536 || !["codex", "claude"].includes(selection.provider))) throw new Error("Additional instructions up to 64 KiB are supported by CLI adapters");
      const phase = selection.provider === "codex" || selection.provider === "mimic";
      const mimic = selection.provider === "mimic";
      if (launch.mcpConfigFile !== undefined && !phase && selection.provider !== "claude") throw new Error("mcpConfigFile is only supported by Codex, Claude and Mimic");
      const mcpConfigFile = launch.mcpConfigFile === undefined ? undefined : requireLocalFile(launch.mcpConfigFile, "mcpConfigFile");
      const phaseMcp = phase && mcpConfigFile ? readPhaseMcp(mcpConfigFile) : undefined;
      if (launch.manifestFile !== undefined && (!phase || !phaseMcp)) throw new Error("manifestFile requires a phase MCP configuration");
      const manifestFile = launch.manifestFile === undefined ? undefined : requireLocalFile(launch.manifestFile, "manifestFile");
      if (launch.recordingFile !== undefined && !mimic) throw new Error("recordingFile is Mimic-only");
      const recordingFile = launch.recordingFile === undefined ? undefined : requireLocalFile(launch.recordingFile, "recordingFile");
      if (mimic && (!account.executable || !manifestFile || !recordingFile || !phaseMcp)) throw new Error("Mimic requires a configured executable and launch mcpConfigFile, manifestFile and recordingFile");
      if (phaseMcp && typeof launch.input !== "string") throw new Error("Phase input must be text");
      let session = launch.sessionRef ? this.registry.sessions.find(item => item.id === launch.sessionRef) : undefined;
      if (launch.sessionRef && !session) throw new Error("Session not found");
      if (session) {
        if (session.selection.provider !== selection.provider || session.selection.account !== selection.account || session.home !== account.home) throw new Error("Session belongs to another provider/account");
        if (!providerCapabilities(selection.provider).resumeSession) throw new Error("Provider has no remote session resume");
        this.refreshSession(session);
        if (!session.nativeSessionId) throw new Error("Session identity is unknown; cannot resume");
        if (session.runIds.some(id => ["starting", "running", "unknown"].includes(this.get(id).status)) || this.manager.list().some(item => item.id !== consoleId && ["starting", "running", "ready"].includes(item.status) && item.command.includes(session!.nativeSessionId!))) throw new Error("SESSION_BUSY");
        checkExternalSession(session.nativeSessionId);
      } else {
        session = { id: crypto.randomUUID(), selection, home: account.home, runIds: [] };
        this.registry.sessions.push(session);
      }
      const id = crypto.randomUUID();
      const run: AgentRun = { id, consoleId, requestId, selection, sessionRef: session.id, status: "starting", startedAt: new Date().toISOString() };
      const directory = this.directory(id);
      writeAgentJson(path.join(directory, "launch.json"), { run, provider: { selection, account, cwd: record.cwd, input: launch.input, nativeSessionId: session.nativeSessionId, alias: launch.alias, instructions: launch.instructions, mcpConfigFile: phase ? undefined : mcpConfigFile, phaseMcp, manifestFile, recordingFile, resume: Boolean(launch.sessionRef), purpose } });
      writeAgentJson(path.join(directory, "state.json"), run);
      session.runIds.push(id); this.registry.runs.push({ id, consoleId });
      this.registry.operations.push({ requestId, signature: key, kind: "start", consoleId, runId: id });
      slot.lastLaunch = { ...launch, input: "" }; slot.closedAt = undefined;
      this.save();
      const worker = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./agentWorkerMain.ts" : "./agentWorkerMain.js", import.meta.url));
      const args = [...(worker.endsWith(".ts") ? ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href] : []), worker, directory];
      // Run under the existing terminal broker so HTTP restarts never own this process.
      this.manager.configureLaunch(consoleId, process.execPath, args, `${selection.provider}: ${selection.model}`);
      const started = this.manager.start(consoleId, true);
      run.consoleRunId = started.runId;
      writeAgentJson(path.join(directory, "binding.json"), { consoleRunId: started.runId });
      if (started.status === "exited") { run.status = "failed"; run.error = "Terminal broker could not start agent"; writeAgentJson(path.join(directory, "state.json"), run); }
      return this.get(id);
    });
  }

  get(id: string, touch = true): AgentRun & { capabilities: ReturnType<typeof providerCapabilities> } {
    const indexed = this.registry.runs.find(run => run.id === id);
    if (!indexed) throw new Error("Agent run not found");
    const directory = this.directory(id);
    const run = readAgentJson<AgentRun>(path.join(directory, "state.json"), undefined!);
    if (!run) throw new Error("Agent run state unavailable");
    const consoleRecord = this.manager.list().find(item => item.id === run.consoleId);
    if (touch && consoleRecord?.persistent === false) this.manager.get(consoleRecord.id);
    const binding = readAgentJson<{ consoleRunId?: string }>(path.join(directory, "binding.json"), {});
    run.consoleRunId = binding.consoleRunId;
    if (["starting", "running"].includes(run.status)) {
      const record = this.manager.list().find(item => item.id === run.consoleId);
      if (!record || record.status === "exited" || record.status === "idle" && run.status === "running" || binding.consoleRunId && record.runId && binding.consoleRunId !== record.runId) {
        run.status = "unknown";
        if (!run.pid && record?.status === "exited" && record.runtimeConnected !== false) { run.status = "failed"; run.error = "Agent process exited before initializing"; }
        if (run.pid) {
          try { process.kill(run.pid, 0); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") {
              run.status = fs.existsSync(path.join(directory, "stop.json")) || this.registry.slots.find(slot => slot.consoleId === run.consoleId)?.closedAt ? "stopped" : "failed";
              run.error = run.status === "failed" ? "Agent process exited without a final result" : undefined;
            }
          }
        }
      }
    }
    return { ...run, capabilities: providerCapabilities(run.selection.provider) };
  }

  list(consoleId?: string) { return this.registry.runs.filter(run => !consoleId || run.consoleId === consoleId).map(run => this.get(run.id, Boolean(consoleId))); }
  console(consoleId: string) {
    const slot = this.registry.slots.find(slot => slot.consoleId === consoleId);
    if (!slot) return undefined;
    const latest = this.registry.runs.filter(run => run.consoleId === consoleId).at(-1);
    return { closedAt: slot.closedAt, run: latest ? this.get(latest.id) : undefined };
  }
  operation(requestId: string) {
    const operation = this.registry.operations.find(item => item.requestId === requestId);
    if (!operation) throw new Error("Operation not found; reconcile console state before retry");
    return { ...operation, run: operation.runId ? this.get(operation.runId) : undefined };
  }
  events(id: string, after = 0) {
    this.get(id);
    if (!Number.isSafeInteger(after) || after < 0) throw new Error("Invalid event cursor");
    const file = path.join(this.directory(id), "events.jsonl");
    const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const rows: AgentEvent[] = text.split("\n").slice(0, -1).filter(Boolean).map(line => JSON.parse(line));
    const events = rows.filter(event => event.sequence > after).slice(0, 200);
    if (after > (rows.at(-1)?.sequence ?? 0)) throw new Error("Event history unavailable; read run state");
    return { events, cursor: events.at(-1)?.sequence ?? after };
  }
  sessions() { for (const session of this.registry.sessions) this.refreshSession(session); return structuredClone(this.registry.sessions); }
  renameSession(id: string, name: string): Promise<SessionRenameResult> {
    return this.serial(async () => {
      if (typeof name !== "string" || !name.trim() || name.trim().length > 200 || /[\0\r\n]/.test(name)) throw new Error("name must be a nonempty single line up to 200 characters");
      const session = this.registry.sessions.find(item => item.id === id);
      if (!session) throw new Error("Session not found");
      this.refreshSession(session);
      const result: SessionRenameResult = { sessionRef: session.id, provider: session.selection.provider, account: session.selection.account, home: session.home, nativeSessionId: session.nativeSessionId, name: name.trim(), renamed: false, supported: session.selection.provider === "codex", message: "" };
      if (!result.supported) return { ...result, message: result.provider === "claude" ? "Native Claude rename is not supported; set alias on a CLI launch instead." : "This provider has no native session rename." };
      if (!session.nativeSessionId) return { ...result, message: "Native session identity is not known; nothing was renamed." };
      const account = this.catalog.get().accounts.find(item => item.provider === session.selection.provider && item.id === session.selection.account);
      if (!account || !session.home || account.home !== session.home) return { ...result, message: "The exact original account/home is unavailable or changed; nothing was renamed." };
      try {
        const renamed = await renameCodexSession({ cwd: session.home, sessionId: session.nativeSessionId, name: result.name, env: agentAccountEnvironment(account), executable: account.executable, args: account.args });
        return { ...result, ...renamed };
      } catch (error) {
        return { ...result, supported: (error as { code?: number }).code !== -32601, message: redactAgentText(error instanceof Error ? error.message : String(error)) };
      }
    });
  }
  importSession(launch: AgentLaunch, nativeSessionId: string): AgentSession {
    runtimeId(nativeSessionId, "nativeSessionId");
    const { selection, account } = this.catalog.resolve(launch);
    if (!providerCapabilities(selection.provider).resumeSession) throw new Error("Provider does not support native sessions");
    for (const session of this.registry.sessions) this.refreshSession(session);
    const old = this.registry.sessions.find(session => session.nativeSessionId === nativeSessionId && session.selection.provider === selection.provider && session.home === account.home);
    if (old) return structuredClone(old);
    const session: AgentSession = { id: crypto.randomUUID(), selection, home: account.home, nativeSessionId, runIds: [] };
    this.registry.sessions.push(session); this.save(); return structuredClone(session);
  }
  private refreshSession(session: AgentSession) {
    for (const runId of session.runIds) {
      const saved = readAgentJson<{ nativeSessionId?: string }>(path.join(this.directory(runId), "session.json"), {});
      if (saved.nativeSessionId) session.nativeSessionId = saved.nativeSessionId;
    }
  }
  close(consoleId: string): void { const slot = this.registry.slots.find(slot => slot.consoleId === consoleId); if (slot) { slot.closedAt = new Date().toISOString(); this.save(); } }
  stop(id: string, requestId: string) {
    const run = this.get(id); const key = signature(["stop", id]);
    const before = this.previous(requestId, key); if (before) return this.get(id);
    const record = this.manager.get(run.consoleId);
    if (run.consoleRunId && record.runId !== run.consoleRunId) throw new Error("STALE_RUN");
    if (["starting", "running", "unknown"].includes(run.status)) {
      this.close(run.consoleId);
      writeAgentJson(path.join(this.directory(id), "stop.json"), { at: new Date().toISOString() });
      this.manager.stop(run.consoleId);
    }
    this.registry.operations.push({ requestId, signature: key, kind: "stop", consoleId: run.consoleId, runId: id }); this.save();
    return { ...run, stopRequested: true };
  }
  input(id: string, input: AgentLaunch["input"], requestId: string, authorize?: (consoleId: string) => void) {
    const run = this.get(id);
    const launch = { ...this.slot(run.consoleId).lastLaunch, ...run.selection, sessionRef: run.capabilities.resumeSession ? run.sessionRef : undefined, input };
    const before = this.previous(requestId, signature(["start", run.consoleId, launch]));
    if (before) return Promise.resolve(this.get(before.runId!));
    if (this.registry.runs.filter(item => item.consoleId === run.consoleId).at(-1)?.id !== id) throw new Error("STALE_RUN");
    if (["starting", "running", "unknown"].includes(run.status)) throw new Error("INPUT_UNSUPPORTED: this single-shot adapter cannot accept live input; wait for completion");
    return this.start(run.consoleId, launch, requestId, undefined, authorize);
  }
}
