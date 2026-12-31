import fs from "node:fs";
import path from "node:path";
import { readAgentJson, writeAgentJson } from "./agentFiles.js";
import { codexComposer, composerOccupancy } from "./consoleInput.js";
import { claudeComposer, claudeOccupancy } from "./claudeOccupancy.js";
import { claudeResume, ClaudeSessions } from "./claudeSession.js";
import type { ConsoleManager } from "./consoleManager.js";
import type { ExternalControl } from "./externalControl.js";
import { ycodexHome } from "./folders/ycodexLaunch.mjs";
import { liveConsole, resumeTarget, temporaryTaskAgent } from "./taskDelivery.js";
import type { ConsoleRecord } from "./types.js";
import { ytasksRequest, type YTasksProxyConfig } from "./ytasksProxy.js";
import type { YTasksTechnical } from "./ytasksTechnical.js";

const hour = 60 * 60 * 1000;
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const service = "YTasks";
const newsSignal = "Call MCP ytask_news";
const cliNewsSignal = "node D:/b/Mine/GIT_Work/YTasks/scripts/agent.js news";
type Work = {
  consoleId: string; sessionId: string; taskId: number; shortId?: number | null; deliveryId: string; wakeId?: string;
  signal: string; cliSignal?: string; status: "queued" | "running" | "waiting" | "blocked" | "review";
  autoTrustFolder?: boolean;
  delivered?: boolean;
  deliveryFailure?: { code: string; at: string } | null;
};
type Lease = {
  consoleId: string; runId: string; sessionId: string; nativeId: string;
  lastInputAt?: string; closeAt?: number; deliveryId: string; writing?: boolean;
};
type Journal = { leases: Lease[]; consumed: string[] };
type Observation = "starting" | "unknown" | "busy" | "draft" | "ready" | "sent";

// Follow-ups reuse the agent's delivery credential, not its deduplication key.
const wakeStatuses = new Set(["running", "review", "waiting"]);
function signalId(item: Work) {
  return item.status === "queued" ? item.deliveryId : wakeStatuses.has(item.status) ? item.wakeId : undefined;
}

function signalPrefix(shortId?: number | null) {
  return shortId == null ? "YTasks." : "YTasks #" + shortId + ".";
}

export function taskSignal(id: string, shortId?: number | null) {
  return signalPrefix(shortId) + " Run node D:/b/Mine/GIT_Work/YTasks/scripts/agent.js " + id + " read and follow the instructions.";
}

function matchesTaskSignal(item: Work) {
  if (item.shortId != null && (!Number.isSafeInteger(item.shortId) || item.shortId < 1)) return false;
  return item.signal === newsSignal || item.signal === taskSignal(item.deliveryId, item.shortId) ||
    item.signal === `${signalPrefix(item.shortId)} Use local MCP ytasks_agent_read with deliveryId=${item.deliveryId} and follow the instructions.`;
}

function deliveryText(item: Work, row: ConsoleRecord) {
  if (!claudeResume(row.command)) return item.signal;
  if (item.cliSignal === cliNewsSignal) return cliNewsSignal;
  // Older YTasks snapshots expose only the validated Codex signal.
  const cli = taskSignal(item.deliveryId, item.shortId);
  if (item.cliSignal === cli || item.cliSignal === undefined && item.signal !== newsSignal) return cli;
}

function receiptChannel(item: Work, row: ConsoleRecord) {
  return claudeResume(row.command) || item.signal === taskSignal(item.deliveryId, item.shortId) ? "cli" : "mcp";
}

