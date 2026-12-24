import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Only the fixture YTasks is allowed here. The target terminal factory cannot spawn processes.
const root = path.resolve(process.env.YCONHOST_YTASKS_FIXTURE_DIR || "data/ytasks-fixture");
const ownerTokenFile = path.resolve("../YTasks/.local/fixture/owner.token");
assert.equal((await (await fetch("http://127.0.0.1:4349/health", { signal: AbortSignal.timeout(5000) })).json()).fixture, true);
const tokenFile = path.join(root, "delivery.token");
const bindingFile = path.join(root, "bindings.json");
const fromDist = file => import(pathToFileURL(path.join(root, "dist/src/server", file)).href);
const { createApp, attachWebSocket } = await fromDist("api.js");
const { ConsoleManager } = await fromDist("consoleManager.js");
const { LogStore } = await fromDist("logStore.js");
const { loadSettings } = await fromDist("settings.js");
const { FakeTerminalFactory } = await fromDist("terminal.js");
const { writeAgentJson } = await fromDist("agentFiles.js");
const { defaultPinnedText } = await fromDist("folders/codexes.mjs");
const token = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, "utf8").trim() : crypto.randomBytes(32).toString("hex");
if (!fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, `${token}\n`, { flag: "wx", mode: 0o600 });
const dataDir = fs.mkdtempSync(path.join(root, "state-"));
const settings = { ...loadSettings(path.join(root, "missing-fixture-settings.json5")), dataDir, host: "127.0.0.1", port: 4348 };
const factory = new FakeTerminalFactory();
const manager = new ConsoleManager(settings, new LogStore(settings), factory);
const sessions = { "fixture-admin": "10000000-0000-7000-8000-000000000001", "fixture-alfa": "10000000-0000-7000-8000-000000000002", "fixture-wake": "10000000-0000-7000-8000-000000000003" };
const matches = (target, row) => row?.id === target.consoleId && row.runId === target.generation && sessions[row.id] === target.sessionId;
const observed = new Map();
const admissions = [];
for (const [id, session_id] of Object.entries(sessions)) {
  const row = manager.registerConsole({ id, name: id, project: settings.codexContexts.projectName, cwd: root, command: `ycodex resume ${session_id}`, noRun: false,
    sourceValues: { session_id }, pinnedVariables: { work_dir: root, project_dir: root, session_id }, pinned_text: defaultPinnedText, start: id !== "fixture-wake" });
  row.runtimeConnected = true;
  observed.set(id, { occupancy: "free", canAccept: true });
}
writeAgentJson(bindingFile, Object.entries(sessions).map(([consoleId, sessionId]) => ({ consoleId, sessionId })));
const authority = {
  async observe(target) {
    const row = manager.list().find(console => matches(target, console));
    return row ? observed.get(row.id) : { occupancy: "unknown", canAccept: false };
  },
  async admit(target, action) {
    const row = manager.list().find(console => matches(target, console));
    if (!row) return { status: "refused", reason: "stale_generation" };
    const current = observed.get(row.id);
    if (action.condition === "ifFree") {
      if (current.occupancy !== "free" || !current.canAccept) return { status: "refused", reason: "not_free" };
      const turnId = crypto.randomUUID();
      observed.set(row.id, { occupancy: "busy", canAccept: false, turnId, correlation: action.correlation });
      admissions.push({ consoleId: row.id, operationId: action.operationId, turnId, condition: action.condition });
      return { status: "accepted", turnId };
    }
    if (current.occupancy !== "busy" || current.turnId !== action.turnId || current.correlation !== action.correlation) return { status: "refused", reason: "wrong_turn" };
    admissions.push({ consoleId: row.id, operationId: action.operationId, turnId: current.turnId, condition: action.condition });
    return { status: "accepted", turnId: current.turnId };
  }
};
process.chdir(root);
const app = createApp(manager, { ytasks: { url: "http://127.0.0.1:4349", tokenFile: ownerTokenFile }, taskDelivery: { tokenFile, bindingsFile: bindingFile, authority } });
const server = http.createServer(app);
const wss = attachWebSocket(server, manager, app.locals.folders);
const verifyToken = (req, res, next) => req.get("authorization") === `Bearer ${token}` ? next() : res.sendStatus(403);
app.post("/__fixture/manual", verifyToken, (req, res) => {
  const { consoleId, state } = req.body;
  if (!observed.has(consoleId) || !["free", "draft", "manual"].includes(state)) { res.sendStatus(400); return; }
  const value = state === "free" ? { occupancy: "free", canAccept: true } : { occupancy: "busy", canAccept: false, ...(state === "manual" ? { turnId: crypto.randomUUID() } : {}) };
  observed.set(consoleId, value);
  res.json(value);
});
app.get("/__fixture/admissions", verifyToken, (_req, res) => res.json({ admissions, terminalWrites: factory.sessions.reduce((n, session) => n + session.writes.length, 0) }));
let stopped = false;
function stop() {
  if (stopped) return;
  stopped = true;
  for (const socket of wss.clients) socket.terminate();
  wss.close();
  app.locals.control.dispose(); app.locals.folders.dispose(); manager.dispose();
  server.closeAllConnections(); server.close(() => process.exit(0));
}
app.post("/__fixture/stop", verifyToken, (_req, res) => { res.sendStatus(204); setTimeout(stop, 100); });
process.on("SIGINT", stop);
server.listen(4348, "127.0.0.1", () => console.log("YConsole fixture at http://127.0.0.1:4348; no real terminal processes"));
setTimeout(stop, 1_200_000).unref();
