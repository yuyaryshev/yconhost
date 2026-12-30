import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readAgentJson, writeAgentJson } from "./agentFiles.js";
import { claudeOccupancy } from "./claudeOccupancy.js";
import { claudeResume, ClaudeSessions } from "./claudeSession.js";
import { codexComposer, composerOccupancy } from "./consoleInput.js";
import type { ConsoleManager } from "./consoleManager.js";
import type { ExternalControl } from "./externalControl.js";
import { ycodexHome } from "./folders/ycodexLaunch.mjs";
import { liveConsole, resumeTarget, temporaryTaskAgent } from "./taskDelivery.js";
import type { ConsoleRecord } from "./types.js";
import { ytasksRequest, type YTasksProxyConfig } from "./ytasksProxy.js";
import { workSession } from "./ytasksWork.js";

const endpoint = "/internal/yconsole/technical";
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
type Item = {
  taskId: number; operationId: string; consoleId: string; sessionId: string;
  status: "queued" | "running" | "blocked";
  operation: { kind: "restart" } | { kind: "changeModel"; model: string };
};
type Result = { state: "done" | "failed" | "unconfirmed"; detail: string };
type OnRestart = (old: ConsoleRecord, next: ConsoleRecord) => void;
type Entry = {
  request: string; started: number; previousPid?: number; previousRun?: string;
  nextRun?: string; modelName?: string; result?: Result;
};

function valid(item: Item) {
  const op = item?.operation;
  return Number.isSafeInteger(item?.taskId) && item.taskId > 0 && typeof item.consoleId === "string" &&
    typeof item.operationId === "string" && uuid.test(item.operationId) &&
    typeof item.sessionId === "string" && uuid.test(item.sessionId) &&
    ["queued", "running", "blocked"].includes(item.status) &&
    (op?.kind === "restart" && Object.keys(op).length === 1 ||
      op?.kind === "changeModel" && Object.keys(op).length === 2 &&
      typeof op.model === "string" && /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(op.model));
}

// Only the terminal resume command may be rewritten. No trailing prompts,
// shell operators, alternative profiles, or arbitrary Codex config flags.
function plan(row: ConsoleRecord, item: Item) {
  const { command, shell, args } = row;
  if (!/^cmd(?:\.exe)?$/i.test(path.basename(shell)) || args.length !== 2 ||
      args[0].toLowerCase() !== "/k" || args[1] !== command || /[\r\n|<>^%!\x00]/.test(command)) return;
  const parts = command.trim().split(/\s*&&\s*/);
  const launch = parts.pop()!;
  if (parts.some(p => !/^(?:cls|cd\s+\/d\s+(?:"[^"&]+"|[^"&]+)|title\s+[^"&]+|set "CODEX_HOME=[^"&]+")$/i.test(p))) return;
  const op = item.operation;
  if (claudeResume(command)) return op.kind === "restart" ? {} : undefined;
  const target = resumeTarget(row);
  if (!target || !/^y?codex(?:\.exe|\.cmd)?\s+(?:--no-daemon\s+)?resume\s+(?:"[\da-f-]{36}"|[\da-f-]{36})(?:\s+(?:--dangerously-bypass-approvals-and-sandbox|--bypass-safety-y|(?:-m|--model)(?:=|\s+)[\w.-]+|-c\s+model_reasoning_effort=(?:"\w+"|\w+)))*$/i.test(launch)) return;
  if (op.kind === "restart") return {};
  const home = target[1].toLowerCase() === "ycodex" ? ycodexHome() :
    parts.map(p => /^set "CODEX_HOME=([^"]+)"$/i.exec(p)?.[1]).find(Boolean) ??
      process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
  const flag = /\s+(?:-m|--model)(?:=|\s+)[\w.-]+/gi;
  if ((launch.match(flag)?.length ?? 0) > 1) return;
  try {
    const catalog = JSON.parse(fs.readFileSync(path.join(home, "models_cache.json"), "utf8"));
    const match = catalog.models.find((m: { slug: string; visibility: string }) => m.slug === op.model && m.visibility === "list");
    if (!match) return;
    return { command: command.trimEnd().slice(0, -launch.length) + launch.replace(flag, "") + " --model " + op.model,
      modelName: String(match.display_name || op.model) };
  } catch { return; }
}

