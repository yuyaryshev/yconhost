import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Express, Request, Response } from "express";
import type { TaskDeliveryState } from "../shared/ytasks.js";
import { readAgentJson, runtimeId, writeAgentJson } from "./agentFiles.js";
import type { ConsoleManager } from "./consoleManager.js";
import type { ConsoleRecord } from "./types.js";
import { codexComposer, composerOccupancy } from "./consoleInput.js";
import { claudeOccupancy } from "./claudeOccupancy.js";

type Condition = "ifSleeping" | "ifFree" | "ifSameTurn";
type DeliveryRequest = { operationId: string; expectedSession: string; expectedGeneration: string; condition: Condition; text?: string; turnId?: string; correlation?: string };
type Receipt = { operationId: string; consoleId: string; status: "waking" | "accepted" | "refused" | "unconfirmed"; reason?: string; generation?: string; turnId?: string };
type Target = { consoleId: string; sessionId: string; generation: string };
type LiveState = Pick<TaskDeliveryState, "occupancy" | "canAccept" | "turnId" | "correlation" | "reason">;

// An authority must admit on the same input path as manual typing and turn transitions.
// Terminal snapshots and PTY input do not implement this contract.
export interface TaskDeliveryAuthority {
  observe(target: Target): Promise<LiveState>;
  admit(target: Target, action: DeliveryRequest): Promise<Pick<Receipt, "status" | "reason" | "turnId">>;
}
export type TaskDeliveryConfig = { tokenFile: string; bindingsFile: string; authority?: TaskDeliveryAuthority };
type JournalEntry = { signature: string; receipt: Receipt };
const sessionPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
export const liveConsole = (row: ConsoleRecord) => Boolean(row.pid) || ["starting", "running", "ready"].includes(row.status);
export const temporaryTaskAgent = (row: ConsoleRecord) =>
  row.project === "AGENTS_TEMP" && row.ytasksAgent === true && row.persistent === false;