function snapshot(value: any, now: number) {
  const at = Date.parse(value?.observedAt);
  if (!Number.isFinite(at) || Math.abs(at - now) > 10_000 || !Array.isArray(value.items)) throw Error("Invalid or stale YTasks snapshot");
  const work = new Map<string, Work>();
  const ids = new Set<string>();
  for (const item of value.items) {
    if (!item || typeof item.consoleId !== "string" || !item.consoleId || work.has(item.consoleId)
      || typeof item.sessionId !== "string" || !item.sessionId || !Number.isSafeInteger(item.taskId) || item.taskId < 1
      || typeof item.deliveryId !== "string" || !uuid.test(item.deliveryId) || ids.has(item.deliveryId)
      || item.delivered !== undefined && typeof item.delivered !== "boolean"
      || item.wakeId !== undefined && (!wakeStatuses.has(item.status) || typeof item.wakeId !== "string" ||
        !uuid.test(item.wakeId) || item.wakeId === item.deliveryId || ids.has(item.wakeId))
      || !["queued", "running", "waiting", "blocked", "review"].includes(item.status) || !matchesTaskSignal(item)) {
      throw Error("Invalid YTasks work entry");
    }
    work.set(item.consoleId, item);
    ids.add(item.deliveryId);
    if (item.wakeId) ids.add(item.wakeId);
  }
  return { at, work };
}

// A named resume must resolve to a single current native UUID. Never fall
// back to a display name, the most recent session or a new chat.
export function workSession(row: ConsoleRecord, sessionId: string, home = ycodexHome()) {
  if (row.sourceKey !== sessionId
    || (row.sourceValues?.session_id || row.pinnedVariables?.session_id || row.sourceKey) !== sessionId) return;
  const claude = claudeResume(row.command);
  if (claude) {
    if (uuid.test(sessionId) && claude === sessionId && claudeResume(row.args.at(-1) ?? "") === sessionId) return sessionId;
    return;
  }
  const target = resumeTarget(row);
  if (!target || target[2] !== sessionId) return;
  const actual = resumeTarget({ ...row, command: row.args.at(-1) ?? "" });
  if (!actual || actual[1] !== target[1] || actual[2] !== sessionId) return;
  if (uuid.test(sessionId)) return sessionId;
  if (target[1].toLowerCase() !== "ycodex" || /YCODEX_HOME\s*=/i.test(row.command)) return;
  try {
    const names = new Map<string, string>();
    for (const line of fs.readFileSync(path.join(home, "session_index.jsonl"), "utf8").split("\n")) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line);
      if (uuid.test(entry.id)) names.set(entry.id, entry.thread_name);
    }
    const exact = [...names].filter(([, name]) => name === sessionId);
    if (exact.length === 1) return exact[0][0];
  } catch { /* Missing or partially written index: leave the task queued. */ }
}

export class YTasksWork {
  private readonly file: string;
  private readonly leases: Map<string, Lease>;
  private readonly consumed: Set<string>;
  private readonly verifying = new Map<string, () => void>();
  private readonly verified = new Set<string>();
  private readonly observations = new Map<string, Observation>();
  private readonly detach: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private polling = false;
  private failed = false;
  private lastSnapshot = 0;

  constructor(private manager: ConsoleManager, private control: ExternalControl, private config: YTasksProxyConfig,
    private now = Date.now, private claude = new ClaudeSessions(), private receiptDelay = 2500) {
    this.file = path.join(manager.getSettings().dataDir, "ytasks-work.json");
    const state = readAgentJson<Journal>(this.file, { leases: [], consumed: [] });
    this.leases = new Map(state.leases.map(lease => [lease.consoleId, lease]));
    this.consumed = new Set(state.consumed);
    this.detach = manager.onIntervention(id => this.release(id));
  }

  private save() {
    writeAgentJson(this.file, { leases: [...this.leases.values()], consumed: [...this.consumed] });
  }

  private release(id: string) {
    const lease = this.leases.get(id);
    if (!lease) return;
    this.leases.delete(id);
    const binding = this.control.get(id).binding;
    if (binding?.serviceId === service && binding.runId === lease.runId) this.control.release(id, lease.runId, binding.id);
    this.save();
  }

  private eligible(row: ConsoleRecord, sessionId: string, nativeId: string) {
    if (this.stopped || !this.manager.runtimeAvailable() || row.runtimeConnected === false
      || !temporaryTaskAgent(row) && (row.project !== this.manager.getSettings().codexContexts.projectName || !row.persistent)
      || row.runtimeAgent || row.readonly || row.orphaned || row.pendingRestart || row.nativeCli?.visible
      || workSession(row, sessionId) !== nativeId) return false;
    const view = this.control.get(row.id);
    if (view.disconnected || view.binding && view.binding.serviceId !== service) return false;
    const rows = this.manager.list();
    return rows.includes(row) && !rows.some(other => other.id !== row.id && liveConsole(other) &&
      (other.command.toLowerCase().includes(nativeId.toLowerCase()) ||
       other.sourceKey && workSession(other, other.sourceKey) === nativeId));
  }

