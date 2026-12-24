import crypto from "node:crypto";
import path from "node:path";
import type { ControlActionRequest, ControlBinding, ControlDisconnect, ControlPanel, ControlView } from "../shared/agentRuntime.js";
import type { ConsoleManager } from "./consoleManager.js";
import { readAgentJson, runtimeId, writeAgentJson } from "./agentFiles.js";

const controlTtl = 60_000;
const actionTtl = 180_000;
export class ExternalControl {
  private bindings = new Map<string, ControlBinding>();
  private actions: ControlActionRequest[];
  private readonly disconnected: Map<string, ControlDisconnect>;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly file: string;
  private readonly disconnectedFile: string;
  readonly startedAt = new Date().toISOString();

  constructor(private readonly manager: ConsoleManager, private readonly now = Date.now, private readonly agentOpen: (id: string) => boolean = () => false) {
    this.file = path.join(manager.getSettings().dataDir, "control-actions.json");
    this.disconnectedFile = path.join(manager.getSettings().dataDir, "control-disconnected.json");
    this.disconnected = new Map(readAgentJson<ControlDisconnect[]>(this.disconnectedFile, []).map(entry => [entry.consoleId, entry]));
    const stored = readAgentJson<ControlActionRequest[]>(this.file, []);
    this.actions = stored.filter(action => Date.parse(action.expiresAt) > this.now());
    if (stored.length !== this.actions.length) this.save();
    if (this.actions.length) this.schedule();
  }

  private target(consoleId: string, runId?: string) {
    const record = this.manager.list().find(item => item.id === consoleId);
    if (!record) throw new Error("Console not found");
    if (record.readonly) throw new Error("Readonly console");
    if (runId !== undefined && record.runId !== runId) throw new Error("STALE_RUN");
    return record;
  }

  private current(consoleId: string, controlId?: string): ControlBinding {
    const binding = this.bindings.get(consoleId);
    if (!binding || controlId !== undefined && binding.id !== controlId) throw new Error("Control binding not found");
    if (Date.parse(binding.expiresAt) <= this.now()) { this.bindings.delete(consoleId); throw new Error("Control binding expired; acquire it again"); }
    const record = this.target(consoleId, binding.runId);
    if (!["starting", "running", "ready"].includes(record.status) && !(record.runtimeAgent && this.agentOpen(consoleId))) { this.bindings.delete(consoleId); throw new Error("Console is closed"); }
    return binding;
  }

  get(consoleId: string): ControlView {
    this.prune();
    let binding: ControlBinding | undefined;
    try { binding = structuredClone(this.current(consoleId)); } catch { this.bindings.delete(consoleId); }
    return { binding, disconnected: this.disconnected.get(consoleId), requests: this.actions.filter(action => action.consoleId === consoleId), startedAt: this.startedAt };
  }

  assertConnected(consoleId: string): void {
    if (this.disconnected.has(consoleId)) throw new Error("CONTROL_DISCONNECTED");
  }

  acquire(consoleId: string, runId: string, serviceId: string, panel?: ControlPanel): ControlBinding {
    runtimeId(runId, "runId"); runtimeId(serviceId, "serviceId");
    const record = this.target(consoleId, runId);
    if (!record.runId || !["starting", "running", "ready"].includes(record.status) && !(record.runtimeAgent && this.agentOpen(consoleId))) throw new Error("Console is not running");
    this.assertConnected(consoleId);
    this.get(consoleId);
    const old = this.bindings.get(consoleId);
    if (old && old.serviceId !== serviceId) throw new Error("CONTROL_CONFLICT");
    const binding = old ?? { id: crypto.randomUUID(), consoleId, runId, serviceId, revision: 0, expiresAt: this.deadline() };
    if (panel !== undefined) this.setPanel(binding, panel);
    if (old) binding.expiresAt = this.deadline();
    this.bindings.set(consoleId, binding);
    return structuredClone(binding);
  }

  update(consoleId: string, runId: string, controlId: string, panel?: ControlPanel): ControlBinding {
    runtimeId(runId, "runId"); runtimeId(controlId, "controlId");
    this.target(consoleId, runId);
    const binding = this.current(consoleId, controlId);
    if (panel !== undefined) this.setPanel(binding, panel);
    binding.expiresAt = this.deadline();
    return structuredClone(binding);
  }

  release(consoleId: string, runId: string, controlId: string): void {
    runtimeId(runId, "runId"); runtimeId(controlId, "controlId");
    this.target(consoleId, runId); this.current(consoleId, controlId); this.bindings.delete(consoleId);
  }

  disconnect(consoleId: string, runId: string, controlId: string): ControlView {
    runtimeId(runId, "runId"); runtimeId(controlId, "controlId");
    this.target(consoleId, runId);
    const prior = this.disconnected.get(consoleId);
    if (prior?.controlId === controlId) return this.get(consoleId);
    const binding = this.current(consoleId, controlId);
    const entry = { consoleId, serviceId: binding.serviceId, controlId };
    writeAgentJson(this.disconnectedFile, [...this.disconnected.values(), entry]);
    this.disconnected.set(consoleId, entry);
    this.bindings.delete(consoleId);
    return this.get(consoleId);
  }