export class YTasksTechnical {
  private stopped = false;
  private polling = false;
  constructor(private manager: ConsoleManager, private control: ExternalControl, private config: YTasksProxyConfig,
    private now = Date.now, private claude = new ClaudeSessions()) {}

  private async report(item: Item, state: Result["state"] | "running", detail?: string) {
    const { taskId, operationId } = item;
    const response = await ytasksRequest(this.config, endpoint, { taskId, operationId, state, detail });
    if (response.status !== 200) return false;
    const reply = await response.json();
    return reply.ok === true && reply.status === (state === "failed" ? "cancelled" : state === "unconfirmed" ? "blocked" : state);
  }

  private async ready(row: ConsoleRecord, item: Item) {
    if (!this.manager.canRestartForTask(row)) return;
    const screen = await this.manager.terminalScreen(row.id, false);
    if (screen.runId !== row.runId) return;
    if (claudeResume(row.command)) {
      if (await claudeOccupancy(screen) !== "free") return;
      const idle = await this.claude.idle(item.sessionId, row.pid!, row.cwd);
      if (idle?.()) return { model: undefined };
      return;
    }
    const input = await codexComposer(screen);
    if (input.sessionId === item.sessionId && composerOccupancy(input) === "free") return { model: input.model };
  }

  private async handle(item: Item, row: ConsoleRecord | undefined, at: number, leasedRun?: string, restarted?: OnRestart) {
    const { taskId, consoleId, sessionId, operationId, operation } = item;
    const file = path.join(this.manager.getSettings().dataDir, "ytasks-technical", operationId + ".json");
    const request = JSON.stringify([taskId, consoleId, sessionId, operation.kind, operation.kind === "changeModel" && operation.model]);
    const saved = readAgentJson<Entry | null>(file, null);
    if (saved && saved.request !== request) return;
    const entry: Entry = saved ?? { request, started: this.now(), previousPid: row?.pid, previousRun: row?.runId };
    const finish = async (state: Result["state"], detail: string) => {
      entry.result = { state, detail };
      writeAgentJson(file, entry);
      await this.report(item, state, detail);
    };
    if (entry.result) {
      if (item.status !== "blocked" || entry.result.state !== "unconfirmed")
        await this.report(item, entry.result.state, entry.result.detail);
      return;
    }
    if (item.status === "blocked") return;
    if (!row) {
      if (item.status === "running") return finish("unconfirmed", "Консоль исчезла после резервирования операции.");
      return;
    }
    const bound = () => !this.stopped && this.manager.runtimeAvailable() &&
      this.manager.list().includes(row) && !row.readonly && !row.runtimeAgent && !row.orphaned && !row.pendingRestart &&
      (temporaryTaskAgent(row) || row.persistent && row.project === this.manager.getSettings().codexContexts.projectName) &&
      workSession(row, sessionId) === sessionId && !this.manager.list().some(other => other !== row &&
        (other.sourceKey === sessionId || liveConsole(other) && other.command.toLowerCase().includes(sessionId.toLowerCase())));

    // Neither a running row nor a replayed GET is permission to restart.
    if (saved || item.status === "running") {
      if (!entry.nextRun || entry.nextRun !== row.runId || entry.nextRun === entry.previousRun || !bound())
        return finish("unconfirmed", "Нельзя подтвердить прежнюю попытку. Повторный запуск запрещён.");
      const screen = await this.ready(row, item).catch(() => undefined);
      if (screen && bound() && this.manager.canRestartForTask(row) &&
        row.runId === entry.nextRun && row.pid && row.pid !== entry.previousPid &&
        (operation.kind === "restart" || [operation.model, entry.modelName].some(name => name && name.toLowerCase() === screen.model?.toLowerCase()))) {
        return finish("done", "Сессия " + sessionId + " готова, PID " + row.pid +
          (operation.kind === "changeModel" ? ", модель " + operation.model : ""));
      }
      if (!liveConsole(row) || this.now() - entry.started >= 60_000)
        return finish("unconfirmed", "Новый запуск, сессия или модель не подтверждены. Проверьте консоль.");
      return;
    }

    if (!bound()) return finish("failed", "Не подтверждена уникальная привязка сессии.");
    if (!liveConsole(row)) return finish("failed", "Консоль не запущена.");
    const launch = plan(row, item);
    if (!launch) return finish("failed", "Не поддерживается команда запуска или модель отсутствует в каталоге CLI.");
    const { lastInputAt, command, cwd, shell } = row;
    const args = JSON.stringify(row.args);
    let interrupted = false;
    const detach = this.manager.onIntervention(id => { if (id === consoleId) interrupted = true; });
    const unchanged = () => {
      const view = this.control.get(consoleId);
      const own = view.binding?.serviceId === "YTasks" && leasedRun === row.runId;
      return !interrupted && this.now() - at <= 10_000 && (!view.binding || own) && !view.disconnected &&
        !row.nativeCli?.visible && bound() && this.manager.canRestartForTask(row) &&
        row.pid === entry.previousPid && row.runId === entry.previousRun && row.lastInputAt === lastInputAt &&
        row.command === command && row.cwd === cwd && row.shell === shell && JSON.stringify(row.args) === args;
    };
    try {
      if (!unchanged() || !await this.ready(row, item) || !unchanged()) return;
      if (!await this.report(item, "running")) return;
      const output = row.lastOutputAt;
      if (!unchanged() || !await this.ready(row, item) || !unchanged() || output !== row.lastOutputAt)
        return finish("failed", "Состояние изменилось перед перезапуском. Процесс не затронут.");
      entry.modelName = launch.modelName;
      writeAgentJson(file, entry);
      const next = this.manager.restartForTask(row, launch.command);
      entry.nextRun = next.runId;
      writeAgentJson(file, entry);
      restarted?.(row, next);
    } finally { detach(); }
  }