  private async wake(item: Work, row: ConsoleRecord) {
    const key = signalId(item);
    if (liveConsole(row) || !key || this.consumed.has(key) || !deliveryText(item, row)) return;
    const nativeId = workSession(row, item.sessionId);
    if (!nativeId || !this.eligible(row, item.sessionId, nativeId)) return;
    if (await this.manager.hasTaskDeliveryRun(row.id, nativeId)) return;
    if (claudeResume(row.command) && !this.claude.absent(nativeId)) return;
    if (item.signal === newsSignal && !await this.receipt(item, row)) return;
    if (!this.eligible(row, item.sessionId, nativeId) || liveConsole(row) || this.now() - this.lastSnapshot > 10_000) return;
    const started = this.manager.startForTask(row.id);
    if (!started.runId || !liveConsole(started)) { this.consumed.add(key); this.save(); return; }
    const lease: Lease = { consoleId: row.id, sessionId: item.sessionId, nativeId, runId: started.runId,
      deliveryId: item.deliveryId, lastInputAt: started.lastInputAt };
    this.leases.set(row.id, lease);
    this.save();
    this.banner(lease);
  }

  private banner(lease: Lease) {
    const text = lease.closeAt
      ? "Временный запуск. Закрытие после " + new Date(lease.closeAt).toLocaleTimeString("ru-RU") + ". Ручной ввод отменит закрытие."
      : "Временный запуск для задания. Ручной ввод отменит автоматическое управление.";
    const current = this.control.get(lease.consoleId).binding;
    this.control.acquire(lease.consoleId, lease.runId, service, current?.panel?.text === text ? undefined : { text, actions: [] });
  }

  private async readWork() {
    const response = await ytasksRequest(this.config, "/internal/yconsole/work");
    if (!response.ok) throw Error("YTasks work HTTP " + response.status);
    const latest = snapshot(await response.json(), this.now());
    // An agent can call news before we ever wake or type into its console.
    for (const item of latest.work.values()) {
      if (item.delivered) this.confirmDelivery(item);
    }
    return latest;
  }

  private confirmDelivery(item: Work) {
    const key = signalId(item);
    if (!key || this.stopped) return;
    this.verified.add(key);
    if (!this.consumed.has(key)) {
      this.consumed.add(key);
      this.save();
    }
  }

  private async observe(item: Work, row: ConsoleRecord, code: Observation) {
    const key = signalId(item);
    if (!key || this.stopped || this.observations.get(key) === code) return;
    const { taskId, deliveryId, wakeId } = item;
    const channel = receiptChannel(item, row);
    try {
      const response = await ytasksRequest(this.config, "/internal/yconsole/receipt",
        { taskId, deliveryId, wakeId, channel, operation: "observe", code });
      if (response.ok && (await response.json()).ok === true) this.observations.set(key, code);
    } catch { /* An observation is not a receipt or permission to write. */ }
  }

  private async idleSession(row: ConsoleRecord, nativeId: string, item?: Work, onFolder?: () => Promise<void>) {
    const terminal = await this.manager.terminalScreen(row.id, false);
    if (claudeResume(row.command)) {
      const state = await claudeOccupancy(terminal);
      const idle = row.pid && state === "free" ? await this.claude.idle(nativeId, row.pid, row.cwd) : undefined;
      if (item) await this.observe(item, row, idle ? "ready" : state === "busy" || state === "draft" ? state : "unknown");
      return idle;
    }
    const screen = await codexComposer(terminal);
    if (screen.folderAccess) { await onFolder?.(); return; }
    const state = screen.sessionId === nativeId ? composerOccupancy(screen) : "unknown";
    if (item) await this.observe(item, row, state === "free" ? "ready" : state);
    if (state === "free") return true;
  }