const sessionOf = (row: ConsoleRecord) => {
  const value = row.sourceValues?.session_id || row.pinnedVariables?.session_id || row.sourceKey;
  return typeof value === "string" && sessionPattern.test(value) ? value : null;
};
export function resumeTarget(row: ConsoleRecord) {
  const segments = row.command.match(/(?:"[^"]*"|'[^']*'|[^"'&|\r\n])+/g) ?? [];
  const launches = segments.filter(segment => /^\s*y?codex(?:\.exe|\.cmd)?\s+/i.test(segment));
  return launches.length === 1 ? /^\s*(y?codex)(?:\.exe|\.cmd)?\s+(?:--[\w-]+\s+)*resume\s+"?([\w-]+)"?(?=\s|$)/i.exec(launches[0]) : null;
}
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function parseRequest(body: any): DeliveryRequest {
  if (!body || Array.isArray(body) || typeof body !== "object") throw new Error("Delivery request must be an object");
  const operationId = runtimeId(body.operationId, "operationId");
  const expectedSession = body.expectedSession;
  if (typeof expectedSession !== "string" || !sessionPattern.test(expectedSession)) throw new Error("Invalid expectedSession");
  const expectedGeneration = runtimeId(body.expectedGeneration, "expectedGeneration");
  const condition = body.condition as Condition;
  if (!["ifSleeping", "ifFree", "ifSameTurn"].includes(condition)) throw new Error("Invalid condition");
  const allowed = ["operationId", "expectedSession", "expectedGeneration", "condition", ...(condition !== "ifSleeping" ? ["text", "correlation"] : []), ...(condition === "ifSameTurn" ? ["turnId"] : [])];
  if (Object.keys(body).some(key => !allowed.includes(key))) throw new Error("Unexpected delivery argument");
  const base = { operationId, expectedSession, expectedGeneration, condition };
  if (condition === "ifSleeping") return base;
  if (typeof body.text !== "string" || !body.text.trim() || Buffer.byteLength(body.text) > 4096 || /[\x00-\x09\x0b-\x1f\x7f]/.test(body.text) || /^[!/]/.test(body.text.trimStart())) throw new Error("Expected a short plain-text signal without terminal controls or commands");
  return condition === "ifFree" ? { ...base, text: body.text, ...(body.correlation === undefined ? {} : { correlation: runtimeId(body.correlation, "correlation") }) } : { ...base, text: body.text, turnId: runtimeId(body.turnId, "turnId"), correlation: runtimeId(body.correlation, "correlation") };
}

class TaskDelivery {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private manager: ConsoleManager, private config?: TaskDeliveryConfig) {}

  private bound(id: string, sessionId: string): boolean {
    if (!this.config) return false;
    const value: unknown = JSON.parse(fs.readFileSync(this.config.bindingsFile, "utf8"));
    if (!Array.isArray(value)) throw new Error("Invalid task delivery bindings");
    const exact = value.filter(row => row?.consoleId === id || typeof row?.sessionId === "string" && row.sessionId.toLowerCase() === sessionId.toLowerCase());
    return exact.length === 1 && exact[0].consoleId === id && exact[0].sessionId === sessionId;
  }

  private current(id: string) {
    const row = this.manager.list().find(item => item.id === id);
    if (!row) return undefined;
    const sessionId = sessionOf(row);
    const generation = sessionId && (liveConsole(row) && row.runId || digest([id, sessionId, row.runId, row.command, row.cwd, row.shell, row.args]));
    const state: TaskDeliveryState = { consoleId: id, occupancy: "unknown", sessionId, generation, observedAt: new Date().toISOString(), canAccept: false, canWake: false };
    if (!sessionId || !generation || row.readonly || row.runtimeAgent || row.pendingRestart || row.orphaned ||
        row.project !== this.manager.getSettings().codexContexts.projectName && !temporaryTaskAgent(row)) return { row, state: { ...state, reason: "unverified_session" } };
    if (resumeTarget(row)?.[2] !== sessionId) return { row, state: { ...state, reason: "unverified_launch" } };
    const target = { consoleId: id, sessionId, generation };
    if (!this.manager.runtimeAvailable() || this.manager.list().some(other => other.id !== id && liveConsole(other) && (sessionOf(other)?.toLowerCase() === sessionId.toLowerCase() || other.command.toLowerCase().includes(sessionId.toLowerCase())))) return { row, state: { ...state, reason: "conflicting_or_unavailable_host" } };
    if (!this.bound(id, sessionId)) return { row, state: { ...state, reason: "not_bound" } };
    if (!liveConsole(row)) return { row, target, state: { ...state, occupancy: "sleeping" as const, canWake: true } };
    return { row, target, state: { ...state, reason: "no_authoritative_live_transport" } };
  }

  async state(id: string): Promise<TaskDeliveryState | undefined> {
    const view = this.current(id);
    if (!view?.target || !liveConsole(view.row) || !view.row.runId || !view.row.runtimeConnected || !this.config?.authority) return view?.state;
    try {
      const observed = await this.config.authority.observe(view.target);
      const current = this.current(id);
      if (current?.target?.generation !== view.target.generation || current.target.sessionId !== view.target.sessionId) return current?.state;
      return { ...view.state, reason: undefined, ...observed, observedAt: new Date().toISOString() };
    }
    catch { return { ...view.state, reason: "observation_unavailable" }; }
  }

  private file(id: string): string { return path.join(this.manager.getSettings().dataDir, "task-delivery", `${runtimeId(id, "operationId")}.json`); }
  receipt(id: string): Receipt | undefined { return readAgentJson<JournalEntry | undefined>(this.file(id), undefined)?.receipt; }

  submit(consoleId: string, body: unknown): Promise<Receipt> {
    const request = parseRequest(body);
    const next = this.queue.catch(() => undefined).then(() => this.submitOnce(consoleId, request));
    this.queue = next;
    return next;
  }

  private async submitOnce(consoleId: string, request: DeliveryRequest): Promise<Receipt> {
    const filename = this.file(request.operationId);
    const signature = digest([consoleId, request]);
    const previous = readAgentJson<JournalEntry | undefined>(filename, undefined);
    if (previous) {
      if (previous.signature !== signature) throw new Error("Delivery operation ID conflict");
      return previous.receipt;
    }
    const result = (status: Receipt["status"], reason?: string, extra?: Partial<Receipt>): Receipt => {
      const receipt = { operationId: request.operationId, consoleId, status, reason, ...extra };
      writeAgentJson(filename, { signature, receipt });
      return receipt;
    };
    const matches = (view: ReturnType<TaskDelivery["current"]>) => view?.target?.sessionId === request.expectedSession && view.target.generation === request.expectedGeneration;
    let view = this.current(consoleId);
    if (!matches(view) || !view?.target) return result("refused", view?.state.reason ?? "stale_or_missing_binding");
    if (request.condition === "ifSleeping") {
      if (!view.state.canWake) return result("refused", "not_sleeping");
      if (await this.manager.hasTaskDeliveryRun(consoleId, request.expectedSession)) return result("refused", "host_reports_live_run");
      view = this.current(consoleId);
      if (!matches(view) || !view?.state.canWake) return result("refused", "stale_or_not_sleeping");
      result("unconfirmed", "wake_not_reconciled");
      try {
        const row = this.manager.start(consoleId);
        return row.status === "exited" ? result("unconfirmed", "wake_not_reconciled") : result("waking", undefined, { generation: row.runId });
      } catch { return result("unconfirmed", "wake_not_reconciled"); }
    }
    if (!liveConsole(view.row) || !view.row.runtimeConnected || !view.row.runId || !this.config?.authority) return result("refused", "no_authoritative_live_transport");
    const observed = await this.state(consoleId);
    if (observed?.sessionId !== request.expectedSession || observed.generation !== request.expectedGeneration) return result("refused", "stale_or_missing_binding");
    if (request.condition === "ifFree" && (observed.occupancy !== "free" || !observed.canAccept)) return result("refused", "not_free");
    if (request.condition === "ifSameTurn" && (observed.occupancy !== "busy" || observed.turnId !== request.turnId || observed.correlation !== request.correlation)) return result("refused", "wrong_turn");
    result("unconfirmed", "input_not_reconciled");
    try {
      const reply = await this.config.authority.admit(view.target, request);
      if (!["accepted", "refused", "unconfirmed"].includes(reply.status)) return result("unconfirmed", "invalid_authority_receipt");
      return result(reply.status, reply.reason, { generation: view.target.generation, turnId: reply.turnId });
    } catch { return result("unconfirmed", "input_not_reconciled"); }
  }
}

