import type express from "express";
import type { ConsoleManager } from "./consoleManager.js";
import type { FolderService } from "./folderService.js";
import { AgentRuntime } from "./agentRuntime.js";
import { ExternalControl } from "./externalControl.js";
import { runtimeSessionTimeline } from "./sessionTimeline.js";
import { TimelineError } from "./timelineSource.js";

export interface RuntimeTool { name: string; description: string; properties: object; required?: string[]; run: (args: any) => unknown }

export function installAgentApi(app: express.Express, manager: ConsoleManager, folders: FolderService) {
  const agents = new AgentRuntime(manager, folders);
  const timeline = runtimeSessionTimeline(agents, manager);
  const control = new ExternalControl(manager, Date.now, id => { const slot = agents.console(id); return Boolean(slot?.run && !slot.closedAt && slot.run.status === "completed"); });
  app.locals.agents = agents; app.locals.control = control;
  const route = (handler: (req: express.Request) => unknown): express.RequestHandler => async (req, res) => {
    try { res.json(await handler(req)); }
    catch (error) { const message = error instanceof Error ? error.message : "Runtime request failed"; res.status(message.includes("not found") ? 404 : 400).json({ error: message }); }
  };
  const id = (req: express.Request) => String(req.params.id);
  const sameOriginUi = (req: express.Request) => req.get("sec-fetch-site") === "same-origin" && req.get("origin") === `${req.protocol}://${req.get("host")}` && Boolean(req.is("application/json"));
  const externalRun = (consoleId: string) => control.assertConnected(consoleId);
  const runGuard = (req: express.Request) => sameOriginUi(req) ? undefined : externalRun;
  const ownerPanelAction: express.RequestHandler = (req, res, next) => {
    if (!sameOriginUi(req)) {
      res.status(403).json({ error: "Use the local YConsole UI to change the owner disconnect setting" });
      return;
    }
    next();
  };
  app.get("/api/runtime/catalog", route(() => agents.catalog.list()));
  app.put("/api/runtime/configuration", route(req => agents.catalog.save(req.body)));
  app.post("/api/runtime/consoles", route(req => agents.create(req.body)));
  app.get("/api/runtime/consoles/:id", route(req => ({ console: agents.console(id(req)), startedAt: control.startedAt })));
  app.post("/api/runtime/consoles/:id/runs", route(req => agents.start(id(req), req.body.launch, req.body.requestId, undefined, runGuard(req))));
  app.get("/api/runtime/runs", route(req => ({ runs: agents.list(req.query.consoleId?.toString()) })));
  app.get("/api/runtime/runs/:id", route(req => agents.get(id(req))));
  app.get("/api/runtime/runs/:id/events", route(req => agents.events(id(req), Number(req.query.after ?? 0))));
  app.post("/api/runtime/runs/:id/input", route(req => agents.input(id(req), req.body.input, req.body.requestId, runGuard(req))));
  app.post("/api/runtime/runs/:id/stop", route(req => agents.stop(id(req), req.body.requestId)));
  app.get("/api/runtime/sessions", route(() => ({ sessions: agents.sessions() })));
  app.post("/api/runtime/sessions", route(req => agents.importSession(req.body.selection, req.body.nativeSessionId)));
  app.post("/api/runtime/sessions/:id/rename", route(req => agents.renameSession(id(req), req.body.name)));
  app.get("/api/runtime/operations/:id", route(req => agents.operation(id(req))));
  app.post("/api/runtime/session-timeline", async (req, res) => {
    try { res.json(await timeline.get(req.body?.sessionId)); }
    catch (error) {
      const failure = error instanceof TimelineError ? error : new TimelineError(500, "TIMELINE_FAILED", "Could not read or save the session timeline");
      res.status(failure.status).json({ error: failure.packet() });
    }
  });
  app.get("/api/consoles/:id/control", route(req => control.get(id(req))));
  app.post("/api/consoles/:id/control", route(req => control.acquire(id(req), req.body.runId, req.body.serviceId, req.body.panel)));
  app.put("/api/consoles/:id/control", route(req => control.update(id(req), req.body.runId, req.body.controlId, req.body.panel)));
  app.delete("/api/consoles/:id/control", route(req => { control.release(id(req), req.body.runId, req.body.controlId); return { ok: true }; }));
  app.post("/api/consoles/:id/control/disconnect", ownerPanelAction, route(req => control.disconnect(id(req), req.body.runId, req.body.controlId)));
  app.post("/api/consoles/:id/control/allow-reconnect", ownerPanelAction, route(req => control.allowReconnect(id(req), req.body.controlId)));
  app.post("/api/consoles/:id/control/actions", route(req => control.submit(id(req), req.body)));
  app.get("/api/runtime/control/events", route(req => ({ events: control.events(String(req.query.serviceId ?? "")), startedAt: control.startedAt })));
  app.post("/api/runtime/control/actions/:id", route(req => control.result(id(req), req.body.serviceId, req.body.status, req.body.message)));
  const string = { type: "string" }, boolean = { type: "boolean" }, object = { type: "object" };
  const target = { consoleId: string, runId: string };
  const tools: RuntimeTool[] = [
    { name: "runtime_catalog", description: "Read provider capabilities, configured models/accounts, category defaults and principal default. No inference or credentials returned.", properties: {}, run: () => agents.catalog.list() },
    { name: "runtime_configure", description: "Save model/account settings for future runs. Use credential file paths, never inline secrets. Does not change running consoles.", properties: { configuration: object }, required: ["configuration"], run: a => agents.catalog.save(a.configuration) },
    { name: "runtime_create_console", description: "Register an idle LLM console with optional tags. Omit/blank project uses Temp; otherwise use an existing manual folder. Never creates folders. persistent must be explicit; Temp rejects true. Garden uses true in an owner-created folder. externalKey restores the same slot.", properties: { requestId: string, name: string, cwd: string, persistent: boolean, project: { ...string, default: "Temp" }, externalKey: string, tags: { type: "array", items: string } }, required: ["requestId", "name", "cwd", "persistent"], run: a => agents.create(a) },
    { name: "runtime_start", description: "Для задач агентам лучше ytasks! Start one turn under the durable terminal host. launch={provider?,account?,model?,reasoningEffort?,sessionRef?,input,instructions?,mcpConfigFile?,alias?,manifestFile?,recordingFile?}. Codex/Mimic mcpConfigFile specifies phase-local {mcpServers:{name:{command,args?}}}; optionally provide manifestFile for Codex, required for Mimic. Mimic also requires recordingFile and a configured app-server executable; no LLM. Claude keeps its native MCP config and alias. Exact resume only where supported; retry only with the same requestId. Do not start work when the owner has disconnected external control.", properties: { consoleId: string, requestId: string, launch: object }, required: ["consoleId", "requestId", "launch"], run: a => agents.start(a.consoleId, a.launch, a.requestId, undefined, externalRun) },
    { name: "runtime_get", description: "Read an LLM run's state, final result and actual selection/capabilities. Does not report user keystrokes or restart a process.", properties: { runId: string }, required: ["runId"], run: a => agents.get(a.runId) },
    { name: "runtime_events", description: "Read structured LLM events after a numeric cursor. No raw terminal/user-input stream; does not depend on an open browser.", properties: { runId: string, after: { type: "integer", minimum: 0 } }, required: ["runId"], run: a => agents.events(a.runId, a.after ?? 0) },
    { name: "runtime_operation", description: "Reconcile the outcome of a previous requestId instead of blindly starting or sending it again.", properties: { requestId: string }, required: ["requestId"], run: a => agents.operation(a.requestId) },
    { name: "runtime_sessions", description: "List provider/account session references and exact native IDs where supported. No credentials or invented remote HTTP sessions.", properties: {}, run: () => ({ sessions: agents.sessions() }) },
    { name: "session_timeline", description: "Read an on-demand timeline of an existing native Codex/YCodex or Claude session UUID. Cold/changed evidence can invoke YCodex through Runtime; an unchanged snapshot is returned from cache. No input is sent to the target session. Allow up to 120 seconds; do not automatically retry a lost response.", properties: { sessionId: { type: "string", format: "uuid" } }, required: ["sessionId"], run: async a => {
      try { return await timeline.get(a.sessionId); }
      catch (error) {
        const failure = error instanceof TimelineError ? error : new TimelineError(500, "TIMELINE_FAILED", "Could not read or save the session timeline");
        throw new Error(JSON.stringify({ error: failure.packet() }));
      }
    } },
    { name: "runtime_rename_session", description: "Rename the exact sessionRef in its original provider/account/home without inference or console restart. name is a single line up to 200 characters. Returns renamed/supported/message plus exact identity; Codex uses native metadata RPC with readback. Claude/HTTP explicitly return unsupported; Claude alias remains available on launch.", properties: { sessionRef: string, name: { ...string, minLength: 1, maxLength: 200 } }, required: ["sessionRef", "name"], run: a => agents.renameSession(a.sessionRef, a.name) },
    { name: "runtime_import_session", description: "Register a reference to an exact existing native CLI session in the selected profile, without inference or a new process. Provider validates existence when resuming. HTTP providers do not support native session import.", properties: { selection: object, nativeSessionId: string }, required: ["selection", "nativeSessionId"], run: a => agents.importSession(a.selection, a.nativeSessionId) },
    { name: "runtime_input", description: "Для задач агентам лучше ytasks! Submit the next input to a finished single-shot run, resuming the exact CLI session where supported. Active single-shot runs reject live input explicitly. Does not create Garden CHAT or task state. Do not send new input when the owner has disconnected external control.", properties: { runId: string, input: { type: ["string", "object"] }, requestId: string }, required: ["runId", "input", "requestId"], run: a => agents.input(a.runId, a.input, a.requestId, externalRun) },
    { name: "runtime_stop", description: "Explicit technical stop of the specified LLM execution. Not a Garden pause/cancel; those actions only go back to Garden. Does not affect a newer run.", properties: { runId: string, requestId: string }, required: ["runId", "requestId"], run: a => agents.stop(a.runId, a.requestId) },
    { name: "console_control_acquire", description: "Attach one external service to an existing console run for 60 seconds. YConsole shows a banner with optional panel {text,actions:[{id,label,dialog?:{title,text?,required?}}]}. Manual input remains available. If the owner disconnected the console, respect CONTROL_DISCONNECTED; do not bypass it via other routes.", properties: { ...target, serviceId: string, panel: object }, required: ["consoleId", "runId", "serviceId"], run: a => control.acquire(a.consoleId, a.runId, a.serviceId, a.panel) },
    { name: "console_control_update", description: "Renew the live service binding for 60 seconds and optionally replace its panel. An expired binding must be acquired again. Never stops a console or changes tasks.", properties: { ...target, controlId: string, panel: object }, required: ["consoleId", "runId", "controlId"], run: a => control.update(a.consoleId, a.runId, a.controlId, a.panel) },
    { name: "console_control_release", description: "Detach this external service. Does not stop the process or implement Garden unload.", properties: { ...target, controlId: string }, required: ["consoleId", "runId", "controlId"], run: a => { control.release(a.consoleId, a.runId, a.controlId); return { ok: true }; } },
    { name: "console_control_events", description: "Poll pending button/dialog events for serviceId. Acknowledge with console_control_result. Events expire 3 minutes after clicking, including undelivered events; repeats retain the same ID.", properties: { serviceId: string }, required: ["serviceId"], run: a => ({ events: control.events(a.serviceId), startedAt: control.startedAt }) },
    { name: "console_control_result", description: "Acknowledge a button/dialog event with accepted/completed/rejected and optional message. accepted is not completed. Does not change a run or task; late results do not resurrect expired events.", properties: { actionId: string, serviceId: string, status: { type: "string", enum: ["accepted", "completed", "rejected"] }, message: string }, required: ["actionId", "serviceId", "status"], run: a => control.result(a.actionId, a.serviceId, a.status, a.message) }
  ];
  return { agents, control, tools };
}