  private async receipt(item: Work, row: ConsoleRecord, code?: string) {
    if (this.stopped || this.verified.has(signalId(item)!)) return false;
    const { taskId, deliveryId, wakeId } = item;
    const channel = receiptChannel(item, row);
    const response = await ytasksRequest(this.config, "/internal/yconsole/receipt",
      { taskId, deliveryId, wakeId, channel, operation: code ? "fail" : "check", code });
    if (!response.ok) throw Error("YTasks receipt HTTP " + response.status);
    const result = await response.json();
    if (result?.ok !== true || typeof result.current !== "boolean" || typeof result.confirmed !== "boolean" ||
        (result.confirmed ? result.receipt?.channel !== channel : result.receipt !== null)) throw Error("Invalid YTasks receipt");
    if (result.confirmed) this.confirmDelivery(item);
    if (code && result.current && !result.confirmed) console.warn("[ytasks] delivery failure", taskId, wakeId ?? deliveryId, row.id, code);
    return result.current && !result.confirmed && !this.stopped;
  }

  private async diagnose(item: Work, row: ConsoleRecord, signal: string, fallback: string) {
    let code = fallback;
    try {
      const screen = await this.manager.terminalScreen(row.id, false);
      const input = await (claudeResume(row.command) ? claudeComposer : codexComposer)(screen);
      if (input.folderAccess) code = "folder_access";
      else if (!input.ready) code = "composer_unavailable";
      else if (!input.empty) code = input.draft === signal ? "signal_in_composer" : "foreign_draft";
    } catch { code = "screen_unavailable"; }
    await this.receipt(item, row, code);
  }

  // Keep the intervention listener, not the keyboard lock, between checks.
  // A restart loses permission to retry Enter; the durable journal still forbids another paste.
  private watch(item: Work, row: ConsoleRecord, signal: string, retry: () => Promise<void>, detach: () => void) {
    const key = signalId(item)!;
    let timer: ReturnType<typeof setTimeout>;
    const finish = () => { clearTimeout(timer); this.verifying.delete(key); detach(); };
    const check = async (first: boolean) => {
      try {
        if (await this.receipt(item, row)) {
          if (!first) await this.diagnose(item, row, signal, "read_timeout");
          else {
            await retry();
            if (!this.stopped) { schedule(false); return; }
          }
        }
      } catch { console.warn("[ytasks] receipt unavailable", item.taskId, key); }
      finish();
    };
    const schedule = (first: boolean) => {
      timer = setTimeout(() => void check(first), this.receiptDelay);
      timer.unref();
    };
    this.verifying.set(key, finish);
    schedule(true);
  }