export function installTaskDelivery(app: Express, manager: ConsoleManager, config = configuredDelivery()): void {
  const delivery = new TaskDelivery(manager, config);
  const authorize = (req: Request, res: Response): boolean => {
    if (!config) { res.status(503).json({ error: "Task delivery is not configured" }); return false; }
    const token = fs.readFileSync(config.tokenFile, "utf8").trim();
    const expected = Buffer.from(`Bearer ${token}`);
    const actual = Buffer.from(req.get("authorization") ?? "");
    if (!token || expected.length !== actual.length || !timingSafeEqual(expected, actual)) { res.status(403).json({ error: "Task delivery authorization required" }); return false; }
    return true;
  };
  const route = (handler: (req: Request) => unknown, authenticated = true) => async (req: Request, res: Response) => {
    try {
      if (authenticated && !authorize(req, res)) return;
      const result = await handler(req);
      if (result === undefined) res.status(404).json({ error: "Task delivery record not found" });
      else res.json(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Task delivery unavailable";
      res.status(message === "Delivery operation ID conflict" ? 409 : 400).json({ error: (error as NodeJS.ErrnoException)?.code ? "Task delivery storage unavailable" : message });
    }
  };
  const id = (req: Request) => String(req.params.id);
  app.get("/api/task-delivery/consoles/:id", route(req => delivery.state(id(req))));
  app.post("/api/task-delivery/consoles/:id", route(req => delivery.submit(id(req), req.body)));
  app.get("/api/task-delivery/operations/:id", route(req => delivery.receipt(id(req))));
  // Passive display and wait observations never grant delivery rights or touch TTL.
  const occupancy = async (row: ConsoleRecord): Promise<TaskDeliveryState["occupancy"]> => {
    if (row.readonly || row.runtimeAgent || !manager.runtimeAvailable() || row.runtimeConnected === false) return "unknown";
    if (!liveConsole(row)) return "sleeping";
    if (config?.authority) {
      const state = await delivery.state(row.id);
      if (state && state.occupancy !== "unknown") return state.occupancy;
    }
    const claude = /(?:^|[&|])\s*"?(?:[^"&|\r\n]*[\\/])?claude(?:\.exe|\.cmd)?"?(?=\s|$|[&|])/i.test(row.command)
      || /(?:^|[\\/])claude(?:\.exe|\.cmd)?$/i.test(row.shell);
    if (!claude && !/\by?codex(?:\.exe|\.cmd)?\s/i.test(row.command)) return "unknown";
    try {
      const runId = row.runId;
      const screen = await manager.terminalScreen(row.id, false);
      const observed = claude ? await claudeOccupancy(screen) : composerOccupancy(await codexComposer(screen));
      if (manager.list().find(item => item.id === row.id) !== row || row.runId !== runId || !liveConsole(row)) return "unknown";
      return observed;
    } catch { return "unknown"; }
  };
  app.get("/api/ytasks/consoles/:id/occupancy", route(async req => {
    const row = manager.list().find(item => item.id === id(req));
    return row && { occupancy: await occupancy(row), observedAt: new Date().toISOString() };
  }, false));
  app.get("/api/ytasks/occupancy", route(async () => {
    const rows = manager.list().filter(row => !row.readonly);
    return Object.fromEntries(await Promise.all(rows.map(async row => [row.id, await occupancy(row)])));
  }, false));
}

function configuredDelivery(): TaskDeliveryConfig | undefined {
  const tokenFile = process.env.YCONHOST_TASK_DELIVERY_TOKEN_FILE;
  const bindingsFile = process.env.YCONHOST_TASK_DELIVERY_BINDINGS_FILE;
  return tokenFile && bindingsFile ? { tokenFile, bindingsFile } : undefined;
}
