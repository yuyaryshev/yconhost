import express from "express";
import type { Server } from "node:http";
import path from "node:path";
import { WebSocketServer } from "ws";
import type { ConsoleManager } from "./consoleManager.js";
import { FolderService } from "./folderService.js";
import { saveSettings } from "./settings.js";
import { pinnedActions, pinnedActionRevision } from "../shared/pinnedActions.js";
import { launchPinnedAction } from "./pinnedActions.js";
import { installAgentApi } from "./agentApi.js";
import { isTempProject, TEMP_PROJECT } from "../shared/consoleProjects.js";
import { installYTasksProxy, type YTasksProxyConfig } from "./ytasksProxy.js";
import { agentCreator } from "./ytasksAgents.js";
import { installTaskDelivery, type TaskDeliveryConfig } from "./taskDelivery.js";

const ownerFolderAction: express.RequestHandler = (req, res, next) => {
  const origin = req.get("origin");
  if (req.get("sec-fetch-site") !== "same-origin" || !req.is("application/json") || origin && origin !== `${req.protocol}://${req.get("host")}`) {
    res.status(403).json({ error: "Create folders manually in the YConsole UI" });
    return;
  }
  next();
};

export function createApp(manager: ConsoleManager, options: { folders?: FolderService; launchPinnedAction?: typeof launchPinnedAction; ytasks?: YTasksProxyConfig; taskDelivery?: TaskDeliveryConfig } = {}): express.Express {
  const app = express();
  const folders = options.folders ?? new FolderService(manager);
  app.locals.folders = folders;
  app.use(express.json({ limit: "1mb" }));
  installYTasksProxy(app, options.ytasks, agentCreator(manager, folders, options.ytasks?.agentProvider));
  installTaskDelivery(app, manager, options.taskDelivery);
  const runtime = installAgentApi(app, manager, folders);
  const manualConsole = (body: any, register = false, agent = false) => {
    if (body.pinned_text !== undefined && (typeof body.pinned_text !== "string" || body.pinned_text.length > 65536)) throw new Error("pinned_text must be a string of at most 64 KiB");
    const project = folders.manualConsoleProject(body.project, body.persistent);
    const definition = { ...body, ytasksAgent: undefined, project, persistent: body.persistent ?? !(agent || isTempProject(project)) };
    return register ? manager.registerConsole(definition) : manager.create(definition);
  };
  const addProject = (body: any) => folders.configure({ ...body, type: body.type ?? "manual" });

  app.get("/api/health", (_req, res) => { const ok = manager.runtimeAvailable(); res.status(ok ? 200 : 503).json({ ok, terminalHost: ok }); });
  app.get("/api/consoles", route(respond(req => ({ consoles: manager.list(req.query.project?.toString(), req.query.tag as string | undefined) }))));
  app.put("/api/consoles/:id/tags", route(respond(req => ({ tags: manager.setTags(param(req, "id"), req.body.tags) }))));
  app.get("/api/projects", (_req, res) => { res.json({ projects: manager.listProjects() }); });
  app.post("/api/projects", ownerFolderAction, route(respond((req) => addProject(req.body))));
  app.get("/api/projects/:project/settings", route(respond((req) => folders.get(param(req, "project")))));
  app.put("/api/projects/:project/settings", route(respond((req) => folders.configure({ ...req.body, name: folders.get(param(req, "project")).name }, "existing"))));
  app.post("/api/projects/:project/list", route(respond((req) => folders.listFolder(param(req, "project"), true))));
  app.get("/api/projects/:project/fields", route(respond((req) => folders.entry(param(req, "project"), undefined, (req.query.operation ?? "create") as "create" | "new"))));
  app.post("/api/projects/:project/entries", route(respond((req) => folders.createEntry(param(req, "project"), req.body.values ?? req.body))));
  app.post("/api/projects/:project/new", route(respond((req) => folders.newEntry(param(req, "project"), req.body.values ?? req.body))));
  app.get("/api/consoles/:id/entry", route(respond((req) => folders.entry(manager.get(param(req, "id")).project, param(req, "id")))));
  app.put("/api/consoles/:id/entry", route(respond((req) => folders.updateEntry(param(req, "id"), req.body.values ?? req.body, req.body.revision))));
  app.delete("/api/consoles/:id/entry", route(respond(async (req) => { await folders.deleteEntry(param(req, "id"), req.body.confirmed === true); return { ok: true }; })));

  app.get("/api/recent-projects", (_req, res) => { res.json({ projects: manager.recentProjects() }); });
  app.delete("/api/recent-projects", route(respond((req) => ({ projects: manager.removeRecentProject(String(req.body.projectPath ?? "")) }))));
  app.get("/api/settings", (_req, res) => { res.json({ settings: manager.getSettings() }); });
  app.post("/api/settings", route(respond(async (req) => {
    const settings = manager.updateSettings(saveSettings(req.body.settings ?? req.body));
    await manager.configureRuntime();
    return { settings };
  })));
  app.post("/api/consoles", route(respond((req) => manualConsole(req.body))));
  app.post("/api/batch", ownerFolderAction, route(respond(async (req) => {
    if (typeof req.body.projectPath !== "string" || !req.body.projectPath) throw new Error("projectPath is required");
    const name = path.basename(path.resolve(req.body.projectPath));
    const previous = new Set(manager.list(name).map((item) => item.id));
    await folders.configure({ name, type: "my_wins", projectPath: req.body.projectPath, confirmed: req.body.confirmed === true });
    manager.createBatch(req.body.projectPath, req.body.fileName, { startNew: false });
    for (const record of manager.list(name)) if (!previous.has(record.id) && !record.noRun && !record.orphaned) manager.start(record.id);
    return manager.list(name);
  })));
  app.get("/api/consoles/:id", route(respond((req) => folders.snapshot(param(req, "id")))));
  app.get("/api/consoles/:id/output", route(respond(async (req) => ({ output: await folders.readOutput(param(req, "id"), req.query.tailLines ? Number(req.query.tailLines) : undefined) }))));
  app.get("/api/consoles/:id/state", route(respond((req) => folders.sessionState(param(req, "id"), req.query.tailLines ? Number(req.query.tailLines) : undefined))));
  app.post("/api/consoles/:id/pinned-actions", route(respond(async (req) => {
    if (req.get("origin") && req.get("origin") !== `${req.protocol}://${req.get("host")}`) throw new Error("Cross-origin launches are not allowed");
    if (!req.is("application/json")) throw new Error("application/json is required");
    const body = req.body;
    if (!body || Object.keys(body).some((key) => key !== "index" && key !== "revision") || !Number.isInteger(body.index) || body.index < 0 || typeof body.revision !== "string") throw new Error("Expected only action index and revision, not a command");
    const record = manager.get(param(req, "id"));
    const text = record.pinned_text ?? "";
    const variables = record.pinnedVariables ?? {};
    if (body.revision !== await pinnedActionRevision(text, variables, record.cwd)) throw new Error("Pinned text changed; reopen the console before launching");
    const action = pinnedActions(text)[body.index];
    if (!action) throw new Error("Pinned action not found");
    return { ok: true, ...await (options.launchPinnedAction ?? launchPinnedAction)({ command: action.command, variables, cwd: record.cwd }) };
  })));
  const writeInput = async (id: string, body: any) => {
    return manager.writeText(id, body.data, body.waitForUserConfirmation);
  };
  app.post("/api/consoles/:id/input", route(respond(req => writeInput(param(req, "id"), req.body))));
  // Keystrokes from the terminal UI are a separate raw channel, never a text-mode fallback.
  app.post("/api/consoles/:id/raw-input", route(respond(async req => {
    if (typeof req.body.data !== "string") throw new Error("data must be a string");
    await manager.write(param(req, "id"), req.body.data); return { ok: true };
  })));
  app.post("/api/consoles/:id/signal", route(respond(async (req) => { await manager.signal(param(req, "id"), String(req.body.signal ?? "ctrl+c").toLowerCase()); return { ok: true }; })));
  app.post("/api/consoles/:id/restart", route(respond((req) => manager.restart(param(req, "id")))));
  app.post("/api/consoles/:id/start", route(respond((req) => manager.start(param(req, "id")))));
  app.post("/api/consoles/:id/name", route(respond((req) => folders.renameEntry(param(req, "id"), String(req.body.name ?? "")))));
  app.post("/api/consoles/:id/read", route(respond((req) => manager.markRead(param(req, "id")))));
  app.post("/api/consoles/:id/gather-errors", route(respond((req) => manager.setGatherErrors(param(req, "id"), req.body.enabled))));
  app.get("/api/consoles/:id/native", route(respond((req) => manager.nativeWindow(param(req, "id")))));
  app.post("/api/consoles/:id/native", route(respond((req) => {
    if (typeof req.body.visible !== "boolean") throw new Error("visible must be a boolean");
    return manager.nativeWindow(param(req, "id"), req.body.visible);
  })));
  app.delete("/api/consoles/:id", route(respond((req) => { runtime.agents.close(param(req, "id")); manager.kill(param(req, "id")); return { ok: true }; })));
  app.post("/api/projects/:project/restart", route(respond((req) => manager.restartProject(param(req, "project")))));
  app.post("/api/projects/:project/restart-except-no-run", route(respond((req) => manager.restartProjectExceptNoRun(param(req, "project")))));
  app.post("/api/projects/:project/stop", route(respond((req) => { for (const record of manager.list(param(req, "project"))) runtime.agents.close(record.id); manager.stopProject(param(req, "project")); return { ok: true }; })));
  app.post("/api/projects/:project/start", route(respond((req) => manager.startProject(param(req, "project")))));
  app.post("/api/projects/:project/reload", route(respond((req) => folders.listFolder(param(req, "project"), true))));
  app.post("/api/projects/:project/read", route(respond((req) => { manager.markProjectRead(param(req, "project")); return { ok: true }; })));
  app.post("/api/projects/:project/gather-errors", route(respond((req) => { folders.setGatherErrors(param(req, "project"), req.body.enabled); return manager.listProjects().find((item) => item.name === param(req, "project")); })));
  app.delete("/api/projects/:project", route(respond((req) => { folders.close(param(req, "project")); return { ok: true }; })));

  const string = { type: "string" };
  const boolean = { type: "boolean" };
  const values = { type: "object", additionalProperties: string };
  const sourceWriteAdvice = " WARNING: In my_wins folders this writes mywins.json/my_wins.json; prefer editing the file directly and calling reload_project_config. Requires confirmSourceWrite=true. Temporary sessions belong in a separate manual project.";
  const sourceWrite = (project: string, args: any, operation: () => unknown) => {
    const warning = folders.sourceWriteWarning(project);
    if (warning && args.confirmSourceWrite !== true) throw new Error(`${warning} To intentionally modify the file through MCP, pass confirmSourceWrite=true.`);
    return operation();
  };
  const configProperties = { name: string, type: { type: "string", enum: ["manual", "my_wins", "scripted"] }, scriptPath: string, projectPath: string, intervalSeconds: { type: "number", minimum: 0, maximum: 86400 }, gatherErrors: boolean, inputPanelOpen: boolean, closeRemoves: boolean, confirmed: boolean };
  const tags = { type: "array", items: string };
  const consoleProperties = { name: string, tags, project: { ...string, default: TEMP_PROJECT, description: "Omit or leave blank for Temp. Otherwise an existing manual folder name is required." }, cwd: string, command: string, pinned_text: { ...string, maxLength: 65536, description: "Pinned plain text above the terminal; {{work_dir}} expands to cwd. Windows paths copy on click." }, shell: string, args: { type: "array", items: string }, noRun: boolean, persistent: boolean, ansiParserEnabled: boolean };
  const descriptors: Array<{ name: string; description: string; properties: object; required?: string[]; run: (args: any) => unknown }> = [
    ...runtime.tools,
    { name: "list_consoles", description: "List cached console slots and tags. Optional tag matches exactly, case-sensitively, after trim and combines with project.", properties: { project: string, tag: string }, run: (a) => manager.list(a.project, a.tag) },
    { name: "set_console_tags", description: "Replace tags on an owned console. Trim values, discard empty and duplicate entries, and match case-sensitively. Use [] to clear. Never changes folders or source files.", properties: { id: string, tags }, required: ["id", "tags"], run: (a) => ({ tags: manager.setTags(a.id, a.tags) }) },
    { name: "list_projects", description: "List folders, including empty folders, types, capabilities and source errors.", properties: {}, run: () => manager.listProjects() },
    { name: "get_folder_settings", description: "Read folder type, source path, update interval and capabilities.", properties: { project: string }, required: ["project"], run: (a) => folders.get(a.project) },
    { name: "yconsole_project_create", description: "Create a named, empty manual YConsole folder. Agents MUST NOT call this tool without a direct instruction from the owner to create this specific named folder. A general task, a missing folder, or a Garden requirement is not permission. An existing name is an error; does not start consoles or change existing folders.", properties: { name: { ...string, minLength: 1 } }, required: ["name"], run: (a) => folders.createManual(a.name) },
    { name: "update_folder_settings", description: "Update an existing folder without changing its type or source. This tool does not create folders. Source/type changes require the owner UI.", properties: { ...configProperties, project: string }, required: ["project", "type"], run: (a) => folders.configure({ ...a, name: folders.get(a.project).name }, "mcp") },
    { name: "list_folder", description: "Reread the local script and call list(context), reconciling idle slots without launching processes. Retains the last good list on failure.", properties: { project: string }, required: ["project"], run: (a) => folders.listFolder(a.project, true) },
    { name: "get_folder_fields", description: "Read create/edit fields and original values. operation=new reads fields for new_folder_entry (no id). Includes sourceWriteWarning for file-backed folders. Types: string and color. Omitted defineFields defaults to name and description.", properties: { project: string, id: string, operation: { type: "string", enum: ["create", "new"] } }, required: ["project"], run: async (a) => ({ ...await folders.entry(a.project, a.id, a.operation), sourceWriteWarning: folders.sourceWriteWarning(a.project) }) },
    { name: "new_folder_entry", description: "Create a fresh resource through a scripted folder's new(context, values), then list idle slots; requires capabilities.new. Read get_folder_fields(operation=new) first. In codexes, values={name,cwd} creates a real new Codex session ID and saves its resume command to Markdown. Does not start its console or send a model prompt.", properties: { project: string, values }, required: ["project", "values"], run: (a) => folders.newEntry(a.project, a.values) },
    { name: "create_folder_entry", description: "Create an entry in an existing folder; entries in Temp always use the inactivity TTL. Only available when the source supports create." + sourceWriteAdvice, properties: { project: string, values, confirmSourceWrite: boolean }, required: ["project", "values"], run: (a) => {
      if (a.persistent === true && isTempProject(folders.get(a.project).name)) throw new Error("persistent:true is not allowed in Temp");
      return sourceWrite(a.project, a, () => folders.createEntry(a.project, a.values));
    } },
    { name: "update_folder_entry", description: "Edit a source entry via update(original, values), then list. Pass all form values and the revision from get_folder_fields to detect concurrent edits. Preserves console ID/history when update returns its new key. Codex forbids changing name and session_id together." + sourceWriteAdvice, properties: { id: string, values, revision: string, confirmSourceWrite: boolean }, required: ["id", "values"], run: (a) => sourceWrite(manager.get(a.id).project, a, () => folders.updateEntry(a.id, a.values, a.revision)) },
    { name: "delete_folder_entry", description: "Delete/disable an entry in its source, stopping its owned process only after source success. Requires confirmed=true. Codex marks H1 with DELETED; PM2 is readonly." + sourceWriteAdvice, properties: { id: string, confirmed: boolean, confirmSourceWrite: boolean }, required: ["id", "confirmed"], run: (a) => sourceWrite(manager.get(a.id).project, a, async () => { await folders.deleteEntry(a.id, a.confirmed === true); return { ok: true }; }) },
    { name: "get_console_state", description: "Read session status, last input/output timestamps and the last few output lines. tailLines defaults to 8.", properties: { id: string, tailLines: { type: "number" } }, required: ["id"], run: (a) => folders.sessionState(a.id, a.tailLines) },
    { name: "read_console", description: "Read output of an owned or external readonly console.", properties: { id: string, tailLines: { type: "number" } }, required: ["id"], run: (a) => folders.readOutput(a.id, a.tailLines) },
    { name: "write_console", description: "Для задач агентам лучше ytasks! Write a Codex/YCodex message. waitForUserConfirmation is a REQUIRED boolean, without a default: missing/invalid is an error BEFORE input; never falls back to raw-write. true inserts an observed draft for human confirmation; false pastes and confirms in ONE server operation, including multiline text. Inspect status: draft/submitted/queued/unconfirmed/error; submitted means observed TUI transcript, not model delivery or command execution. With false a supported existing draft is temporarily removed and restored after submission; true refuses an existing draft. Inspect draftRestored if present. Unsupported/unready TUIs refuse safely. Never automatically retry uncertain delivery or add a second Enter. Unrelated to approval/sandbox. For shell commands use run_console_command, not this text operation.", properties: { id: string, data: string, waitForUserConfirmation: boolean }, required: ["id", "data", "waitForUserConfirmation"], run: (a) => writeInput(a.id, a) },
    { name: "send_console_command", description: "Для задач агентам лучше ytasks! Send a command line to a running shell (not an agent TUI) and return immediately without waiting for completion.", properties: { id: string, command: string }, required: ["id", "command"], run: (a) => manager.runCommand(a.id, a.command, { wait: false }) },
    { name: "run_console_command", description: "Для задач агентам лучше ytasks! Run a command line in a running shell (not an agent TUI), wait for its completion marker and return captured output and exitCode. timeoutMs defaults to 30000.", properties: { id: string, command: string, timeoutMs: { type: "number" } }, required: ["id", "command"], run: (a) => manager.runCommand(a.id, a.command, { wait: true, timeoutMs: a.timeoutMs }) },
    { name: "create_console", description: "Create and start a console in Temp (omit/blank project) or an existing manual folder. Unknown folders are rejected, never created. Temp expires by inactivity and rejects persistent:true.", properties: consoleProperties, run: (a) => manualConsole(a, false, true) },
    { name: "register_console", description: "Register an idle slot in Temp (omit/blank project) or an existing manual folder. Unknown folders are rejected, never created. start=true launches. Temp expires by inactivity and rejects persistent:true.", properties: { ...consoleProperties, start: boolean }, run: (a) => manualConsole(a, true, true) },
    { name: "close_console", description: "Close a console process, not its source entry. Folder policy decides whether its slot remains; external consoles are readonly.", properties: { id: string }, required: ["id"], run: (a) => { runtime.agents.close(a.id); manager.kill(a.id); return "ok"; } },
    { name: "restart_console", description: "Restart an owned console with its latest launch definition.", properties: { id: string }, required: ["id"], run: (a) => manager.restart(a.id) },
    { name: "start_console", description: "Start an idle owned console.", properties: { id: string }, required: ["id"], run: (a) => manager.start(a.id) },
    { name: "stop_console", description: "Stop an owned console, retaining its slot.", properties: { id: string }, required: ["id"], run: (a) => { runtime.agents.close(a.id); manager.stop(a.id); return "ok"; } },
    { name: "restart_project_except_no_run", description: "Restart project consoles excluding no_run entries; external entries cannot be controlled.", properties: { project: string }, required: ["project"], run: (a) => manager.restartProjectExceptNoRun(a.project) },
    { name: "reload_project_config", description: "Reread folder source using list(context). Works for my_wins and scripted; never launches commands.", properties: { project: string }, required: ["project"], run: (a) => folders.listFolder(a.project, true) },
    { name: "set_console_gather_errors", description: "Enable/disable error cards; enabled=null restores folder inheritance.", properties: { id: string, enabled: { type: ["boolean", "null"] } }, required: ["id", "enabled"], run: (a) => manager.setGatherErrors(a.id, a.enabled) },
    { name: "set_project_gather_errors", description: "Persist the folder default, keeping explicit per-console overrides.", properties: { project: string, enabled: boolean }, required: ["project", "enabled"], run: (a) => { folders.setGatherErrors(a.project, a.enabled); return folders.get(a.project); } }
  ];
  app.post("/mcp", route(async (req, res) => {
    const { method } = req.body;
    const hasId = Object.prototype.hasOwnProperty.call(req.body, "id");
    const id = req.body.id ?? null;
    if (!hasId && method?.startsWith("notifications/")) { res.status(202).end(); return; }
    if (method === "initialize") {
      const requested = req.body.params?.protocolVersions;
      const protocolVersion = Array.isArray(requested) && requested.includes("2024-11-05") ? "2024-11-05" : req.body.params?.protocolVersion ?? "2024-11-05";
      res.json({ jsonrpc: "2.0", id, result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "yconhost", version: "0.1.0" } } }); return;
    }
    if (method === "tools/list") {
      const tools = descriptors.map(({ name, description, properties, required }) => ({ name, description, inputSchema: { type: "object", properties, ...(required ? { required } : {}) } }));
      res.json({ jsonrpc: "2.0", id, tools, result: { tools } }); return;
    }
    if (method === "tools/call") {
      let content;
      let isError = false;
      try {
        const descriptor = descriptors.find((item) => item.name === req.body.params?.name);
        if (!descriptor) throw new Error(`Unsupported MCP tool ${req.body.params?.name}`);
        const args = req.body.params?.arguments ?? {};
        for (const required of descriptor.required ?? []) if (!(required in args)) throw new Error(`Missing required argument ${required}`);
        const value = await descriptor.run(args);
        content = [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }];
      } catch (error) {
        isError = true;
        content = [{ type: "text", text: error instanceof Error ? error.message : String(error) }];
      }
      res.json({ jsonrpc: "2.0", id, content, result: { content, ...(isError ? { isError: true } : {}) } }); return;
    }
    throw new Error(`Unsupported MCP method ${method}`);
  }));
  app.use(express.static(path.resolve("dist/client")));
  return app;
}