  // Delivery belongs to an offer, not to the lifetime of the console. An
  // existing user run never gets a lease, a control binding or a close timer.
  private async deliver(item: Work, row: ConsoleRecord, lease?: Lease) {
    const { id, runId, lastInputAt, pid, command } = row;
    const signal = deliveryText(item, row);
    const key = signalId(item);
    if (!signal || !key || !runId || this.verifying.has(key) || this.verified.has(key)) return;
    const nativeId = lease?.nativeId ?? workSession(row, item.sessionId);
    if (!nativeId) return;
    if (this.consumed.has(key)) {
      if (!item.deliveryFailure && await this.receipt(item, row)) await this.diagnose(item, row, signal, "consumed_without_read");
      return;
    }
    if (!pid || row.status === "starting") await this.observe(item, row, "starting");
    if (!pid && row.status === "starting" && !claudeResume(command)) {
      const input = await codexComposer(await this.manager.terminalScreen(id, false));
      if (input.folderAccess || input.ready && input.sessionId === nativeId && input.status === "ready") {
        await this.manager.refreshStartingRun(row);
        if (!row.pid && row.runId === runId && !item.deliveryFailure)
          await this.receipt(item, row, input.folderAccess ? "folder_access" : "starting_without_pid");
      }
      return;
    }
    if (!pid) return;
    let interrupted = false;
    let attempted = false;
    let observedAt = this.lastSnapshot;
    const current = () => !interrupted && row.runId === runId && row.pid === pid && row.command === command && (row.status === "running" || row.status === "ready")
      && (attempted || row.lastInputAt === lastInputAt) && this.leases.get(id) === lease
      && this.eligible(row, item.sessionId, nativeId) && (lease || !this.control.get(id).binding);
    if (!current()) return;
    const detach = this.manager.onIntervention(target => { if (target === id) interrupted = true; });
    const stillAssigned = async (requireTrust = false) => {
      const latest = await this.readWork();
      const next = latest.work.get(id);
      if (latest.at < observedAt || this.verified.has(key) || next?.status !== item.status || next.wakeId !== item.wakeId || next.taskId !== item.taskId ||
          next.sessionId !== item.sessionId || next.deliveryId !== item.deliveryId || deliveryText(next, row) !== signal ||
          requireTrust && next.autoTrustFolder !== true) return false;
      observedAt = latest.at;
      return true;
    };
    try {
      const idle = await this.idleSession(row, nativeId, item, async () => {
        if (item.autoTrustFolder === true && resumeTarget(row)?.[1].toLowerCase() === "ycodex" && current()) {
          const confirmed = await this.manager.confirmFolder(row, {
            cwd: row.cwd, guid: item.sessionId, command,
            unchanged: () => !!current() && this.now() - observedAt <= 10_000
          }, () => stillAssigned(true));
          if (confirmed) {
            if (lease && this.leases.get(id) === lease) { lease.lastInputAt = row.lastInputAt; this.save(); }
            return; // Wait for a new snapshot and an empty Ready composer before delivery.
          }
        }
        if (!item.deliveryFailure && current()) await this.receipt(item, row, "folder_access");
      });
      if (!idle || !current()) return;
      if ((signal === newsSignal || signal === cliNewsSignal) && !await this.receipt(item, row)) return;
      if (!await stillAssigned() || !current()) return;
      // writeText holds the existing per-console input lock and reads the
      // actual composer again. A refusal before the first write is retryable.
      let acknowledged = false;
      const result = await this.manager.writeText(id, signal, false, {
        delivery: { enterOnly: false, acknowledged: () => { acknowledged = true; } },
        sessionId: nativeId,
        claudeIdle: idle === true ? undefined : idle,
        check: () => {
          if (!current() || this.now() - observedAt > 10_000) throw Error("YTasks delivery no longer current");
        },
        beforeFirstWrite: () => {
          if (this.consumed.has(key)) throw Error("YTasks delivery already attempted");
          this.consumed.add(key);
          if (lease) lease.writing = true;
          this.save();
          attempted = true;
        },
        beforeConfirmation: async () => {
          if (!await stillAssigned()) throw Error("YTasks assignment changed before Enter");
        }
      });
      if (!attempted) return;
      if (!acknowledged) {
        console.warn("[ytasks] no acknowledged Enter", id, item.taskId, result.submitKeySent);
        if (lease) this.release(id);
        await this.diagnose(item, row, signal, result.submitKeySent ? "enter_unconfirmed" : "paste_unconfirmed");
        return;
      }
      if (lease && this.leases.get(id) === lease) {
        lease.writing = false;
        lease.lastInputAt = row.lastInputAt;
        this.save();
      }
      // Enter reached the terminal. Only the agent's own read confirms receipt.
      void this.observe(item, row, "sent");
      const inputAt = row.lastInputAt;
      this.watch(item, row, signal, async () => {
        const valid = () => current() && row.lastInputAt === inputAt && (idle === true || idle());
        if (!valid()) return;
        let sent = false;
        await this.manager.writeText(id, signal, false, {
          sessionId: nativeId, claudeIdle: idle === true ? undefined : idle,
          delivery: { enterOnly: true, acknowledged: () => { sent = true; } },
          check: () => { if (!valid()) throw Error("YTasks retry interrupted"); },
          beforeConfirmation: async () => {
            if (!await stillAssigned() || !await this.receipt(item, row) || this.now() - observedAt > 10_000)
              throw Error("YTasks retry no longer current");
          }
        });
        if (sent) {
          console.info("[ytasks] retried Enter once", item.taskId, key);
          if (lease && this.leases.get(id) === lease) { lease.lastInputAt = row.lastInputAt; this.save(); }
        }
      }, detach);
    } finally { if (!this.verifying.has(key)) detach(); }
  }

