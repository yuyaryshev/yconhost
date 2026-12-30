import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import xtermHeadless from "@xterm/headless";
import type { Terminal as HeadlessTerminal } from "@xterm/headless";
import JSON5 from "json5";
import { compactCardHash, extractCardsFromText, mergeCards } from "./cardExtractor.js";
import { resolveConsoleBackground } from "../shared/colors.js";
import { matchesTag, normalizeTags } from "../shared/consoleTags.js";
import { codexComposer, writeConsoleText, type ConsoleWriteResult } from "./consoleInput.js";
import { confirmLaunchFolder, type FirstLaunch } from "./freshProject.js";
import type { FolderInfo, FolderItem, FolderCapabilities } from "./folderTypes.js";
import type { LogStore } from "./logStore.js";
import type { ConsoleStore } from "./consoleStore.js";
import type { ProjectStore } from "./projectStore.js";
import type { TerminalFactory, TerminalSession } from "./terminal.js";
import type { RuntimeRun, TerminalScreen, OutputPosition } from "./runtimeProtocol.js";
import type { AppSettings, BatchWinConfig, ConsoleCreateRequest, ConsoleRecord, ConsoleRegisterRequest, ConsoleSessionState, ConsoleSnapshot, ErrorMatch, ExtractedCard, ManagedProject, MywinsEntry, ProjectSummary, RecentProject, ThemeColorPair } from "./types.js";

type OutputListener = (consoleId: string, chunk: string, position?: OutputPosition) => void;
const { Terminal } = xtermHeadless as typeof import("@xterm/headless");

