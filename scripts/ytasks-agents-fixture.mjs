// Isolated directory and test providers for YTasks integration. Never launch a real agent here.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/server/api.ts";
import { ConsoleManager } from "../src/server/consoleManager.ts";
import { ConsoleStore } from "../src/server/consoleStore.ts";
import { FolderService } from "../src/server/folderService.ts";
import { migrateBuiltinFolders } from "../src/server/folderMigration.ts";
import { FakeTerminalFactory } from "../src/server/terminal.ts";
import { LogStore } from "../src/server/logStore.ts";
import { loadSettings } from "../src/server/settings.ts";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "yc-agents44-"));
const settings = { ...loadSettings(path.join(dataDir, "absent")), dataDir };
const contextsPath = path.join(dataDir, "contexts.md");
fs.writeFileSync(contextsPath, "# Fixture\n");
settings.codexContexts = { ...settings.codexContexts, projectName: "codexes", contextsPath, weztermPresetsPath: "" };
const manager = new ConsoleManager(settings, new LogStore(settings), new FakeTerminalFactory(), new ConsoleStore(settings));
const folders = new FolderService(manager);
await migrateBuiltinFolders(folders, settings);
folders.adoptRegistry();
await folders.createManual("AGENTS_TEMP");
await folders.listFolder("codexes");
const ytasks = {
  url: "http://127.0.0.1:4349", tokenFile: path.resolve("../YTasks/.local/agents44/owner.token"),
  async agentProvider(request, emit) {
    if (request.input !== "1+1=" || request.resume) throw Error("Unexpected fixture request");
    const nativeSessionId = crypto.randomUUID();
    emit("session.bound", { nativeSessionId });
    return { nativeSessionId, text: "2" };
  }
};
const app = createApp(manager, { folders, ytasks });
function stop() {
  folders.dispose(); app.locals.control.dispose(); manager.dispose();
  server.closeAllConnections(); server.close(() => process.exit(0));
}
app.post("/__fixture/stop", (_, res) => { res.sendStatus(204); setTimeout(stop, 100); });
const server = app.listen(4348, "127.0.0.1", () => console.log("fixture 4348", dataDir));
setTimeout(stop, 1800000).unref();