  private async reconcile(lease: Lease, item?: Work) {
    if (this.stopped) return;
    const id = lease.consoleId;
    const row = this.manager.list().find(record => record.id === id);
    const owns = () => row && this.leases.get(id) === lease && row.runId === lease.runId && liveConsole(row)
      && this.eligible(row, lease.sessionId, lease.nativeId);
    if (!row || !owns() || lease.writing || lease.lastInputAt !== row.lastInputAt || item && item.sessionId !== lease.sessionId) {
      this.release(id);
      return;
    }
    if (item && (lease.closeAt || item.deliveryId !== lease.deliveryId)) {
      lease.closeAt = undefined;
      lease.deliveryId = item.deliveryId;
      this.save();
    } else if (!item && !lease.closeAt) {
      lease.closeAt = this.now() + hour;
      this.save();
    }
    this.banner(lease);
    if (item) return this.deliver(item, row, lease);
    if (row.status === "starting" || this.now() < lease.closeAt!) return;
    const lastOutputAt = row.lastOutputAt;
    const idle = await this.idleSession(row, lease.nativeId);
    if (!idle || !owns() || this.now() - this.lastSnapshot > 10_000) return;
    // Recheck the assignment and local intervention after reading the screen.
    let latest;
    try {
      latest = await this.readWork();
      // A technical head is deliberately absent from the ordinary queue.
      if (await this.technical?.pending(id)) {
        lease.closeAt = undefined;
        this.save();
        return;
      }
    }
    catch {
      lease.closeAt = undefined;
      this.save();
      return;
    }
    if (this.stopped || latest.at < this.lastSnapshot || this.now() - latest.at > 10_000 ||
        !owns() || lease.lastInputAt !== row.lastInputAt) return;
    if (latest.work.has(id)) {
      lease.closeAt = undefined;
      this.save();
      return;
    }
    if (row.lastOutputAt !== lastOutputAt || idle !== true && !idle()) return;
    this.release(id);
    this.manager.stop(id);
  }

  async poll() {
    if (this.stopped || this.polling) return;
    this.polling = true;
    try {
      const { at, work } = await this.readWork();
      if (this.stopped || at <= this.lastSnapshot) return;
      if (!this.manager.runtimeAvailable()) throw Error("Terminal host offline");
      this.lastSnapshot = at;
      this.failed = false;
      const active = new Set([...work.values()].map(signalId));
      for (const key of this.observations.keys()) if (!active.has(key)) this.observations.delete(key);
      const rows = this.manager.list();
      await Promise.all([...work.values()].map(async item => {
        const row = rows.find(record => record.id === item.consoleId);
        if (!row || this.leases.has(row.id)) return;
        if (!liveConsole(row)) return this.wake(item, row);
        try { await this.deliver(item, row); }
        catch { console.warn("[ytasks] live delivery check failed", row.id); }
      }));
      await Promise.all([...this.leases.values()].map(async lease => {
        try { await this.reconcile(lease, work.get(lease.consoleId)); }
        catch { console.warn("[ytasks] check failed, not closing", lease.consoleId); }
      }));
      await this.technical?.poll(this.leases, (old, next) => {
        const lease = this.leases.get(old.id);
        if (lease && lease.runId === old.runId && next.runId) {
          lease.runId = next.runId;
          lease.lastInputAt = next.lastInputAt;
          lease.closeAt = undefined;
          this.save();
          this.banner(lease);
        }
      });
    } catch (error) {
      if (!this.failed) console.warn("[ytasks] polling suspended", (error as Error).message);
      this.failed = true;
      // No work can be inferred from an outage. Require a fresh idle window.
      if ([...this.leases.values()].some(lease => lease.closeAt)) {
        for (const lease of this.leases.values()) lease.closeAt = undefined;
        this.save();
      }
    } finally { this.polling = false; }
  }

  private technical?: YTasksTechnical;

  start(technical?: YTasksTechnical) {
    this.technical = technical;
    this.timer = setInterval(() => void this.poll().catch(() => console.error("[ytasks] journal unavailable")), 5000);
    this.timer.unref();
  }
  dispose() {
    this.stopped = true;
    this.technical?.dispose();
    clearInterval(this.timer);
    for (const finish of this.verifying.values()) finish();
    this.detach();
  }
}