  private async snapshot() {
    const response = await ytasksRequest(this.config, endpoint);
    if (!response.ok) throw Error("Technical queue unavailable");
    const { observedAt, items } = await response.json() as { observedAt: string; items: Item[] };
    const at = Date.parse(observedAt);
    if (!Number.isFinite(at) || Math.abs(this.now() - at) > 10_000 || !Array.isArray(items) || !items.every(valid) ||
        new Set(items.map(i => i.consoleId)).size !== items.length || new Set(items.map(i => i.operationId)).size !== items.length)
      throw Error("Invalid technical queue");
    return { at, items };
  }

  async pending(consoleId: string) {
    return (await this.snapshot()).items.some(item => item.consoleId === consoleId);
  }

  async poll(leases?: ReadonlyMap<string, { runId: string }>, restarted?: OnRestart) {
    if (this.polling || this.stopped) return;
    this.polling = true;
    try {
      const { at, items } = await this.snapshot();
      if (this.stopped || !this.manager.runtimeAvailable()) return;
      for (const item of items) {
        const row = this.manager.list().find(r => r.id === item.consoleId);
        if (this.stopped) return;
        const lease = leases?.get(item.consoleId);
        try { await this.handle(item, row, at, lease?.runId, restarted); }
        catch { console.warn("[ytasks] technical operation unavailable", item.taskId); }
      }
    } catch { /* An unavailable service never grants permission. */ }
    finally { this.polling = false; }
  }

  dispose() { this.stopped = true; }
}