  allowReconnect(consoleId: string, controlId: string): ControlView {
    runtimeId(controlId, "controlId"); this.target(consoleId);
    if (this.disconnected.get(consoleId)?.controlId !== controlId) throw new Error("Control disconnect not found");
    writeAgentJson(this.disconnectedFile, [...this.disconnected.values()].filter(entry => entry.consoleId !== consoleId));
    this.disconnected.delete(consoleId);
    return this.get(consoleId);
  }

  private deadline(): string { return new Date(this.now() + controlTtl).toISOString(); }

  private setPanel(binding: ControlBinding, panel: ControlPanel): void {
    if (!panel || typeof panel.text !== "string" || panel.text.length > 8192 || !Array.isArray(panel.actions) || panel.actions.length > 20) throw new Error("Invalid panel");
    const seen = new Set<string>();
    for (const action of panel.actions) {
      runtimeId(action.id, "action id");
      if (seen.has(action.id) || typeof action.label !== "string" || !action.label.trim() || action.label.length > 160) throw new Error("Invalid or duplicate action");
      seen.add(action.id);
      if (action.dialog && (typeof action.dialog.title !== "string" || action.dialog.title.length > 300 || action.dialog.text !== undefined && (typeof action.dialog.text !== "string" || action.dialog.text.length > 8192) || action.dialog.required !== undefined && typeof action.dialog.required !== "boolean")) throw new Error("Invalid dialog");
    }
    binding.panel = structuredClone(panel); binding.revision++;
  }

  submit(consoleId: string, body: { runId: string; controlId: string; revision: number; actionId: string; text?: string; requestId: string; clickedAt?: string }): ControlActionRequest {
    this.prune(); runtimeId(body.requestId, "requestId");
    runtimeId(body.runId, "runId"); runtimeId(body.controlId, "controlId");
    const before = this.actions.find(action => action.requestId === body.requestId && action.consoleId === consoleId);
    if (before) {
      if (before.runId !== body.runId || before.controlId !== body.controlId || before.actionId !== body.actionId || before.text !== body.text) throw new Error("Request id conflict");
      return structuredClone(before);
    }
    const clickedAt = body.clickedAt === undefined ? this.now() : Date.parse(body.clickedAt);
    if (!Number.isFinite(clickedAt) || clickedAt > this.now() + 1000 || clickedAt + actionTtl <= this.now()) throw new Error("Action click expired or invalid");
    this.target(consoleId, body.runId);
    const binding = this.current(consoleId, body.controlId);
    if (!binding.panel || binding.revision !== body.revision) throw new Error("Panel changed or expired");
    const action = binding.panel.actions.find(item => item.id === body.actionId);
    if (!action) throw new Error("Action not found");
    if (action.dialog ? typeof body.text !== "string" || body.text.length > 8192 || action.dialog.required && !body.text.trim() : body.text !== undefined) throw new Error("Invalid action text");
    const createdAt = Math.min(clickedAt, this.now());
    const request: ControlActionRequest = { id: crypto.randomUUID(), requestId: body.requestId, consoleId, runId: body.runId, controlId: binding.id, serviceId: binding.serviceId, actionId: action.id, ...(action.dialog ? { text: body.text } : {}), createdAt: new Date(createdAt).toISOString(), expiresAt: new Date(createdAt + actionTtl).toISOString(), status: "pending" };
    this.actions.push(request);
    try { this.save(); } catch (error) { this.actions.pop(); throw error; }
    this.schedule();
    return structuredClone(request);
  }

  events(serviceId: string): ControlActionRequest[] {
    runtimeId(serviceId, "serviceId"); this.prune();
    return structuredClone(this.actions.filter(action => action.serviceId === serviceId && action.status === "pending"));
  }

  result(id: string, serviceId: string, status: string, message?: string): ControlActionRequest {
    this.prune();
    const action = this.actions.find(item => item.id === id && item.serviceId === serviceId);
    if (!action) throw new Error("Action expired or not found");
    if (!["accepted", "completed", "rejected"].includes(status) || message !== undefined && (typeof message !== "string" || message.length > 8192)) throw new Error("Invalid action result");
    if (["completed", "rejected"].includes(action.status) && (action.status !== status || action.message !== message)) throw new Error("Action already resolved");
    const previous = { ...action };
    action.status = status as ControlActionRequest["status"]; action.message = message;
    try { this.save(); } catch (error) { action.status = previous.status; action.message = previous.message; throw error; }
    return structuredClone(action);
  }

  private prune(): void {
    for (const binding of this.bindings.values()) if (Date.parse(binding.expiresAt) <= this.now()) this.bindings.delete(binding.consoleId);
    const live = this.actions.filter(action => Date.parse(action.expiresAt) > this.now());
    if (live.length !== this.actions.length) { this.actions = live; this.save(); }
  }
  private save(): void { writeAgentJson(this.file, this.actions); }
  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    if (!this.actions.length) return;
    this.timer = setTimeout(() => { this.prune(); this.schedule(); }, Math.max(1, Math.min(...this.actions.map(action => Date.parse(action.expiresAt) - this.now()))));
    this.timer.unref();
  }
  dispose(): void { if (this.timer) clearTimeout(this.timer); }
}