export function attachWebSocket(server: Server, manager: ConsoleManager, folders?: FolderService): WebSocketServer {
  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (socket) => {
    let subscribedConsoleId: string | undefined;
    let initializing = false;
    let generation = 0;
    let buffered: Array<{ chunk: string; runId?: string; sequence?: number }> = [];
    let bufferedBytes = 0;
    const send = (value: unknown) => {
      if (socket.readyState !== 1) return;
      if (socket.bufferedAmount > 4 * 1024 * 1024) { socket.close(1013, "Output backlog; reconnect for snapshot"); return; }
      socket.send(JSON.stringify(value));
    };
    const unsubscribe = manager.onOutput((consoleId, chunk, position) => {
      if (consoleId !== subscribedConsoleId) return;
      if (position?.resync) { socket.close(1013, "Terminal runtime reconnected; resync"); return; }
      if (initializing) {
        bufferedBytes += Buffer.byteLength(chunk);
        if (bufferedBytes > 4 * 1024 * 1024) { socket.close(1013, "Snapshot backlog; reconnect"); return; }
        buffered.push({ chunk, ...position });
      } else send({ type: "output", consoleId, chunk, ...position });
    });
    socket.on("message", async (raw) => {
      let message: { type: string; consoleId: string; data?: string; cols?: number; rows?: number };
      try { message = JSON.parse(raw.toString()); } catch { socket.close(1007, "Invalid message"); return; }
      if (message.type === "subscribe") {
        subscribedConsoleId = message.consoleId;
        initializing = true; buffered = []; bufferedBytes = 0;
        const current = ++generation;
        try {
          const record = manager.list().find(item => item.id === message.consoleId);
          const snapshot = record?.readonly && folders ? { output: await folders.readOutput(message.consoleId), cols: manager.getSettings().terminal.cols, rows: manager.getSettings().terminal.rows } : await manager.terminalScreen(message.consoleId);
          if (current !== generation || socket.readyState !== 1) return;
          send({ type: "snapshot", consoleId: message.consoleId, ...snapshot });
          for (const event of buffered) if (snapshot.sequence === undefined || event.runId !== snapshot.runId || (event.sequence ?? 0) > snapshot.sequence) send({ type: "output", consoleId: message.consoleId, ...event });
          initializing = false; buffered = []; bufferedBytes = 0;
        } catch (error) { send({ type: "error", consoleId: message.consoleId, message: String(error) }); socket.close(1013, "Snapshot unavailable"); }
        return;
      }
      if (message.type === "input" && message.data !== undefined) {
        try {
          await manager.write(message.consoleId, message.data);
        } catch (error) {
          send({ type: "error", consoleId: message.consoleId, message: error instanceof Error ? error.message : "Unknown error" });
        }
      }
      if (message.type === "resize" && message.cols && message.rows) {
        try {
          manager.resize(message.consoleId, message.cols, message.rows);
        } catch (error) {
          send({ type: "error", consoleId: message.consoleId, message: error instanceof Error ? error.message : "Unknown error" });
        }
      }
    });
    socket.on("close", unsubscribe);
  });
  return wss;
}


function respond<T>(handler: (req: express.Request) => T): express.RequestHandler {
  return async (req, res) => { res.json(await handler(req)); };
}

function route(handler: express.RequestHandler): express.RequestHandler {
  return (req, res, next) => {
    try { Promise.resolve(handler(req, res, next)).catch((error) => handleRouteError(error, res, next)); }
    catch (error) { handleRouteError(error, res, next); }
  };
}

function handleRouteError(error: unknown, res: express.Response, next: express.NextFunction): void {
  const message = error instanceof Error ? error.message : "Unknown error";
  if (res.headersSent) { next(error); return; }
  res.status(message.includes("not found") ? 404 : 400).json({ error: message });
}

function param(req: express.Request, name: string): string {
  const value = req.params[name];
  return Array.isArray(value) ? value[0] : value;
}
