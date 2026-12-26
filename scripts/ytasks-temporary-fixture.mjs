// pnpm exec tsx scripts/ytasks-temporary-fixture.mjs. Never spawn a real CLI.
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import { createApp, attachWebSocket } from "../src/server/api.ts";
import { ConsoleManager } from "../src/server/consoleManager.ts";
import { FakeTerminalFactory } from "../src/server/terminal.ts";
import { LogStore } from "../src/server/logStore.ts";
import { loadSettings } from "../src/server/settings.ts";
import { YTasksWork } from "../src/server/ytasksWork.ts";

const config = { url: "http://127.0.0.1:4349", tokenFile: path.resolve(process.env.YCONHOST_FIXTURE_TOKEN || "../YTasks/.local/temporary-test/owner.token") };
if (process.env.YCONHOST_FIXTURE_ROOT) process.chdir(process.env.YCONHOST_FIXTURE_ROOT);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "yc-wake-test-"));
const settings = { ...loadSettings(path.join(dataDir, "absent")), dataDir };
settings.codexContexts.projectName = "codexes";
class FixtureFactory extends FakeTerminalFactory {
  spawn(shell, args, options) {
    const session = super.spawn(shell, args, options);
    const id = options.consoleId;
    const status = id === "fixture-busy" ? "Working" : "Ready";
    const sessionId = options.definition.sourceValues.session_id;
    let history = "", draft = "";
    session.snapshot = async () => ({ cols: 180, rows: 20, output:
      "\x1bc\x1b[?2004h" + history + "\x1b[17;1H\u203a " + draft + "\x1b[19;1HGPT \u00b7 " + sessionId + " \u00b7 " + status + "\x1b[17;3H" });
    session.write = data => {
      session.writes.push(data);
      if (data === "\r") { history += "\u203a " + draft + "\r\n"; draft = ""; }
      else draft += data.replace(/\x1b\[(?:200|201)~/g, "");
    };
    return session;
  }
}
const factory = new FixtureFactory();
const manager = new ConsoleManager(settings, new LogStore(settings), factory);
for (const [index, id] of ["fixture-free", "fixture-busy", "fixture-wake"].entries()) {
  const session_id = "10000000-0000-7000-8000-00000000000" + (index + 1);
  manager.registerConsole({ id, name: id, project: "codexes", cwd: dataDir, command: "ycodex resume " + session_id,
    sourceKey: session_id, sourceValues: { session_id }, start: id !== "fixture-wake" });
}
const app = createApp(manager, { ytasks: config, launchPinnedAction: async () => { throw Error("Fixture only"); } });
const server = http.createServer(app);
const work = new YTasksWork(manager, app.locals.control, config);
work.start();
const wss = attachWebSocket(server, manager, app.locals.folders);
app.get("/__fixture/receipts", (_, res) => res.json(factory.sessions.map(s => ({ writes: s.writes.length, enters: s.writes.filter(w => w === "\r").length, closed: s.killed }))));
function stop() {
  work.dispose();
  for (const socket of wss.clients) socket.terminate();
  wss.close(); app.locals.control.dispose(); app.locals.folders.dispose(); manager.dispose();
  server.closeAllConnections(); server.close(() => process.exit(0));
}
app.post("/__fixture/stop", (_, res) => { res.sendStatus(204); setTimeout(stop, 100); });
server.listen(4348, "127.0.0.1", () => console.log("fixture 4348",dataDir));
setTimeout(stop, 1800000).unref();