function hasCodexCommand(record: ConsoleRecord) {
  return /\by?codex(?:\.exe|\.cmd)?(?:[\s"']|$)/i.test([record.command, record.shell, ...record.args].join(" "));
}

interface ManagedConsole {
  firstLaunch?: FirstLaunch;
  intervenedRunId?: string;
  activeLaunch?: string;
  taskArgs?: string[];
  record: ConsoleRecord;
  session?: TerminalSession;
  mirror?: HeadlessTerminal;
  tail: string;
  cards: ExtractedCard[];
  readHashes: Set<string>;
  cardRefreshTimer?: ReturnType<typeof setTimeout>;
}

export class ConsoleManager {
  private readonly consoles = new Map<string, ManagedConsole>();
  private readonly listeners = new Set<OutputListener>();
  private persistTimer?: ReturnType<typeof setTimeout>;
  private cleanupTimer?: ReturnType<typeof setInterval>;
  private readonly managedProjects = new Set<string>();
  private readonly projectGatherErrors = new Map<string, boolean>();
  private readonly folders = new Map<string, FolderInfo>();
  private disposed = false;
  private readonly inputOperations = new Set<string>();
  private readonly intervention = new Set<(id: string) => void>();

  onIntervention(listener: (id: string) => void) {
    this.intervention.add(listener);
    return () => this.intervention.delete(listener);
  }

  private manualInput(id: string) {
    const item = this.consoles.get(id);
    if (item) item.intervenedRunId = item.record.runId;
    for (const listener of this.intervention) listener(id);
  }

  constructor(
    private settings: AppSettings,
    private readonly logs: LogStore,
    private readonly terminalFactory: TerminalFactory,
    private readonly store?: ConsoleStore,
    private readonly projectStore?: ProjectStore
  ) {
    for (const project of this.projectStore?.listManagedProjects() ?? []) {
      this.managedProjects.add(project.name);
      if (typeof project.gatherErrors === "boolean") this.projectGatherErrors.set(project.name.toLowerCase(), project.gatherErrors);
    }
    for (const definition of this.store?.load() ?? []) {
      this.createManaged(definition, false, false);
    }
    if (!terminalFactory.ownsLogs) this.cleanupTemporaryConsoles();
    this.startTemporaryCleanup();
  }

  async initializeRuntime(): Promise<void> {
    await this.terminalFactory.initialize?.();
    await this.restoreRuntime();
    this.terminalFactory.onConnection?.(connected => {
      if (this.disposed) return;
      for (const item of this.consoles.values()) if (item.session) {
        item.record.runtimeConnected = connected;
        this.emit(item.record.id, "", { resync: true });
      }
      if (connected) void this.restoreRuntime().catch(error => console.error("[yconhost] Runtime recovery failed:", error));
    });
    this.cleanupTemporaryConsoles();
  }

  runtimeAvailable(): boolean { return this.terminalFactory.connected !== false; }

  async hasTaskDeliveryRun(consoleId: string, sessionId: string): Promise<boolean> {
    if (!this.runtimeAvailable()) return true;
    const runs = await this.terminalFactory.listRuns?.();
    return !this.runtimeAvailable() || Boolean(runs?.some(run => !run.expired && run.status !== "exited" &&
      (run.consoleId === consoleId || run.definition.command?.toLowerCase().includes(sessionId.toLowerCase()))));
  }

  async refreshStartingRun(row: ConsoleRecord) {
    const item = this.consoles.get(row.id);
    const session = item?.session;
    const runId = row.runId;
    if (!item || !session || !runId || !this.terminalFactory.listRuns) return;
    const runs = await this.terminalFactory.listRuns();
    const run = runs.find(r => r.consoleId === row.id && r.runId === runId);
    if (this.consoles.get(row.id) !== item || item.session !== session || row.runId !== runId ||
        row.status !== "starting" || row.pid || !this.runtimeAvailable() || run?.status !== "running" || !run.pid || run.expired) return;
    this.applyRuntimeState(item, run);
    this.schedulePersist();
  }

  private async restoreRuntime(): Promise<void> {
    if (!this.terminalFactory.listRuns || !this.terminalFactory.attach || this.disposed) return;
    await this.configureRuntime();
    const runs = await this.terminalFactory.listRuns();
    const seen = new Set<string>();
    for (const run of runs) {
      seen.add(run.consoleId);
      if (run.expired) {
        const expired = this.consoles.get(run.consoleId);
        if (expired?.record.persistent === false) { expired.session = undefined; this.deleteManaged(expired); }
        continue;
      }
      let item = this.consoles.get(run.consoleId);
      if (!item) item = this.requireConsole(this.createManaged({ ...run.definition, id: run.consoleId }, false).id);
      if (item.record.readonly) continue;
      if (run.status !== "exited") this.bindSession(item, this.terminalFactory.attach(run));
      this.applyRuntimeState(item, run);
      const def = run.definition;
      item.taskArgs = def.taskArgs;
      // A task-scoped model flag changes the process, not the folder definition.
      item.activeLaunch = def.taskArgs ? JSON.stringify([def.command, def.cwd, def.shell, def.args]) : run.launch;
      item.record.pendingRestart = run.status !== "exited" && item.activeLaunch !== JSON.stringify([item.record.command, item.record.cwd, item.record.shell, item.record.args]);
      item.tail = this.logs.read(item.record.id).slice(-this.settings.log.scrollbackBytes);
      this.refreshCards(item);
      this.emit(item.record.id, "", { resync: true });
    }
    for (const item of this.consoles.values()) if (item.session?.position && !seen.has(item.record.id)) {
      item.session = undefined; item.record.pid = undefined; item.record.nativeCli = undefined; item.record.status = "exited"; item.record.runtimeConnected = true;
    }
    this.persist();
  }

  private applyRuntimeState(item: ManagedConsole, run: RuntimeRun): void {
    if (run.expired && item.record.persistent === false) { item.session = undefined; this.deleteManaged(item); this.persist(); return; }
    Object.assign(item.record, { runId: run.runId, pid: run.pid, status: run.status, lastStartedAt: run.startedAt, lastInputAt: run.lastInputAt ?? item.record.lastInputAt,
      lastOutputAt: run.lastOutputAt ?? item.record.lastOutputAt, lastAccessedAt: run.lastAccessedAt ?? item.record.lastAccessedAt,
      exitCode: run.exitCode, nativeCli: run.nativeCli, runtimeConnected: this.runtimeAvailable() });
    if (run.status === "exited") item.session = undefined;
  }

  async terminalScreen(id: string, touch = true): Promise<TerminalScreen> {
    const item = this.requireConsole(id);
    if (touch) this.touchAccess(item);
    if (item.session?.snapshot) return item.session.snapshot();
    return { output: this.logs.read(id), cols: this.settings.terminal.cols, rows: this.settings.terminal.rows };
  }

  onOutput(listener: OutputListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  list(project?: string, tag?: string): ConsoleRecord[] {
    if (tag !== undefined && typeof tag !== "string") throw new Error("tag must be a string");
    const rows = [...this.consoles.values()].map((item) => item.record);
    return project || tag ? rows.filter(row => (!project || row.project === project) && matchesTag(row.tags, tag)) : rows;
  }

  setTags(id: string, tags: unknown): string[] {
    const item = this.requireConsole(id, true);
    if (tags === undefined) throw new Error("tags is required");
    item.record.tags = normalizeTags(tags);
    this.touchAccess(item);
    item.record.updatedAt = new Date().toISOString();
    this.persist();
    return item.record.tags;
  }

  listProjects(): ProjectSummary[] {
    const rows = this.list();
    const names = new Set(["Default", ...this.managedProjects, ...rows.map((row) => row.project)]);
    return [...names].map((name) => {
      const consoles = rows.filter((row) => row.project === name);
      return {
        id: this.folders.get(name.toLowerCase())?.id,
        type: this.folders.get(name.toLowerCase())?.type,
        capabilities: this.folders.get(name.toLowerCase())?.capabilities,
        error: this.folders.get(name.toLowerCase())?.error,
        name,
        gatherErrors: this.gatherErrorsDefault(name),
        inputPanelOpen: this.folders.get(name.toLowerCase())?.inputPanelOpen,
        projectPath: this.folders.get(name.toLowerCase())?.projectPath ?? consoles.find((row) => row.projectPath)?.projectPath,
        consoleCount: consoles.length,
        isLarge: consoles.length > 10,
        runningCount: consoles.filter((row) => row.status === "running").length,
        readyCount: consoles.filter((row) => row.status === "ready").length,
        unseenErrorCount: consoles.reduce((sum, row) => sum + row.unseenErrorCount, 0)
      };
    });
  }

  get(id: string): ConsoleSnapshot {
    const item = this.requireConsole(id);
    this.touchAccess(item);
    return {
      ...item.record,
      outputTail: item.tail,
      errorMatches: cardsToMatches(item.cards),
      cards: item.cards.map((card) => ({ ...card, read: item.readHashes.has(card.hash) }))
    };
  }

  getState(id: string, tailLines = 8): ConsoleSessionState {
    const item = this.requireConsole(id);
    this.touchAccess(item);
    const safeTailLines = Math.max(1, Math.min(100, Math.floor(tailLines)));
    const tail = this.logs.readTail(id, safeTailLines);
    return { ...item.record, tail, tailLines: splitTailLines(tail) };
  }

  getSettings(): AppSettings {
    return this.settings;
  }

  updateSettings(settings: AppSettings): AppSettings {
    this.settings = settings;
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.startTemporaryCleanup();
    for (const item of this.consoles.values()) {
      if (!item.record.nativeCli?.visible) item.mirror?.resize(settings.terminal.cols, settings.terminal.rows);
      item.session?.resize(settings.terminal.cols, settings.terminal.rows);
      item.tail = this.logs.read(item.record.id).slice(-settings.log.scrollbackBytes);
      this.refreshCards(item);
    }
    return this.settings;
  }

  async configureRuntime(): Promise<void> { await this.terminalFactory.configure?.(this.settings); }

  create(request: ConsoleCreateRequest): ConsoleRecord {
    return this.createManaged(request, true);
  }

  createProject(name: string): ManagedProject {
    const project = this.projectStore?.createManagedProject(name) ?? { name: name.trim(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    if (!project.name) throw new Error("Project name is required");
    this.managedProjects.add(project.name);
    return { ...project, gatherErrors: this.gatherErrorsDefault(project.name) };
  }

  private gatherErrorsDefault(project: string): boolean {
    const name = project.toLowerCase();
    return this.projectGatherErrors.get(name) ?? true;
  }

  setProjectGatherErrors(project: string, enabled: boolean): ProjectSummary {
    if (typeof enabled !== "boolean") throw new Error("enabled must be a boolean");
    const created = this.createProject(project);
    this.projectStore?.setGatherErrors(created.name, enabled);
    this.projectGatherErrors.set(created.name.toLowerCase(), enabled);
    for (const item of this.itemsForProject(created.name)) {
      if (item.record.readonly) continue;
      if (item.record.gatherErrorsOverride !== undefined) continue;
      this.applyGatherErrors(item, enabled);
    }
    this.persist();
    return this.listProjects().find((item) => item.name === created.name)!;
  }

  setGatherErrors(id: string, enabled: boolean | null): ConsoleRecord {
    if (enabled !== null && typeof enabled !== "boolean") throw new Error("enabled must be a boolean or null");
    const item = this.requireConsole(id, true);
    this.touchAccess(item);
    item.record.gatherErrorsOverride = enabled ?? undefined;
    this.applyGatherErrors(item, enabled ?? this.gatherErrorsDefault(item.record.project));
    this.persist();
    return item.record;
  }

  private applyGatherErrors(item: ManagedConsole, enabled: boolean): void {
    item.record.gatherErrors = enabled;
    item.record.updatedAt = new Date().toISOString();
    if (item.cardRefreshTimer) clearTimeout(item.cardRefreshTimer);
    item.cardRefreshTimer = undefined;
    this.refreshCards(item);
  }

  registerConsole(request: ConsoleRegisterRequest): ConsoleRecord {
    this.createProject(request.project);
    return this.createManaged(request, request.start === true && !request.noRun);
  }

  setFolderState(folder: FolderInfo): void {
    this.folders.set(folder.name.toLowerCase(), folder);
    this.managedProjects.add(folder.name);
    this.projectGatherErrors.set(folder.name.toLowerCase(), folder.gatherErrors !== false);
    for (const item of this.itemsForProject(folder.name)) {
      item.record.folderId = folder.id;
      item.record.capabilities = folder.capabilities;
      if (!item.record.readonly && item.record.gatherErrorsOverride === undefined && item.record.gatherErrors !== (folder.gatherErrors !== false)) this.applyGatherErrors(item, folder.gatherErrors !== false);
    }
  }

  validateFolderSync(folder: FolderInfo, definitions: FolderItem[], remap?: { id: string; key: string }): void {
    for (const definition of definitions) {
      if (definition.readonly && this.itemsForProject(folder.name).some((item) => item.session && (remap?.id === item.record.id && remap.key === definition.key || item.record.sourceKey === definition.key || item.record.sourceKey === undefined && item.record.name === definition.name))) {
        throw new Error("Stop the owned console before changing it into an external readonly entry");
      }
    }
  }

  reconcileFolder(folder: FolderInfo, definitions: FolderItem[], capabilities: FolderCapabilities, remap?: { id: string; key: string }): ConsoleRecord[] {
    this.validateFolderSync(folder, definitions, remap);
    const used = new Set<string>();
    const records: ConsoleRecord[] = [];
    for (const definition of definitions) {
      const existing = this.itemsForProject(folder.name).find((item) =>
        !used.has(item.record.id) && (remap?.key === definition.key ? item.record.id === remap.id :
          item.record.sourceKey === definition.key || item.record.sourceKey === undefined && item.record.name === definition.name));
      const shell = definition.shell ?? this.settings.defaultShell;
      const command = definition.command ?? "";
      const args = definition.args ?? (command ? commandArgs(shell, command) : []);
      const cwd = path.resolve(definition.cwd || process.cwd());
      const item = existing ?? this.requireConsole(this.createManaged({
        id: definition.readonly ? `external-${crypto.createHash("sha256").update(`${folder.id}\0${definition.key}`).digest("hex")}` : undefined,
        project: folder.name, folderId: folder.id, name: definition.name, cwd, command, shell, args,
        persistent: true, projectPath: folder.projectPath, background: definition.background
      }, false).id);
      const record = item.record;
      if (record.readonly && !definition.readonly) {
        record.pid = undefined;
        record.status = "idle";
      }
      record.pendingRestart = Boolean(item.session && item.activeLaunch !== JSON.stringify([command, cwd, shell, args]));
      Object.assign(record, {
        folderId: folder.id, sourceKey: definition.key, sourceValues: definition.values ?? {},
        description: definition.description, pinned_text: definition.pinned_text, pinnedVariables: definition.pinnedVariables ?? { work_dir: cwd }, name: definition.name, cwd, command, shell, args,
        projectPath: folder.projectPath, background: definition.background,
        backgroundColor: resolveConsoleBackground(definition.background), noRun: definition.noRun,
        ansiParserEnabled: definition.ansiParserEnabled !== false, persistent: true,
        readonly: definition.readonly === true, source: definition.readonly ? "external" : "managed",
        orphaned: false, capabilities, updatedAt: new Date().toISOString()
      });
      if (record.readonly) {
        record.gatherErrors = false;
        record.pid = definition.external?.pid;
        record.status = definition.external?.status ?? "idle";
        record.lastOutputAt = definition.external?.lastOutputAt;
      }
      used.add(record.id);
      records.push(record);
    }
    for (const item of this.itemsForProject(folder.name)) {
      if (used.has(item.record.id)) continue;
      if (item.session) item.record.orphaned = true;
      else this.deleteManaged(item);
    }
    this.reorderProject(folder.name, records.map((item) => item.id));
    this.persist();
    return records;
  }

  removeSlot(id: string): void {
    this.deleteManaged(this.requireConsole(id));
    this.persist();
  }

  configureLaunch(id: string, shell: string, args: string[], displayCommand: string): void {
    const item = this.requireConsole(id, true);
    if (item.session) throw new Error("Console is running");
    Object.assign(item.record, { shell, args, command: displayCommand, pendingRestart: false });
    this.persist();
  }

  updateManual(id: string, values: Record<string, string>): ConsoleRecord {
    const item = this.requireConsole(id, true);
    if (item.record.sourceKey !== undefined) throw new Error("Console is controlled by its source");
    if (!values.name?.trim()) throw new Error("Console name is required");
    const command = values.command ?? item.record.command;
    const cwd = path.resolve(values.cwd || item.record.cwd);
    const args = command === item.record.command ? item.record.args : command ? commandArgs(item.record.shell, command) : [];
    item.record.pendingRestart = Boolean(item.session && item.activeLaunch !== JSON.stringify([command, cwd, item.record.shell, args]));
    Object.assign(item.record, { name: values.name.trim(), description: values.description ?? "", pinned_text: values.pinned_text ?? "", pinnedVariables: { work_dir: cwd }, command, cwd,
      args, background: values.background || undefined,
      backgroundColor: resolveConsoleBackground(values.background), updatedAt: new Date().toISOString() });
    this.persist();
    return item.record;
  }

  expectFreshFolder(id: string, launch: FirstLaunch) {
    const item = this.requireConsole(id);
    if (!item.session && !item.record.lastStartedAt) item.firstLaunch = launch;
  }

  async confirmFolder(row: ConsoleRecord, launch: FirstLaunch, authorize?: () => Promise<boolean>) {
    const { id, runId } = row;
    const item = this.consoles.get(id);
    const session = item?.session;
    if (!item || item.record !== row || !session || !runId || !/^[a-f0-9-]{36}$/i.test(runId)) return;
    const marker = path.join(this.settings.dataDir, "ytasks-folder-confirmations", runId);
    const current = () => !this.disposed && this.runtimeAvailable() && !this.inputOperations.has(id) &&
      this.consoles.get(id) === item && item.session === session && item.intervenedRunId !== runId &&
      !session.lastInputAt && (!row.lastInputAt || !!row.lastStartedAt && row.lastInputAt < row.lastStartedAt);
    if (fs.existsSync(marker) || !current()) return;
    const confirmed = await confirmLaunchFolder(launch, row, session, current, () => {
      // Both policies reserve the same run before Enter, even across HTTP restarts.
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      try { fs.writeFileSync(marker, id, { flag: "wx", mode: 0o600 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return false; throw error; }
      return true;
    }, authorize);
    if (confirmed && item.session === session && row.runId === runId && item.intervenedRunId !== runId)
      row.lastInputAt = session.lastInputAt ?? new Date().toISOString();
    return confirmed;
  }

  private createManaged(request: ConsoleCreateRequest, startProcess: boolean, save = true, taskArgs?: string[]): ConsoleRecord {
    const id = request.id ?? crypto.randomUUID();
    const firstLaunch = this.consoles.get(id)?.firstLaunch;
    const cwd = path.resolve(request.cwd ?? process.cwd());
    const shell = request.shell ?? this.settings.defaultShell;
    const args = request.args ?? (request.command ? commandArgs(shell, request.command) : []);
    const now = new Date().toISOString();
    const record: ConsoleRecord = {
      runtimeAgent: request.runtimeAgent,
      ytasksAgent: request.ytasksAgent,
      id,
      folderId: request.folderId,
      sourceKey: request.sourceKey,
      sourceValues: request.sourceValues,
      description: request.description,
      pinned_text: request.pinned_text,
      pinnedVariables: request.pinnedVariables ?? { work_dir: cwd },
      orphaned: request.orphaned,
      capabilities: this.folders.get((request.project ?? "Default").toLowerCase())?.capabilities,
      name: request.name ?? request.command ?? shell,
      project: request.project ?? "Default",
      tags: normalizeTags(request.tags),
      projectPath: request.projectPath ? path.resolve(request.projectPath) : undefined,
      cwd,
      command: request.command ?? [shell, ...args].join(" "),
      shell,
      args,
      noRun: request.noRun,
      autoStartOnOpen: request.autoStartOnOpen,
      status: startProcess ? "starting" : "idle",
      ansiParserEnabled: request.ansiParserEnabled ?? true,
      gatherErrors: request.gatherErrors ?? this.gatherErrorsDefault(request.project ?? "Default"),
      gatherErrorsOverride: request.gatherErrors,
      readCardHashes: (request.readCardHashes ?? []).map(compactCardHash),
      errorCount: 0,
      unseenErrorCount: 0,
      createdAt: request.createdAt ?? now,
      updatedAt: request.updatedAt ?? now,
      lastInputAt: request.lastInputAt,
      lastStartedAt: request.lastStartedAt,
      lastOutputAt: request.lastOutputAt,
      lastAccessedAt: request.lastAccessedAt ?? now,
      persistent: request.persistent ?? true,
      background: request.background,
      backgroundColor: request.backgroundColor ?? resolveConsoleBackground(request.background)
    };

    const mirror = this.terminalFactory.ownsLogs ? undefined : new Terminal({
      allowProposedApi: true,
      convertEol: true,
      cols: this.settings.terminal.cols,
      rows: this.settings.terminal.rows,
      scrollback: this.settings.terminal.scrollback
    });
    const tail = this.logs.read(id).slice(-this.settings.log.scrollbackBytes);
    const managed: ManagedConsole = { record, mirror, tail, cards: [], readHashes: new Set(record.readCardHashes ?? []) };
    if (tail) mirror?.write(tail);
    this.refreshCards(managed);
    this.consoles.set(id, managed);
    if (save) this.persist();

    if (startProcess) {
      try {
        managed.taskArgs = taskArgs;
        const definition = { ...this.requestFromRecord(record, true), taskArgs };
        const session = this.terminalFactory.spawn(shell, taskArgs ?? args, {
          consoleId: id,
          definition,
          cwd,
          env: process.env,
          cols: this.settings.terminal.cols,
          rows: this.settings.terminal.rows,
          host: this.settings.terminal.host,
          yopenconsolePath: this.settings.terminal.yopenconsolePath,
          dataDir: this.settings.dataDir
        });
        this.bindSession(managed, session);
        managed.activeLaunch = JSON.stringify([record.command, cwd, shell, args]);
        // A new native host uses absolute cursor positions from a fresh screen.
        // Keep older log/cards, but do not replay their terminal modes or screen contents into this run.
        if (this.settings.terminal.host === "yopenconsole" && !this.terminalFactory.ownsLogs) this.capture(managed, "\x1b[?1049l\x1b[!p\x1b[2J\x1b[H");
        record.pid = session.pid;
        record.status = session.onReady ? "starting" : "running";
        record.lastStartedAt = new Date().toISOString();
        this.persist();
        if (firstLaunch) void this.confirmFolder(record, firstLaunch)
          .catch(() => console.warn("[ytasks] folder confirmation uncertain; no retry", id));

      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown terminal spawn error";
        record.pid = undefined;
        record.status = "exited";
        record.updatedAt = new Date().toISOString();
        this.capture(managed, `\r\n[yconhost] failed to start console: ${message}\r\n`);
        console.error(`[yconhost] failed to start console ${record.id} (${record.name}): ${message}`);
      }
    }

    return record;
  }

  private bindSession(item: ManagedConsole, session: TerminalSession): void {
    item.session = session;
    item.record.runId = session.position?.runId ?? crypto.randomUUID();
    if (this.terminalFactory.ownsLogs) item.record.runtimeConnected = this.runtimeAvailable();
    const current = () => this.consoles.get(item.record.id) === item && item.session === session;
    session.onData(chunk => { if (current()) this.capture(item, chunk); });
    session.onReady?.(pid => {
      if (!current()) return;
      item.record.pid = pid; item.record.status = "running"; item.record.updatedAt = new Date().toISOString(); this.persist();
    });
    session.onNativeWindow?.(state => { if (current()) { if (state.visible) this.manualInput(item.record.id); item.record.nativeCli = state; item.mirror?.resize(state.cols, state.rows); } });
    session.onState?.(state => { if (current()) { this.applyRuntimeState(item, state); this.schedulePersist(); } });
    session.onExit(exitCode => {
      if (this.consoles.get(item.record.id) !== item) return;
      if (item.session && item.session !== session) return;
      item.record.exitCode = exitCode; item.record.pid = undefined; item.record.nativeCli = undefined; item.record.status = "exited"; item.record.updatedAt = new Date().toISOString(); item.session = undefined;
      if (!this.terminalFactory.ownsLogs) this.capture(item, `\r\n[yconhost] process exited with code ${exitCode ?? "unknown"}\r\n`);
      else { item.tail = this.logs.read(item.record.id).slice(-this.settings.log.scrollbackBytes); this.refreshCards(item); this.schedulePersist(); }
    });
  }

  rename(id: string, name: string): ConsoleRecord {
    const trimmed = name.trim();
    if (!trimmed) {
      throw new Error("Console name is required");
    }
    const item = this.requireConsole(id);
    if (item.record.sourceKey !== undefined) throw new Error("Use the folder update operation to rename a source entry");
    this.touchAccess(item);
    item.record.name = trimmed;
    item.record.updatedAt = new Date().toISOString();
    this.persist();
    return item.record;
  }

  createBatch(projectPath: string, fileName?: string, options: { removeMissing?: boolean; startNew?: boolean; projectName?: string } = {}): ConsoleRecord[] {
    if (!projectPath || typeof projectPath !== "string") {
      throw new Error("projectPath is required");
    }
    const resolvedProjectPath = path.resolve(projectPath);
    const projectName = options.projectName ?? path.basename(resolvedProjectPath);
    const candidates = fileName ? [fileName] : ["mywins.json", "my_wins.json"];
    const configPath = candidates.map((candidate) => path.join(resolvedProjectPath, candidate)).find((candidate) => fs.existsSync(candidate));
    if (!configPath) {
      throw new Error(`No mywins.json or my_wins.json found in ${resolvedProjectPath}`);
    }

    const parsed = readMywinsFile(configPath);
    this.projectStore?.touch(resolvedProjectPath);
    const orderedIds: string[] = [];
    const records = Object.entries(parsed.wins ?? {}).map(([name, config]) => {
      const existing = this.findProjectConsole(resolvedProjectPath, projectName, name);
      const request = {
        id: existing?.record.id ?? batchConsoleId(resolvedProjectPath, name),
        name,
        project: projectName,
        projectPath: resolvedProjectPath,
        cwd: config.cwd ? path.resolve(resolvedProjectPath, config.cwd) : resolvedProjectPath,
        command: config.cmd ?? config.command ?? "",
        noRun: config.no_run === true,
        background: config.background ?? config.backgroung,
        backgroundColor: resolveConsoleBackground(config.background ?? config.backgroung),
        ansiParserEnabled: config.ansiParserEnabled,
        pinned_text: config.pinned_text,
        pinnedVariables: { work_dir: config.cwd ? path.resolve(resolvedProjectPath, config.cwd) : resolvedProjectPath },
        readCardHashes: existing?.record.readCardHashes
      };

      if (existing) {
        existing.record.projectPath = request.projectPath;
        existing.record.cwd = request.cwd;
        existing.record.command = request.command;
        existing.record.noRun = request.noRun;
        existing.record.background = request.background;
        existing.record.backgroundColor = request.backgroundColor;
        existing.record.shell = this.settings.defaultShell;
        existing.record.args = request.command ? commandArgs(existing.record.shell, request.command) : [];
        existing.record.ansiParserEnabled = request.ansiParserEnabled ?? true;
        existing.record.pinned_text = request.pinned_text;
        existing.record.pinnedVariables = request.pinnedVariables;
        existing.record.updatedAt = new Date().toISOString();
        orderedIds.push(existing.record.id);
        return existing.record;
      }

      const record = this.createManaged(request, options.startNew !== false && !request.noRun);
      orderedIds.push(record.id);
      return record;
    });
    if (options.removeMissing) {
      const keep = new Set(orderedIds);
      for (const item of [...this.consoles.values()]) {
        if (item.record.projectPath && path.resolve(item.record.projectPath).toLowerCase() === resolvedProjectPath.toLowerCase() && !keep.has(item.record.id)) {
          if (item.session) item.record.orphaned = true;
          else this.deleteManaged(item);
        }
      }
    }
    this.reorderProject(projectName, orderedIds);
    this.persist();
    return records;
  }

  reloadProjectConfig(project: string): ConsoleRecord[] {
    const projectItems = this.itemsForProject(project);
    const projectPath = projectItems.find((item) => item.record.projectPath)?.record.projectPath;
    if (!projectPath) {
      throw new Error(`Project ${project} has no mywins.json project path`);
    }
    return this.createBatch(projectPath, undefined, { removeMissing: true, projectName: project });
  }

  getMywinsEntry(id: string): MywinsEntry {
    const item = this.requireConsole(id);
    const { configPath, parsed } = this.readMywinsForRecord(item.record);
    const config = parsed.wins?.[item.record.name];
    if (!config) {
      throw new Error(`Console ${item.record.name} is not present in ${path.basename(configPath)}`);
    }
    return configToMywinsEntry(item.record.name, config);
  }

  updateMywinsEntry(id: string, entry: MywinsEntry): ConsoleRecord[] {
    const item = this.requireConsole(id);
    const { configPath, parsed } = this.readMywinsForRecord(item.record);
    const currentName = item.record.name;
    const nextName = normalizeMywinsName(entry.name);
    const wins = parsed.wins ?? {};
    if (!wins[currentName]) throw new Error(`Console ${currentName} is not present in ${path.basename(configPath)}`);
    if (nextName !== currentName && wins[nextName]) throw new Error(`Console ${nextName} already exists in ${path.basename(configPath)}`);
    parsed.wins = replaceMywinsEntry(wins, currentName, nextName, { ...wins[currentName], ...entryToConfig(entry), command: undefined, backgroung: undefined });
    writeMywinsFile(configPath, parsed);
    item.record.name = nextName;
    return this.createBatch(item.record.projectPath!, undefined, { removeMissing: true, startNew: false, projectName: item.record.project });
  }

  addMywinsEntry(project: string, entry: MywinsEntry): ConsoleRecord[] {
    const projectPath = this.projectPathForProject(project);
    const configPath = findMywinsPath(projectPath);
    const parsed = readMywinsFile(configPath);
    const name = normalizeMywinsName(entry.name);
    const wins = parsed.wins ?? {};
    if (wins[name]) throw new Error(`Console ${name} already exists in ${path.basename(configPath)}`);
    parsed.wins = { ...wins, [name]: entryToConfig({ ...entry, name }) };
    writeMywinsFile(configPath, parsed);
    return this.createBatch(projectPath, undefined, { removeMissing: true, startNew: false, projectName: project });
  }

  deleteMywinsEntry(id: string): ConsoleRecord[] {
    const item = this.requireConsole(id);
    const { configPath, parsed } = this.readMywinsForRecord(item.record);
    if (!parsed.wins?.[item.record.name]) throw new Error(`Console ${item.record.name} is not present in ${path.basename(configPath)}`);
    const { [item.record.name]: _removed, ...nextWins } = parsed.wins;
    parsed.wins = nextWins;
    writeMywinsFile(configPath, parsed);
    this.deleteManaged(item);
    return this.createBatch(item.record.projectPath!, undefined, { removeMissing: true, startNew: false, projectName: item.record.project });
  }

  recentProjects(): RecentProject[] {
    return this.projectStore?.list() ?? [];
  }

  removeRecentProject(projectPath: string): RecentProject[] {
    return this.projectStore?.remove(projectPath) ?? [];
  }

  readOutput(id: string, tailLines?: number): string {
    const item = this.requireConsole(id);
    this.touchAccess(item);
    return tailLines ? this.logs.readTail(id, tailLines) : this.logs.read(id);
  }

  async write(id: string, data: string): Promise<void> {
    if (data) this.manualInput(id);
    if (this.inputOperations.has(id)) throw new Error("Console text operation in progress; raw input was not sent. Wait for its result.");
    const item = this.requireConsole(id, true);
    this.touchAccess(item);
    if (!item.session) {
      throw new Error(`Console ${id} is not running`);
    }
    const session = item.session;
    await session.write(data);
    const now = session.lastInputAt ?? new Date().toISOString();
    item.record.lastInputAt = now;
    item.record.updatedAt = now;
    this.persist();
  }

  async writeText(id: string, data: string, waitForUserConfirmation: boolean, automation?: {
    sessionId: string;
    claudeIdle?: () => boolean;
    check: () => void;
    beforeFirstWrite?: () => void;
    beforeConfirmation?: () => Promise<void>;
    delivery?: { enterOnly: boolean; acknowledged(): void };
  }): Promise<ConsoleWriteResult> {
    if (typeof data !== "string" || typeof waitForUserConfirmation !== "boolean") throw new Error("data must be a string and waitForUserConfirmation must be boolean");
    if (!automation) this.manualInput(id);
    const item = this.requireConsole(id, true);
    if (!item.session) throw new Error(`Console ${id} is not running`);
    if (this.inputOperations.has(id)) throw new Error("Console text operation already in progress; input was not sent");
    const session = item.session;
    const runId = item.record.runId;
    this.inputOperations.add(id);
    this.touchAccess(item);
    const assertCurrent = () => {
      if (this.consoles.get(id) !== item || item.session !== session || item.record.runId !== runId || this.disposed) throw new Error("Console run changed or stopped");
      automation?.check();
    };
    try {
      let firstWrite = true;
      return await writeConsoleText({ data, waitForUserConfirmation, runId, automaticSessionId: automation?.sessionId,
        claudeIdle: automation?.claudeIdle,
        beforeConfirmation: automation?.beforeConfirmation,
        delivery: automation?.delivery,
        codex: !item.record.runtimeAgent && hasCodexCommand(item.record),
        read: async () => { assertCurrent(); const screen = await this.terminalScreen(id); assertCurrent(); return screen; },
        write: async text => {
          assertCurrent();
          if (firstWrite) automation?.beforeFirstWrite?.();
          firstWrite = false;
          await session.write(text);
          assertCurrent();
          item.record.lastInputAt = session.lastInputAt ?? new Date().toISOString();
          item.record.updatedAt = item.record.lastInputAt;
          this.persist();
        }
      });
    } finally { this.inputOperations.delete(id); }
  }

  async runCommand(id: string, command: string, options: { wait?: boolean; timeoutMs?: number } = {}): Promise<{ status: "started" | "completed"; id: string; command: string; output?: string; exitCode?: number; timedOut?: boolean }> {
    this.manualInput(id);
    if (this.inputOperations.has(id)) throw new Error("Console text operation in progress; command was not sent");
    const item = this.requireConsole(id, true);
    this.touchAccess(item);
    if (!item.session) {
      throw new Error(`Console ${id} is not running`);
    }
    const normalizedCommand = command.trimEnd();
    if (!normalizedCommand) {
      throw new Error("command is required");
    }
    // Shell markers would be submitted as part of the user's agent draft.
    if (item.session.snapshot && hasCodexCommand(item.record)) {
      const session = item.session;
      const screen = await codexComposer(await item.session.snapshot());
      if (screen.ready) throw new Error("Codex composer detected. Use write_console for messages, not shell commands.");
      if (this.inputOperations.has(id) || item.session !== session || this.consoles.get(id) !== item) throw new Error("Console changed or input in progress");
    }
    if (!options.wait) {
      await item.session.write(`${normalizedCommand}${lineEnding(item.record.shell)}`);
      const now = new Date().toISOString();
      item.record.lastInputAt = now;
      item.record.updatedAt = now;
      this.persist();
      return { status: "started", id, command: normalizedCommand };
    }

    const marker = `__YCONHOST_DONE_${crypto.randomBytes(8).toString("hex")}__`;
    const timeoutMs = Math.max(1000, Math.min(10 * 60 * 1000, Math.floor(options.timeoutMs ?? 30000)));
    let output = "";
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        unsubscribe();
      };
      const unsubscribe = this.onOutput((consoleId, chunk) => {
        if (consoleId !== id) return;
        output += chunk;
        const markerIndex = output.indexOf(marker);
        if (markerIndex < 0) return;
        const markerTail = output.slice(markerIndex);
        const exitCode = Number(markerTail.match(new RegExp(`${marker}:(-?\\d+)`))?.[1] ?? "0");
        cleanup();
        resolve({ status: "completed", id, command: normalizedCommand, output: output.slice(0, markerIndex), exitCode });
      });
      const timer = setTimeout(() => {
        cleanup();
        resolve({ status: "completed", id, command: normalizedCommand, output, timedOut: true });
      }, timeoutMs);
      try {
        const delivery = item.session?.write(commandWithCompletionMarker(item.record.shell, normalizedCommand, marker));
        if (delivery) void delivery.catch(error => { cleanup(); reject(error); });
        const now = new Date().toISOString();
        item.record.lastInputAt = now;
        item.record.updatedAt = now;
        this.persist();
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  resize(id: string, cols: number, rows: number): void {
    const item = this.requireConsole(id, true);
    this.touchAccess(item);
    const safeCols = Math.max(20, Math.min(400, Math.floor(cols)));
    const safeRows = Math.max(5, Math.min(200, Math.floor(rows)));
    item.session?.resize(safeCols, safeRows);
    if (!item.record.nativeCli?.visible) item.mirror?.resize(safeCols, safeRows);
    this.refreshCards(item);
  }

  async nativeWindow(id: string, visible?: boolean) {
    if (visible) this.manualInput(id);
    const item = this.requireConsole(id, true);
    this.touchAccess(item);
    const session = item.session;
    if (!session?.nativeWindow) throw new Error("Native CLI requires a running yopenconsole session");
    const state = await session.nativeWindow(visible);
    if (this.consoles.get(id) !== item || item.session !== session) throw new Error("Console session changed");
    item.record.nativeCli = state;
    return state;
  }

  async signal(id: string, signal: string): Promise<void> {
    this.manualInput(id);
    const item = this.requireConsole(id, true);
    this.touchAccess(item);
    if (!item.session) {
      throw new Error(`Console ${id} is not running`);
    }
    if (signal === "ctrl+c") {
      await item.session.write("\x03");
    } else if (signal === "ctrl+break") {
      item.session.kill("SIGBREAK");
    } else {
      item.session.kill(signal);
    }
    item.record.updatedAt = new Date().toISOString();
    this.persist();
  }

  canRestartForTask(record: ConsoleRecord) {
    const item = this.consoles.get(record.id);
    return !this.disposed && this.runtimeAvailable() && item?.record === record && !!item.session &&
      !this.inputOperations.has(record.id) && record.runtimeConnected !== false &&
      item.session.pid === record.pid && item.session.position?.runId === record.runId &&
      (record.status === "running" || record.status === "ready") && !!record.runId && !!record.pid;
  }

  restartForTask(record: ConsoleRecord, command?: string) {
    if (!this.canRestartForTask(record)) throw Error("Console is no longer available");
    const item = this.requireConsole(record.id, true);
    item.firstLaunch = undefined;
    return this.restart(record.id, command ? commandArgs(record.shell, command) : item.taskArgs);
  }

  restart(id: string, taskArgs?: string[]): ConsoleRecord {
    const old = this.requireConsole(id, true);
    if (old.record.runtimeAgent) throw new Error("Use runtime_start/runtime_input to start a new LLM turn");
    this.touchAccess(old);
    const request = this.requestFromRecord(old.record, true);
    old.session?.kill();
    if (old.cardRefreshTimer) clearTimeout(old.cardRefreshTimer);
    old.mirror?.dispose();
    return this.createManaged(request, true, true, taskArgs);
  }

  startForTask(id: string): ConsoleRecord {
    // Only the current assignment may authorize Enter on an automatic wake.
    this.requireConsole(id).firstLaunch = undefined;
    return this.start(id);
  }

  start(id: string, agentLaunch = false): ConsoleRecord {
    const old = this.requireConsole(id, true);
    if (old.record.runtimeAgent && !agentLaunch) throw new Error("Use runtime_start/runtime_input to start a new LLM turn");
    this.touchAccess(old);
    if (old.session) return old.record;
    const request = this.requestFromRecord(old.record, true);
    if (old.cardRefreshTimer) clearTimeout(old.cardRefreshTimer);
    old.mirror?.dispose();
    return this.createManaged(request, true);
  }

  stop(id: string): void {
    const item = this.requireConsole(id, true);
    this.touchAccess(item);
    if (item.session) {
      item.session.kill();
      item.session = undefined;
      item.record.pid = undefined;
      item.record.nativeCli = undefined;
      item.record.status = "exited";
      item.record.updatedAt = new Date().toISOString();
      this.persist();
    }
  }

  markRead(id: string): ConsoleRecord {
    const item = this.requireConsole(id);
    this.touchAccess(item);
    // Include output already received but not yet processed by the debounce timer.
    if (item.cardRefreshTimer) {
      clearTimeout(item.cardRefreshTimer);
      item.cardRefreshTimer = undefined;
      this.refreshCards(item);
    }
    item.record.unseenErrorCount = 0;
    for (const card of item.cards) {
      item.readHashes.add(card.hash);
    }
    item.record.readCardHashes = [...item.readHashes];
    item.record.status = item.record.status === "ready" ? "running" : item.record.status;
    item.record.updatedAt = new Date().toISOString();
    this.persist();
    return item.record;
  }

  closeProject(project: string): void {
    for (const item of this.itemsForProject(project)) {
      this.deleteManaged(item);
    }
    this.managedProjects.delete(project);
    this.folders.delete(project.toLowerCase());
    this.projectGatherErrors.delete(project.toLowerCase());
    this.projectStore?.removeManagedProject(project);
    this.persist();
  }

  restartProject(project: string): ConsoleRecord[] {
    return this.itemsForProject(project).filter((item) => !item.record.readonly).map((item) => this.restart(item.record.id));
  }

  restartProjectExceptNoRun(project: string): ConsoleRecord[] {
    const items = this.itemsForProject(project).filter((item) => !item.record.readonly);
    for (const item of items) {
      this.stop(item.record.id);
    }
    return items.filter((item) => !item.record.noRun).map((item) => this.start(item.record.id));
  }

  stopProject(project: string): void {
    for (const item of this.itemsForProject(project)) {
      if (!item.record.readonly) this.stop(item.record.id);
    }
  }

  startProject(project: string): ConsoleRecord[] {
    return this.itemsForProject(project).filter((item) => !item.record.readonly).map((item) => this.start(item.record.id));
  }

  markProjectRead(project: string): void {
    for (const item of this.itemsForProject(project)) {
      this.markRead(item.record.id);
    }
  }

  kill(id: string): void {
    const item = this.requireConsole(id, true);
    this.touchAccess(item);
    if ((this.folders.get(item.record.project.toLowerCase())?.closeRemoves ?? item.record.project === "Default") || item.record.persistent === false) {
      this.deleteManaged(item);
      this.persist();
      return;
    }
    item.session?.kill();
    item.session = undefined;
    item.record.pid = undefined;
    item.record.nativeCli = undefined;
    item.record.status = "idle";
    item.record.updatedAt = new Date().toISOString();
    this.persist();
  }

  private capture(item: ManagedConsole, chunk: string): void {
    if (this.consoles.get(item.record.id) !== item) return;
    if (!this.terminalFactory.ownsLogs) this.logs.append(item.record.id, chunk);
    item.tail = (item.tail + chunk).slice(-this.settings.log.scrollbackBytes);
    const now = new Date().toISOString();
    item.record.lastOutputAt = now;
    item.record.updatedAt = now;
    this.scheduleCardRefresh(item);
    this.schedulePersist();
    this.emit(item.record.id, chunk, item.session?.position);
  }

  private scheduleCardRefresh(item: ManagedConsole): void {
    if (!item.record.gatherErrors || item.cardRefreshTimer) return;
    item.cardRefreshTimer = setTimeout(() => {
      item.cardRefreshTimer = undefined;
      if (this.consoles.get(item.record.id) !== item) return;
      this.refreshCards(item);
      this.schedulePersist();
    }, 500);
  }

  private refreshCards(item: ManagedConsole): void {
    if (item.record.gatherErrors) {
      const log = this.logs.read(item.record.id).slice(-this.settings.cards.scanTailBytes);
      const persistent = extractCardsFromText(log, this.settings.cards.maxPerConsole);
      item.cards = mergeCards(persistent, [], this.settings.cards.maxPerConsole);
    } else {
      item.cards = [];
    }
    const errorCards = item.cards.filter((card) => card.category === "error");
    item.record.errorCount = errorCards.length;
    item.record.unseenErrorCount = errorCards.filter((card) => !item.readHashes.has(card.hash)).length;
    if (item.session && item.record.status !== "exited" && item.record.status !== "starting") {
      item.record.status = item.record.unseenErrorCount > 0 ? "ready" : "running";
    }
  }

  private emit(consoleId: string, chunk: string, position?: OutputPosition): void {
    for (const listener of this.listeners) {
      listener(consoleId, chunk, position);
    }
  }

  private requireConsole(id: string, writable = false): ManagedConsole {
    const item = this.consoles.get(id);
    if (!item) {
      throw new Error(`Console ${id} not found`);
    }
    if (writable && item.record.readonly) throw new Error(`Console ${id} is readonly`);
    return item;
  }

  cleanupTemporaryConsoles(now = new Date()): string[] {
    if (!this.runtimeAvailable()) return [];
    const ttlMs = temporaryConsoleTtlMs(this.settings);
    if (ttlMs <= 0) return [];
    const removed: string[] = [];
    for (const item of [...this.consoles.values()]) {
      if (item.record.persistent !== false) continue;
      if (now.getTime() - lastConsoleActivityTime(item.record) < ttlMs) continue;
      this.deleteManaged(item);
      removed.push(item.record.id);
    }
    if (removed.length > 0) this.persist();
    return removed;
  }

  private touchAccess(item: ManagedConsole): void {
    this.terminalFactory.touch?.(item.record.id);
    item.record.lastAccessedAt = new Date().toISOString();
    this.schedulePersist();
  }

  private deleteManaged(item: ManagedConsole): void {
    this.consoles.delete(item.record.id);
    item.session?.kill();
    this.logs.flush(item.record.id);
    if (item.cardRefreshTimer) clearTimeout(item.cardRefreshTimer);
    item.mirror?.dispose();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.persist();
    for (const item of [...this.consoles.values()]) {
      if (this.terminalFactory.ownsLogs) { if (item.cardRefreshTimer) clearTimeout(item.cardRefreshTimer); item.mirror?.dispose(); }
      else this.deleteManaged(item);
    }
    this.terminalFactory.disconnect?.();
    this.listeners.clear();
  }

  private startTemporaryCleanup(): void {
    const intervalMs = Math.max(10_000, Math.floor(this.settings.temporaryConsoles.cleanupIntervalMs));
    this.cleanupTimer = setInterval(() => this.cleanupTemporaryConsoles(), intervalMs);
    this.cleanupTimer.unref?.();
  }

  private persist(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    this.store?.save(this.list());
  }

  private schedulePersist(): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      try { this.store?.save(this.list()); }
      catch (error) { console.error("[yconhost] Deferred console state save failed:", error); }
    }, 500);
  }

  private requestFromRecord(record: ConsoleRecord, preserveId = false): ConsoleCreateRequest {
    return {
      runtimeAgent: record.runtimeAgent,
      ytasksAgent: record.ytasksAgent,
      id: preserveId ? record.id : undefined,
      folderId: record.folderId,
      sourceKey: record.sourceKey,
      sourceValues: record.sourceValues,
      description: record.description,
      pinned_text: record.pinned_text,
      pinnedVariables: record.pinnedVariables,
      orphaned: record.orphaned,
      lastStartedAt: record.lastStartedAt,
      createdAt: record.createdAt,
      name: record.name,
      tags: record.tags,
      project: record.project,
      projectPath: record.projectPath,
      cwd: record.cwd,
      command: record.command,
      shell: record.shell,
      args: record.args,
      noRun: record.noRun,
      autoStartOnOpen: record.autoStartOnOpen,
      ansiParserEnabled: record.ansiParserEnabled,
      gatherErrors: record.gatherErrorsOverride,
      readCardHashes: record.readCardHashes,
      lastInputAt: record.lastInputAt,
      lastOutputAt: record.lastOutputAt,
      lastAccessedAt: record.lastAccessedAt,
      persistent: record.persistent,
      background: record.background,
      backgroundColor: record.backgroundColor
    };
  }

  private itemsForProject(project: string): ManagedConsole[] {
    const target = project.toLowerCase();
    return [...this.consoles.values()].filter((item) => item.record.project.toLowerCase() === target);
  }

  private findProjectConsole(projectPath: string, projectName: string, name: string): ManagedConsole | undefined {
    const targetPath = path.resolve(projectPath).toLowerCase();
    return [...this.consoles.values()].find((item) => {
      const samePath = item.record.projectPath && path.resolve(item.record.projectPath).toLowerCase() === targetPath;
      const sameProject = item.record.project.toLowerCase() === projectName.toLowerCase();
      return (samePath || sameProject) && item.record.name === name;
    });
  }

  private findConsoleByProjectAndName(project: string, name: string): ManagedConsole | undefined {
    const targetProject = project.toLowerCase();
    return [...this.consoles.values()].find((item) => item.record.project.toLowerCase() === targetProject && item.record.name === name);
  }

  private reorderProject(project: string, orderedIds: string[]): void {
    const target = project.toLowerCase();
    const ordered = new Set(orderedIds);
    const next = new Map<string, ManagedConsole>();
    for (const item of this.consoles.values()) {
      if (item.record.project.toLowerCase() !== target) {
        next.set(item.record.id, item);
      }
    }
    for (const id of orderedIds) {
      const item = this.consoles.get(id);
      if (item) next.set(id, item);
    }
    for (const item of this.consoles.values()) {
      if (item.record.project.toLowerCase() === target && !ordered.has(item.record.id)) {
        next.set(item.record.id, item);
      }
    }
    this.consoles.clear();
    for (const [id, item] of next) {
      this.consoles.set(id, item);
    }
  }

  private projectPathForProject(project: string): string {
    const projectPath = this.folders.get(project.toLowerCase())?.projectPath ?? this.itemsForProject(project).find((item) => item.record.projectPath)?.record.projectPath;
    if (!projectPath) {
      throw new Error(`Project ${project} has no mywins.json project path`);
    }
    return projectPath;
  }

  private readMywinsForRecord(record: ConsoleRecord): { configPath: string; parsed: MywinsDocument } {
    if (!record.projectPath) {
      throw new Error(`Console ${record.id} is not backed by mywins.json`);
    }
    const configPath = findMywinsPath(record.projectPath);
    return { configPath, parsed: readMywinsFile(configPath) };
  }
}

interface MywinsDocument {
  wins?: Record<string, BatchWinConfig>;
  [key: string]: unknown;
}

function batchConsoleId(projectPath: string, name: string): string {
  return `batch-${crypto.createHash("sha1").update(`${path.resolve(projectPath).toLowerCase()}\0${name}`).digest("hex")}`;
}

function findMywinsPath(projectPath: string, fileName?: string): string {
  const resolvedProjectPath = path.resolve(projectPath);
  const candidates = fileName ? [fileName] : ["mywins.json", "my_wins.json"];
  const configPath = candidates.map((candidate) => path.join(resolvedProjectPath, candidate)).find((candidate) => fs.existsSync(candidate));
  if (!configPath) {
    throw new Error(`No mywins.json or my_wins.json found in ${resolvedProjectPath}`);
  }
  return configPath;
}

function readMywinsFile(configPath: string): MywinsDocument {
  return JSON5.parse(fs.readFileSync(configPath, "utf8")) as MywinsDocument;
}

function writeMywinsFile(configPath: string, parsed: MywinsDocument): void {
  fs.writeFileSync(configPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
}

function normalizeMywinsName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("Console name is required");
  return trimmed;
}

function configToMywinsEntry(name: string, config: BatchWinConfig): MywinsEntry {
  return {
    pinned_text: config.pinned_text,
    name,
    cmd: config.cmd,
    command: config.command,
    cwd: config.cwd,
    no_run: config.no_run,
    ansiParserEnabled: config.ansiParserEnabled,
    background: config.background ?? config.backgroung
  };
}

function entryToConfig(entry: MywinsEntry): BatchWinConfig {
  return {
    pinned_text: entry.pinned_text,
    cmd: entry.cmd ?? entry.command ?? "",
    cwd: entry.cwd || undefined,
    no_run: entry.no_run === true ? true : undefined,
    ansiParserEnabled: entry.ansiParserEnabled,
    background: entry.background?.trim() || undefined
  };
}

function replaceMywinsEntry(wins: Record<string, BatchWinConfig>, currentName: string, nextName: string, config: BatchWinConfig): Record<string, BatchWinConfig> {
  const next: Record<string, BatchWinConfig> = {};
  for (const [name, value] of Object.entries(wins)) {
    if (name === currentName) {
      next[nextName] = config;
    } else {
      next[name] = value;
    }
  }
  return next;
}

function temporaryConsoleTtlMs(settings: AppSettings): number {
  const hours = Number(settings.temporaryConsoles.ttlHours);
  return Number.isFinite(hours) ? Math.max(0, hours) * 60 * 60 * 1000 : 0;
}

function lastConsoleActivityTime(record: ConsoleRecord): number {
  // Legacy restores regenerated createdAt; real activity takes precedence over it.
  return Math.max(
    parseTime(record.lastStartedAt),
    parseTime(record.lastAccessedAt),
    parseTime(record.lastInputAt),
    parseTime(record.lastOutputAt)
  ) || parseTime(record.createdAt);
}

function parseTime(value?: string): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function cardsToMatches(cards: ExtractedCard[]): ErrorMatch[] {
  return cards
    .filter((card) => card.category === "error")
    .map((card) => ({
      id: card.id,
      createdAt: card.createdAt,
      line: card.title,
      reason: "extracted card"
    }));
}

function splitTailLines(tail: string): string[] {
  if (!tail) return [];
  const lines = tail.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function commandArgs(shell: string, command: string): string[] {
  const executable = path.basename(shell).toLowerCase();
  if (executable.includes("powershell")) {
    return ["-NoLogo", "-NoExit", "-Command", command];
  }
  if (executable === "cmd.exe" || executable === "cmd") {
    return ["/K", command];
  }
  return ["-lc", command];
}

function lineEnding(shell: string): string {
  const executable = path.basename(shell).toLowerCase();
  return executable.includes("cmd") || executable.includes("powershell") || executable.includes("pwsh") ? "\r" : "\n";
}

function commandWithCompletionMarker(shell: string, command: string, marker: string): string {
  const executable = path.basename(shell).toLowerCase();
  const end = lineEnding(shell);
  if (executable.includes("cmd")) {
    return `${command}${end}echo ${marker}:%ERRORLEVEL%${end}`;
  }
  if (executable.includes("powershell") || executable.includes("pwsh")) {
    return `${command}${end}Write-Output "${marker}:$LASTEXITCODE"${end}`;
  }
  return `${command}${end}echo ${marker}:$?${end}`;
}
